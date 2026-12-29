import type { CellValue, ColumnInfo, TableShape } from '../../shared/ipc';
import { dialectOf, type PlatformId } from '../../shared/platforms';
import { inlineParams } from '../../shared/sqlNames';
import { MAX_BATCH_SIZE, convertCell, importSupport, kindOfType, type CheckResult, type ColumnRule, type ImportPlan, type ImportProgress, type ImportSummary, type InvalidExample, type ImportSupport } from '../../shared/dataImport';
import type { BulkValue, DriverSession, Exec } from '../drivers/types';
import { openSource } from './read';
import { clearStatement, groupRows, insertStatements, type Statement } from './statements';

/**
 * Running an import: the file is read row by row, every cell converted by its rule, and the rows are
 * written in batches, as multi-row INSERTs with bind parameters in a transaction (one for everything,
 * or one per batch), or through the driver's bulk API where there are no transactions. Nothing here
 * logs values; the caller logs counts.
 */

/** Examples kept per column (check) and in a summary. */
const EXAMPLES = 5;
const SUMMARY_EXAMPLES = 20;
const PROGRESS_MS = 120;
/** Preview text of the first batch, at most. */
const PREVIEW_CHARS = 400_000;

export class ImportCancelled extends Error {
	constructor() {
		super('Cancelled');
	}
}

/** The table the rows go to: its columns where it has a fixed set (SQL), none for document databases. */
export interface Target {
	engine: PlatformId;
	shape: Omit<TableShape, 'readOnly'> | null;
}

interface Converter {
	columns: string[];
	/** The row's cells for `columns` (`undefined`: left out), or the first cell that can not be read. */
	convert(raw: CellValue[]): { cells: (CellValue | undefined)[]; kinds: ColumnRule['kind'][] } | { invalid: InvalidExample; rule: number };
	/** Every invalid cell of a row (the check counts them all). */
	invalidCells(raw: CellValue[]): { rule: number; example: InvalidExample }[];
}

/** Checks the rules against the table and returns how to turn a file row into a table row. */
export function converter(plan: ImportPlan, fileColumns: string[], target: Target): Converter {
	const { engine, shape } = target;
	const columnOf = new Map<string, ColumnInfo>(shape?.columns.map(c => [c.name, c]) ?? []);
	const seen = new Set<string>();
	for (const rule of plan.rules) {
		if (!rule.target.trim()) throw new Error('A mapped column has no target');
		if (seen.has(rule.target)) throw new Error(`Column ${rule.target} is mapped twice`);
		seen.add(rule.target);
		if (rule.source < 0 || rule.source >= fileColumns.length) throw new Error('A mapped file column does not exist');
		if (shape) {
			const c = columnOf.get(rule.target);
			if (!c) throw new Error(`The table has no column ${rule.target}`);
			if (c.generated) throw new Error(`Column ${rule.target} is generated and can not be written`);
		} else if (rule.target.startsWith('$') || rule.target.includes('\0')) throw new Error(`${rule.target} is not a valid field name`);
	}
	const rules = plan.rules;
	const columns = rules.map(r => r.target);
	const targets = rules.map(r => columnOf.get(r.target));
	const kinds = rules.map(r => r.kind);
	const exampleOf = (raw: CellValue[], i: number, reason: InvalidExample['reason'], row: number): InvalidExample => ({ row, column: rules[i].target, value: (raw[rules[i].source] ?? '').slice(0, 200), reason });
	return {
		columns,
		convert(raw: CellValue[]) {
			const cells: (CellValue | undefined)[] = [];
			for (let i = 0; i < rules.length; i++) {
				const out = convertCell(raw[rules[i].source], rules[i], targets[i], engine, plan.trim);
				if ('invalid' in out) return { invalid: exampleOf(raw, i, out.invalid, 0), rule: i };
				cells.push('omit' in out ? undefined : out.value);
			}
			return { cells, kinds };
		},
		invalidCells(raw: CellValue[]) {
			const out: { rule: number; example: InvalidExample }[] = [];
			for (let i = 0; i < rules.length; i++) {
				const c = convertCell(raw[rules[i].source], rules[i], targets[i], engine, plan.trim);
				if ('invalid' in c) out.push({ rule: i, example: exampleOf(raw, i, c.invalid, 0) });
			}
			return out;
		},
	};
}

/** Reads the whole file with the rules: how many rows and cells can not be imported, with examples. */
export async function checkFile(path: string, plan: ImportPlan, target: Target, signal: AbortSignal): Promise<CheckResult> {
	const source = await openSource(path, plan.settings, signal);
	const convert = converter(plan, source.columns, target);
	const result: CheckResult = { rows: 0, invalidRows: 0, columns: plan.rules.map(() => ({ invalid: 0, examples: [] })) };
	for await (const raw of source.rows) {
		result.rows++;
		if ((result.rows & 1023) === 0 && signal.aborted) throw new ImportCancelled();
		const invalid = convert.invalidCells(raw);
		if (!invalid.length) continue;
		result.invalidRows++;
		for (const { rule, example } of invalid) {
			const c = result.columns[rule];
			c.invalid++;
			if (c.examples.length < EXAMPLES) c.examples.push({ ...example, row: result.rows });
		}
	}
	return result;
}

const toBulk = (cells: (CellValue | undefined)[], kinds: ColumnRule['kind'][]): (BulkValue | undefined)[] => cells.map((v, i) => (v === undefined ? undefined : v === null ? null : { kind: kinds[i], text: v }));

function support(engine: PlatformId): ImportSupport {
	const s = importSupport(engine);
	if (!s) throw new Error('Data can not be imported into this database');
	return s;
}

/** The statements of the first batch with their values written in (display only: the import binds them). */
export async function previewStatements(path: string, plan: ImportPlan, target: Target, session: DriverSession): Promise<{ text: string; rows: number; statements: number }> {
	const s = support(target.engine);
	const source = await openSource(path, plan.settings);
	const convert = converter(plan, source.columns, target);
	const batch: { cells: (CellValue | undefined)[]; kinds: ColumnRule['kind'][] }[] = [];
	const size = Math.min(Math.max(1, plan.batchSize), MAX_BATCH_SIZE);
	for await (const raw of source.rows) {
		const out = convert.convert(raw);
		if ('cells' in out) batch.push(out);
		if (batch.length >= size) break;
	}
	const parts: string[] = [];
	let statements = 0;
	if (!s.sql) {
		const bulk = session.bulk;
		if (!bulk) throw new Error('Data can not be imported into this database');
		if (plan.truncate) parts.push(dialectOf(target.engine) === 'mongodb' ? '-- deleteMany({}) first' : `${clearStatement(target.engine, plan.schema, plan.table)};`);
		if (batch.length)
			parts.push(
				bulk.preview(
					plan.schema,
					plan.table,
					convert.columns,
					batch.map(b => toBulk(b.cells, b.kinds)),
				),
			);
		statements = parts.length;
	} else {
		if (plan.truncate) parts.push(`${clearStatement(target.engine, plan.schema, plan.table)};`);
		const list = sqlStatements(
			target,
			plan,
			convert.columns,
			batch.map(b => b.cells),
			s,
		);
		statements = list.length + (plan.truncate ? 1 : 0);
		let length = 0;
		for (const st of list) {
			const text = `${inlineParams(target.engine, st.sql, st.params)}${st.sql.endsWith(';') ? '' : ';'}`;
			length += text.length;
			parts.push(text);
			if (length > PREVIEW_CHARS) {
				parts.push('-- …');
				break;
			}
		}
	}
	let text = parts.join('\n\n');
	if (text.length > PREVIEW_CHARS) text = `${text.slice(0, PREVIEW_CHARS)}\n-- …`;
	return { text, rows: batch.length, statements };
}

function sqlStatements(target: Target, plan: ImportPlan, columns: string[], rows: (CellValue | undefined)[][], s: ImportSupport): Statement[] {
	const key = target.shape?.primaryKey ?? [];
	// JSON read as JSON goes into json / jsonb columns as a document, not as a string.
	const rawJson = new Set(plan.rules.filter(r => r.kind === 'json' && kindOfType(target.shape?.columns.find(c => c.name === r.target)?.type ?? '') === 'json').map(r => r.target));
	return groupRows(columns, rows).flatMap(g => insertStatements(target.engine, plan.schema, plan.table, g, plan.mode, key, s, rawJson));
}

export interface RunHooks {
	signal: AbortSignal;
	progress(p: Omit<ImportProgress, 'jobId'>): void;
}

/** Runs the import. Never throws for what goes wrong while importing: the summary says what happened. */
export async function runImport(path: string, plan: ImportPlan, target: Target, session: DriverSession, hooks: RunHooks): Promise<ImportSummary> {
	const started = Date.now();
	const s = support(target.engine);
	const single = plan.transaction === 'single' && s.transactions;
	const summary: ImportSummary = { rowsRead: 0, written: 0, skipped: 0, failed: 0, durationMs: 0, cancelled: false, committed: 0, truncated: false, examples: [] };
	const example = (e: InvalidExample): void => void (summary.examples.length < SUMMARY_EXAMPLES && summary.examples.push(e));
	const size = Math.min(Math.max(1, Math.floor(plan.batchSize) || 1), MAX_BATCH_SIZE);
	if (s.sql && !session.transaction) throw new Error('This connection can not write rows with bind parameters');
	if (!s.sql && !session.bulk) throw new Error('Data can not be imported into this database');
	if (plan.mode === 'upsert' && !s.upsert) throw new Error('This database has no upsert');

	const source = await openSource(path, plan.settings, hooks.signal);
	const convert = converter(plan, source.columns, target);
	if (plan.mode === 'upsert') {
		const key = target.shape?.primaryKey ?? [];
		if (!key.length) throw new Error('The table has no primary key to match rows on');
		if (!key.every(k => convert.columns.includes(k))) throw new Error('Every primary key column must be mapped for an upsert');
	}

	let phase: ImportProgress['phase'] = 'rows';
	let last = 0;
	const report = (force: boolean = false): void => {
		const now = Date.now();
		if (!force && now - last < PROGRESS_MS) return;
		last = now;
		hooks.progress({ phase, rowsRead: summary.rowsRead, written: summary.written, skipped: summary.skipped + summary.failed, bytes: source.bytes(), totalBytes: source.totalBytes });
	};
	const checkCancel = (): void => {
		if (hooks.signal.aborted) throw new ImportCancelled();
	};

	type Row = { no: number; cells: (CellValue | undefined)[]; kinds: ColumnRule['kind'][] };
	/** Writes rows with `exec` (SQL) or the bulk API; resolves with the rows written. */
	const write = async (rows: Row[], exec: Exec | null): Promise<number> => {
		if (!rows.length) return 0;
		if (!s.sql)
			return session.bulk!.insert(
				plan.schema,
				plan.table,
				convert.columns,
				rows.map(r => toBulk(r.cells, r.kinds)),
			);
		let n = 0;
		for (const st of sqlStatements(
			target,
			plan,
			convert.columns,
			rows.map(r => r.cells),
			s,
		)) {
			await exec!(st.sql, st.params);
			n += st.rows;
		}
		return n;
	};
	/** A batch on its own (batches mode, bulk platforms): committed when written; with `skip` a failing batch is retried row by row. */
	const writeBatch = async (rows: Row[]): Promise<void> => {
		const once = async (part: Row[]): Promise<number> => {
			if (!s.sql) return write(part, null);
			let n = 0;
			await session.transaction!(async exec => {
				n = await write(part, exec);
			});
			return n;
		};
		try {
			const n = await once(rows);
			summary.written += n;
			summary.committed += n;
		} catch (err) {
			// MongoDB writes in order and stops at the first refused document: the ones before it are saved.
			const done = Math.max(0, Number((err as { written?: unknown }).written) || 0);
			summary.written += done;
			summary.committed += done;
			if (plan.onError !== 'skip') throw Object.assign(err as Error, { row: rows[done]?.no });
			for (const r of rows.slice(done)) {
				checkCancel();
				try {
					const n = await once([r]);
					summary.written += n;
					summary.committed += n;
				} catch (rowErr) {
					summary.failed++;
					example({ row: r.no, message: (rowErr as Error).message.slice(0, 500) });
				}
				report();
			}
		}
	};

	/** Reads the file and hands batches to `flush`; stops at the first unreadable row unless they are skipped. */
	const readAll = async (flush: (rows: Row[]) => Promise<void>): Promise<void> => {
		let batch: Row[] = [];
		for await (const raw of source.rows) {
			summary.rowsRead++;
			const out = convert.convert(raw);
			if ('invalid' in out) {
				const e = { ...out.invalid, row: summary.rowsRead };
				if (plan.onError === 'stop') {
					summary.invalid = e;
					throw new ImportStopped();
				}
				summary.skipped++;
				example(e);
			} else batch.push({ no: summary.rowsRead, ...out });
			if (batch.length >= size) {
				checkCancel();
				await flush(batch);
				batch = [];
			}
			report();
		}
		checkCancel();
		await flush(batch);
	};

	try {
		if (single) {
			await session.transaction!(async exec => {
				if (plan.truncate) {
					phase = 'truncate';
					report(true);
					await exec(clearStatement(target.engine, plan.schema, plan.table), []);
					summary.truncated = true;
					phase = 'rows';
				}
				await readAll(async rows => {
					try {
						summary.written += await write(rows, exec);
					} catch (err) {
						throw Object.assign(err as Error, { row: rows[0]?.no });
					}
				});
				phase = 'commit';
				report(true);
			});
			summary.committed = summary.written;
		} else {
			if (plan.truncate) {
				phase = 'truncate';
				report(true);
				if (s.sql) await session.transaction!(exec => exec(clearStatement(target.engine, plan.schema, plan.table), []).then(() => undefined));
				else await session.bulk!.clear(plan.schema, plan.table);
				summary.truncated = true;
				phase = 'rows';
			}
			await readAll(writeBatch);
		}
	} catch (err) {
		if (err instanceof ImportCancelled || (err as Error).name === 'AbortError') summary.cancelled = true;
		else if (!(err instanceof ImportStopped)) {
			summary.error = (err as Error).message;
			const row = (err as { row?: unknown }).row;
			if (typeof row === 'number') summary.errorRow = row;
		}
		// A rolled-back transaction keeps nothing, the emptying included.
		if (single) {
			summary.committed = 0;
			summary.truncated = false;
		}
	}
	summary.durationMs = Date.now() - started;
	report(true);
	return summary;
}

/** Stopped at an unreadable value (`summary.invalid` says which). */
class ImportStopped extends Error {}
