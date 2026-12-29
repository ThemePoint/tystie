import { shallowRef } from 'vue';
import type { Connection, QueryResult } from '../../../shared/ipc';
import type { PlanNode } from './plan';

/** One line of a console's Output tab. Texts are kept as data; the tab words them (and copies them). */
export type OutputEntry = { id: number; at: number } & (
	| { kind: 'ok'; sql: string; columns: number; rows: number; affected?: number; truncated: boolean; ms: number }
	| { kind: 'error'; sql: string; message: string }
	/** One step of a plan, already indented (`↳` marks a step below another). */
	| { kind: 'plan'; text: string }
	/** `text` comes from the server (NOTICE …); `key` is an i18n key below `query.output`. */
	| { kind: 'note'; text?: string; key?: string; params?: Record<string, string> }
);

type NewEntry = OutputEntry extends infer E ? (E extends OutputEntry ? Omit<E, 'id' | 'at'> : never) : never;

/** Oldest lines drop off beyond this. */
const MAX_ENTRIES = 2000;

const EXPLAIN = /^\s*explain\b/i;
/** Transaction statements, for the `note` lines (the console has no transaction state of its own). */
const TRANSACTION: [RegExp, string][] = [
	[/^\s*(begin|start\s+transaction)\b/i, 'txOpen'],
	[/^\s*(commit|end)\b/i, 'txCommitted'],
	[/^\s*(rollback|abort)\b(?!\s+(work\s+|transaction\s+)?to\b)/i, 'txRolledBack'],
];

/** The plan tree as indented lines: `Limit (cost=… rows=…)`, `  ↳ Hash Join …`. */
export function planLines(plan: PlanNode): string[] {
	const out: string[] = [];
	const walk = (node: PlanNode, depth: number): void => {
		const figures = [node.cost !== undefined ? `cost=${node.cost}` : '', node.rows !== undefined ? `rows=${node.rows}` : '', node.time !== undefined ? `time=${node.time.toFixed(2)} ms` : ''].filter(Boolean).join(' ');
		const text = [node.label, node.detail, figures ? `(${figures})` : ''].filter(Boolean).join('  ');
		out.push(depth === 0 ? text : `${'  '.repeat(depth - 1)}↳ ${text}`);
		for (const child of node.children) walk(child, depth + 1);
	};
	walk(plan, 0);
	return out;
}

/** A textual plan as EXPLAIN returns it (PostgreSQL `->`, MySQL tree `->`): one line per row, arrows as `↳`. */
export function textPlanLines(result: QueryResult): string[] {
	// One column of text; JSON plans (`format json`) stay in the grid.
	if (result.columns.length !== 1 || /^\s*[[{]/.test(String(result.rows[0]?.[0] ?? ''))) return [];
	return result.rows
		.flatMap(r => String(r[0] ?? '').split('\n'))
		.filter(line => line.trim())
		.map(line => line.replace(/^(\s*)->\s+/, '$1↳ '));
}

/** The Output tab's lines of one console, kept in memory for the session. */
export function useOutputLog() {
	const entries = shallowRef<OutputEntry[]>([]);
	let next = 0;
	let readOnlyNoted = false;
	let schemaNoted: string | undefined;

	function push(...added: NewEntry[]): void {
		const at = Date.now();
		const all = [...entries.value, ...added.map(e => ({ ...e, id: ++next, at }) as OutputEntry)];
		entries.value = all.length > MAX_ENTRIES ? all.slice(all.length - MAX_ENTRIES) : all;
	}

	/** Before a run: what the session runs with, when it is new or changed (read-only, schema). */
	function begin(connection: Connection, schema: string | undefined): void {
		if (connection.readOnly && !readOnlyNoted) {
			readOnlyNoted = true;
			push({ kind: 'note', key: 'readOnly' });
		}
		if (schema !== schemaNoted) {
			if (schema) push({ kind: 'note', key: 'inSchema', params: { schema } });
			else if (schemaNoted) push({ kind: 'note', key: 'defaultSchema' });
			schemaNoted = schema;
		}
	}

	function success(sql: string, result: QueryResult, plan?: PlanNode): void {
		const added: NewEntry[] = [{ kind: 'ok', sql, columns: result.columns.length, rows: result.rows.length, affected: result.affected, truncated: result.truncated, ms: result.durationMs }];
		for (const text of result.notices ?? []) added.push({ kind: 'note', text });
		const tx = TRANSACTION.find(([pattern]) => pattern.test(sql));
		if (tx) added.push({ kind: 'note', key: tx[1] });
		const lines = plan ? planLines(plan) : EXPLAIN.test(sql) ? textPlanLines(result) : [];
		for (const text of lines) added.push({ kind: 'plan', text });
		push(...added);
	}

	const failure = (sql: string, message: string): void => push({ kind: 'error', sql, message });

	function clear(): void {
		entries.value = [];
		// The next run says again what it runs with.
		readOnlyNoted = false;
		schemaNoted = undefined;
	}

	return { entries, begin, success, failure, clear };
}

export type OutputLog = ReturnType<typeof useOutputLog>;
