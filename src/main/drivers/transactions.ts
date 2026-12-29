import type { Connection, QueryResult } from '../../shared/ipc';
import { getPlatform } from '../../shared/platforms';
import { bindParams, canBindParams, findParams, type QueryParams } from '../../shared/sqlParams';
import { isReadStatement } from '../../shared/sqlStatements';
import { canHoldTransaction, cannotRunInTransaction, isTransactionControl } from '../../shared/sqlWrites';
import type { HeldTransaction } from '../../shared/transactions';
import { getVaultData } from '../storage/vaultStore';
import { connectionLog } from '../logger';
import { DRIVERS, type DriverSession } from '.';
import { MAX_QUERY_ROWS, MAX_RESULT_ROWS } from './types';
import { onBeforeDisconnect, openSessionOf, withIdentifiers } from './sessions';

/**
 * Transactions a console keeps open until the user commits or rolls back ("run writes on protected
 * environments in a transaction"). The connection's own session is shared by every console, the
 * explorer and the table editor, so a transaction left open there would swallow their statements. Each
 * held transaction gets a session of its own instead, opened through the same endpoint (tunnel, cloud
 * connector), and every statement of its console runs there until it ends. Only PostgreSQL and its
 * relatives: one client is one server session there, DML and DDL roll back, and an error is not
 * silently committed (the transaction is aborted and can only be rolled back).
 */
interface Held {
	connectionId: string;
	session: DriverSession;
	startedAt: string;
	changed: number;
	statements: number;
	failed: boolean;
	/** The schema the session runs in (search_path), like the console's. */
	schema: string | null;
	/** One statement at a time; a second run waits for the first. */
	queue: Promise<unknown>;
	/** Backend pid of the session (for the session list). */
	pid?: string;
}

const held = new Map<string, Held>();
/** Sessions being opened, so two runs at once do not open two transactions. */
const opening = new Map<string, Promise<Held>>();

/** A broken connection may never answer its close (pg's end() hangs then). */
const closeQuietly = (session: DriverSession): Promise<unknown> => Promise.race([session.close().catch(() => undefined), new Promise(resolve => setTimeout(resolve, 2000))]);

const connectionOf = (id: string): Connection | undefined => getVaultData().connections.find(c => c.id === id);

const info = (key: string, h: Held): HeldTransaction => ({ key, connectionId: h.connectionId, startedAt: h.startedAt, changed: h.changed, statements: h.statements, failed: h.failed, ...(h.pid ? { serverPid: h.pid } : {}) });

/** Whether this connection can hold a transaction: PostgreSQL over its wire protocol, not read-only. */
export function canHold(id: string): boolean {
	const connection = connectionOf(id);
	const open = openSessionOf(id);
	// A route of its own (Cloud SQL Data API) has no session to hold; `transaction` missing says the same.
	return !!connection && !!open && !connection.readOnly && canHoldTransaction(connection.engine) && !open.endpoint.driver && !!open.session.transaction;
}

async function begin(key: string, id: string, schema: string | null): Promise<Held> {
	const connection = connectionOf(id);
	const open = openSessionOf(id);
	if (!connection || !open) throw new Error('Not connected');
	if (!canHold(id)) throw new Error(`${getPlatform(connection.engine).label} can not hold a transaction on this connection`);
	const session = await (open.endpoint.driver ?? DRIVERS[connection.engine]).open(connection, open.endpoint);
	let pid: string | undefined;
	try {
		if (schema && session.useSchema) await session.useSchema(schema);
		// Before BEGIN: a server without the function then fails outside the transaction.
		pid = await session
			.query('select pg_backend_pid() as pid', 1)
			.then(r => (r.rows[0]?.[0] === null || r.rows[0]?.[0] === undefined ? undefined : String(r.rows[0][0])))
			.catch(() => undefined);
		await session.query('begin');
	} catch (err) {
		await session.close().catch(() => undefined);
		throw err;
	}
	const h: Held = { connectionId: id, session, startedAt: new Date().toISOString(), changed: 0, statements: 0, failed: false, schema, queue: Promise.resolve(), ...(pid ? { pid } : {}) };
	held.set(key, h);
	connectionLog(id).info('Transaction opened for a console');
	return h;
}

/** The console's transaction, opened on first use. */
async function heldFor(key: string, id: string, schema: string | null): Promise<Held> {
	const existing = held.get(key);
	if (existing) {
		if (existing.connectionId !== id) throw new Error('This transaction belongs to another connection');
		return existing;
	}
	const pending = opening.get(key) ?? begin(key, id, schema);
	opening.set(key, pending);
	try {
		return await pending;
	} finally {
		opening.delete(key);
	}
}

/** Runs one statement in the console's held transaction (opened first if needed). */
export async function query(key: string, id: string, sql: string, maxRows: number = MAX_QUERY_ROWS, schema?: string, params?: QueryParams): Promise<QueryResult> {
	const connection = connectionOf(id);
	if (!connection) throw new Error('Not connected');
	if (connection.readOnly && !isReadStatement(sql, connection.engine)) throw new Error('This connection is read-only. Only statements that read are allowed');
	if (isTransactionControl(sql, connection.engine)) throw new Error('A transaction is open. Commit or roll it back with the buttons above the result');
	if (cannotRunInTransaction(sql, connection.engine)) throw new Error('This statement can not run inside a transaction. Commit or roll back first');
	const h = await heldFor(key, id, schema || null);
	const limit = Math.max(1, Math.min(Math.floor(maxRows), MAX_RESULT_ROWS));
	// Names first (quoted, checked against the catalog), then the values are bound.
	const named = await withIdentifiers(id, sql, params);
	const bound = named.params && findParams(named.sql, connection.engine).length ? (canBindParams(connection.engine) && h.session.bindsParams ? bindParams(connection.engine, named.sql, named.params) : undefined) : undefined;
	if (named.params && findParams(named.sql, connection.engine).length && !bound) throw new Error('This connection cannot bind parameters. Write the values into the statement instead');
	const task = async (): Promise<QueryResult> => {
		// The console's schema can change while the transaction is open; SET is transactional, so it is simply set again.
		if ((schema || null) !== h.schema && h.session.useSchema) {
			await h.session.useSchema(schema || null);
			h.schema = schema || null;
		}
		try {
			const result = bound ? await h.session.query(bound.sql, limit, bound) : await h.session.query(named.sql, limit);
			h.statements++;
			if (!isReadStatement(sql, connection.engine)) h.changed += result.affected ?? (result.columns.length ? result.rows.length : 0);
			return result;
		} catch (err) {
			// PostgreSQL aborts the transaction on any error: from now on it can only be rolled back.
			h.failed = true;
			throw err;
		}
	};
	const next = h.queue.then(task, task);
	h.queue = next.catch(() => undefined);
	try {
		return await next;
	} catch (err) {
		const code = (err as { code?: unknown }).code;
		connectionLog(id).warn(typeof code === 'string' || typeof code === 'number' ? `Query in transaction failed (code ${code})` : 'Query in transaction failed');
		throw err;
	}
}

async function end(key: string, how: 'commit' | 'rollback'): Promise<'committed' | 'rolledBack'> {
	const h = held.get(key);
	if (!h) throw new Error('No transaction is open here');
	// An aborted transaction can not be committed (PostgreSQL would roll it back and call it COMMIT).
	if (how === 'commit' && h.failed) throw new Error('The transaction failed and can only be rolled back');
	const run = async (): Promise<'committed' | 'rolledBack'> => {
		try {
			await h.session.query(how);
		} finally {
			held.delete(key);
			await closeQuietly(h.session);
		}
		return how === 'commit' ? 'committed' : 'rolledBack';
	};
	const next = h.queue.then(run, run);
	h.queue = next.catch(() => undefined);
	const outcome = await next;
	connectionLog(h.connectionId).info(`Transaction ${outcome === 'committed' ? 'committed' : 'rolled back'} (${h.statements} statements, ${h.changed} rows)`);
	return outcome;
}

export const commit = (key: string): Promise<'committed' | 'rolledBack'> => end(key, 'commit');
export const rollback = (key: string): Promise<'committed' | 'rolledBack'> => end(key, 'rollback');

/** Stops the statement running in a held transaction (which then can only be rolled back). */
export async function cancel(key: string): Promise<void> {
	const h = held.get(key);
	if (!h?.session.cancel) throw new Error('No transaction is open here');
	await h.session.cancel();
}

export const list = (): HeldTransaction[] => [...held].map(([key, h]) => info(key, h));
export const status = (key: string): HeldTransaction | null => {
	const h = held.get(key);
	return h ? info(key, h) : null;
};

/** Disconnecting, locking and quitting roll back: nothing stays open without the window that holds it. */
async function rollbackAll(id: string): Promise<void> {
	await Promise.all(
		[...held]
			.filter(([, h]) => h.connectionId === id)
			.map(async ([key, h]) => {
				held.delete(key);
				await Promise.race([h.session.query('rollback').catch(() => undefined), new Promise(resolve => setTimeout(resolve, 2000))]);
				await closeQuietly(h.session);
				connectionLog(id).info('Open transaction rolled back on disconnect');
			}),
	);
}
onBeforeDisconnect(rollbackAll);
