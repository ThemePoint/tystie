import type { CellValue, QueryResult, SchemaInfo, TableShape } from '../../../shared/ipc';
import type { PlatformId } from '../../../shared/platforms';
import { traceSource, type TracedSource } from '../data/rowLinks';

/**
 * Whether a console result can be edited like a table page: a plain `select … from one table`, whose
 * table has a primary key that is in the result under its own name. Rows are then found by that key
 * (parameters of the statement don't matter). Columns that are expressions or renamed stay read-only.
 */

/** Why a result can't be edited (`other`: no SELECT, nothing to say); the table's own reasons (TableShape.readOnly) pass through. */
export type NotEditable = 'other' | 'statement' | 'grouped' | 'table' | 'noPrimaryKey' | 'keyMissing' | 'view' | 'route' | 'connection' | 'transaction';

/** Comments and string literals blanked, so keywords inside them don't count. */
const codeOnly = (sql: string): string =>
	sql
		.replace(/--[^\n]*/g, ' ')
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/'(?:[^']|'')*'/g, "''")
		.replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, "''");

const AGGREGATE =
	/\b(count|sum|avg|min|max|array_agg|string_agg|group_concat|json_agg|jsonb_agg|json_object_agg|jsonb_object_agg|json_arrayagg|json_objectagg|listagg|bool_and|bool_or|every|bit_and|bit_or|stddev|stddev_pop|stddev_samp|variance|var_pop|var_samp|median|percentile_cont|percentile_disc|mode|xmlagg|any_value|approx_count_distinct)\s*\(/i;

/** The one table a statement reads, or why it is not that simple. */
export function editableSource(sql: string, engine: PlatformId, resultColumns: string[], schemas: SchemaInfo[], defaultSchema?: string): { source: TracedSource } | { reason: NotEditable } {
	const code = codeOnly(sql).trim();
	if (!/^select\b/i.test(code)) return { reason: /^(with|\(\s*select)\b/i.test(code) ? 'statement' : 'other' };
	const list = /^select\b([\s\S]*?)\bfrom\b/i.exec(code)?.[1] ?? code;
	if (/^\s*distinct\b/i.test(list) || /\b(group\s+by|having|over\s*\(|window)\b/i.test(code) || AGGREGATE.test(list)) return { reason: 'grouped' };
	const source = traceSource(sql, engine, resultColumns, schemas, defaultSchema);
	return source ? { source } : { reason: 'statement' };
}

/**
 * With the table's structure: the result columns that can't be edited, or why nothing can. A column
 * is editable when it shows a table column under that column's own name, once.
 */
export function editableColumns(source: TracedSource, shape: TableShape | null, resultColumns: string[]): { readOnly: Set<number> } | { reason: NotEditable; missing?: string[] } {
	if (!shape) return { reason: 'table' };
	if (shape.readOnly) return { reason: shape.readOnly };
	if (!shape.primaryKey.length) return { reason: 'noPrimaryKey' };
	const plain = resultColumns.map((name, i) => {
		const own = source.columns[i];
		return !!own && own.toLowerCase() === name.toLowerCase() && shape.columns.some(c => c.name === name) && resultColumns.indexOf(name) === resultColumns.lastIndexOf(name);
	});
	const missing = shape.primaryKey.filter(k => !plain[resultColumns.indexOf(k)]);
	if (missing.length) return { reason: 'keyMissing', missing };
	return { readOnly: new Set(resultColumns.map((_n, i) => i).filter(i => !plain[i])) };
}

/** A saved update: the row's key before and after (an edited key column moves the row) and the values sent. */
export interface SavedUpdate {
	before: Record<string, CellValue>;
	after: Record<string, CellValue>;
	values: Record<string, CellValue>;
}

/** The key of a row as the edits identify it. */
export const keyText = (values: (CellValue | undefined)[]): string => JSON.stringify(values);

/**
 * After saving: the result's rows updated in place (so its other views and exports see the new values).
 * Deleted rows go, updated rows take what the table holds now (`fresh`, by key) or else the values sent.
 * Read-only columns (expressions) keep what they showed.
 */
export function patchRows(result: QueryResult, primaryKey: string[], updates: SavedUpdate[], deletes: Record<string, CellValue>[], fresh: Map<string, Record<string, CellValue>>, readOnly: Set<number>): void {
	const keyIndexes = primaryKey.map(k => result.columns.indexOf(k));
	const gone = new Set(deletes.map(d => keyText(primaryKey.map(k => d[k]))));
	const updated = new Map(updates.map(u => [keyText(primaryKey.map(k => u.before[k])), u]));
	const rows: CellValue[][] = [];
	for (const row of result.rows) {
		const key = keyText(keyIndexes.map(i => row[i]));
		if (gone.has(key)) continue;
		const update = updated.get(key);
		if (!update) {
			rows.push(row);
			continue;
		}
		const now = fresh.get(keyText(primaryKey.map(k => update.after[k])));
		rows.push(
			row.map((cell, i) => {
				const name = result.columns[i];
				if (readOnly.has(i)) return cell;
				if (now && name in now) return now[name];
				return name in update.values ? update.values[name] : cell;
			}),
		);
	}
	result.rows.length = 0;
	for (const row of rows) result.rows.push(row);
}
