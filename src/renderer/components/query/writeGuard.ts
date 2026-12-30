import { shallowRef } from 'vue';
import type { Connection, QueryResult } from '../../../shared/ipc';
import { dialectOf } from '../../../shared/platforms';
import { isReadStatement } from '../../../shared/sqlStatements';
import { analyzeWrite, canHoldTransaction, cannotRunInTransaction, isTransactionControl, type WriteCheck } from '../../../shared/sqlWrites';
import type { WriteSafety } from '../../../shared/writeSafety';
import { environmentById, isProtected } from '../../composables/useEnvironments';

/** One line of the question: what a statement would do. */
export interface WriteRisk {
	sql: string;
	check: WriteCheck;
	/** Rows counted before the run (UPDATE / DELETE), capped by its LIMIT. */
	rows?: number;
	/** Above the threshold of the settings. */
	large?: boolean;
	/** Asked for because it has no WHERE (or is TRUNCATE / DROP). */
	unfiltered?: boolean;
}

export interface WritePrompt {
	connection: Connection;
	/** The environment asks before writes (protected): the usual question, with the risks below it. */
	protectedEnv: boolean;
	/** Statements that write, for the protected-environment line. */
	writes: number;
	risks: WriteRisk[];
	threshold: number;
	/** The run goes into a held transaction (committed or rolled back by hand). */
	transaction: boolean;
	/** The connection's name is typed to confirm (protected environment and a statement without WHERE, TRUNCATE or DROP). */
	typeName: boolean;
}

interface OpenPrompt extends WritePrompt {
	resolve: (ok: boolean) => void;
}

/** The one open question of the window; rendered by WriteSafetyHost in App.vue. */
export const writePrompt = shallowRef<OpenPrompt | null>(null);

/** Asks the question (also used by other writes, e.g. RowCascadePage). */
export function ask(prompt: WritePrompt): Promise<boolean> {
	writePrompt.value?.resolve(false);
	return new Promise(resolve => (writePrompt.value = { ...prompt, resolve }));
}

export function settleWritePrompt(ok: boolean): void {
	const open = writePrompt.value;
	writePrompt.value = null;
	open?.resolve(ok);
}

export type GuardResult = { ok: false; error?: string } | { ok: true; transaction: boolean };

export interface GuardInput {
	connection: Connection;
	statements: string[];
	settings: WriteSafety;
	/** The console holds a transaction already: everything it runs goes there. */
	heldOpen: boolean;
	/** The console can hold one (it has a key, main can on this connection). */
	canHold: () => Promise<boolean>;
	/** Runs a read (`select count(*)`, countDocuments, DBSIZE, …) with at most `maxRows` rows; undefined when it failed. */
	read: (sql: string, maxRows: number) => Promise<QueryResult | undefined>;
	/** Set once the user stopped the run (counting is cancelled with it). */
	stopped: () => boolean;
	readOnlyMessage: string;
}

/** Counting runs where the settings say: everywhere, or everywhere but on development connections. */
function estimates(connection: Connection, settings: WriteSafety): boolean {
	if (settings.estimate === 'off') return false;
	if (settings.estimate === 'always') return true;
	const environment = environmentById(connection.environment)?.id ?? connection.environment;
	return environment !== 'development';
}

/** The number a count read gave: its first cell, or the keys summed over INFO keyspace (`db0  keys=5,expires=0`). */
export function countOf(result: QueryResult | undefined, how: WriteCheck['countRead'] = 'first'): number | undefined {
	if (!result) return undefined;
	if (how === 'keyspace') {
		const keys = result.rows.filter(r => /^db\d+$/.test(String(r[1] ?? ''))).map(r => Number(/(?:^|,)keys=(\d+)/.exec(String(r[2] ?? ''))?.[1]));
		return keys.every(Number.isFinite) ? keys.reduce((a, b) => a + b, 0) : undefined;
	}
	// The rows a read returned (Chroma: the ids a delete would match).
	if (how === 'rows') return result.rows.length;
	if (how === 'curr_items') {
		const row = result.rows.find(r => r[0] === 'curr_items');
		const items = Number(row?.[1]);
		return row && Number.isFinite(items) ? items : undefined;
	}
	const n = Number(result.rows[0]?.[0]);
	return result.rows[0]?.[0] !== null && result.rows[0]?.[0] !== '' && Number.isFinite(n) ? n : undefined;
}

/** The name a target read gave: Redis CLIENT INFO's `db` (as `0`), else the first cell (MongoDB's db.getName()). */
export function targetOf(result: QueryResult | undefined): string | undefined {
	if (!result?.rows.length) return undefined;
	const db = result.columns.indexOf('db');
	const value = result.rows[0][db >= 0 ? db : 0];
	return value === null || value === undefined || value === '' ? undefined : String(value);
}

/** MongoDB `use …` and Redis `SELECT n` change where later statements of the run go: those are not counted ahead. */
function movesContext(sql: string, connection: Connection): boolean {
	const dialect = dialectOf(connection.engine);
	const code = sql.replace(/^(\s*\/\/[^\n]*\n)*/, '');
	if (dialect === 'mongodb') return /^\s*use\s/.test(code);
	if (dialect === 'redis') return /^\s*select\b/i.test(sql);
	return false;
}

/**
 * Decides whether a run may start, asking first where needed: one question per run that brings
 * together the protected environment, statements without WHERE, TRUNCATE / DROP and large counts, so
 * nothing is asked twice. Counting only reads (`select count(*)` with the statement's own WHERE). The
 * statement itself is never run to find out: a write runs once, after the answer.
 */
export async function guardRun(input: GuardInput): Promise<GuardResult> {
	const { connection: c, statements, settings } = input;
	const writes = statements.filter(s => !isReadStatement(s, c.engine));
	if (writes.length === 0) return { ok: true, transaction: input.heldOpen };
	// Main refuses these too; here nothing runs at all.
	if (c.readOnly) return { ok: false, error: input.readOnlyMessage };
	const protectedEnv = isProtected(c);
	const checks: { sql: string; check: WriteCheck; moved: boolean }[] = [];
	let moved = false;
	for (const sql of statements) {
		if (!isReadStatement(sql, c.engine)) checks.push({ sql, check: analyzeWrite(sql, c.engine), moved });
		moved ||= movesContext(sql, c);
	}
	const startable =
		settings.protectedTransactions && protectedEnv && canHoldTransaction(c.engine) && !input.heldOpen && checks.some(x => x.check.dml) && !statements.some(s => isTransactionControl(s, c.engine) || cannotRunInTransaction(s, c.engine));
	const transaction = input.heldOpen || (startable && (await input.canHold()));
	const risks: WriteRisk[] = [];
	const counting = !transaction && estimates(c, settings);
	for (const { sql, check: analyzed, moved } of checks) {
		let check = analyzed;
		const unfiltered = settings.confirmUnfiltered && (check.unfiltered || check.kind === 'drop');
		// After `use` / `SELECT` in the same run, a count now would count elsewhere.
		const countable = !!check.countSql && !moved;
		// In a transaction the exact number shows up afterwards, before anything is committed.
		const counted =
			countable && (counting || unfiltered) && !transaction
				? countOf(await input.read(check.countSql!, check.countRead === 'keyspace' || check.countRead === 'curr_items' ? 1000 : check.countRead === 'rows' ? 100_000 : 1), check.countRead)
				: undefined;
		if (input.stopped()) return { ok: false };
		const rows = counted !== undefined && check.limit !== undefined ? Math.min(counted, check.limit) : counted;
		const large = rows !== undefined && rows > settings.rowThreshold;
		if (unfiltered || large || (protectedEnv && !transaction && rows !== undefined)) {
			// The database a Redis FLUSHDB or MongoDB dropDatabase() empties, when the statement does not name it.
			if (check.targetSql && !moved) {
				const target = targetOf(await input.read(check.targetSql, 1));
				if (input.stopped()) return { ok: false };
				if (target !== undefined) check = { ...check, target };
			}
			risks.push({ sql, check, ...(rows !== undefined ? { rows } : {}), ...(large ? { large } : {}), ...(unfiltered ? { unfiltered } : {}) });
		}
	}
	// A transaction stands in for the protected environment's question: committing is the confirmation.
	const asksProtected = protectedEnv && !transaction;
	if (!asksProtected && !risks.some(r => r.unfiltered || r.large)) return { ok: true, transaction };
	const ok = await ask({ connection: c, protectedEnv: asksProtected, writes: writes.length, risks, threshold: settings.rowThreshold, transaction, typeName: protectedEnv && risks.some(r => r.unfiltered) });
	return ok ? { ok: true, transaction } : { ok: false };
}
