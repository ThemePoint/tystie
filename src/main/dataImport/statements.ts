import type { CellValue } from '../../shared/ipc';
import { dialectOf, type PlatformId } from '../../shared/platforms';
import { placeholder, qualifiedName, quoteIdent } from '../../shared/sqlNames';
import type { ImportMode } from '../../shared/dataImport';

/**
 * The statements of an import: multi-row INSERTs with bind parameters (values never go into the SQL
 * text), as upsert per dialect where asked for, and emptying the table first.
 */

export interface Statement {
	sql: string;
	params: CellValue[];
	rows: number;
}

/** Rows that leave out the same columns (their defaults) share one INSERT. */
export interface RowGroup {
	columns: string[];
	rows: CellValue[][];
}

export function clearStatement(engine: PlatformId, schema: string, table: string): string {
	const name = qualifiedName(engine, schema, table);
	// TRUNCATE commits on its own in MySQL and fails on referenced tables in SQL Server: DELETE stays inside the transaction.
	const d = dialectOf(engine);
	return d === 'postgres' || d === 'clickhouse' ? `truncate table ${name}` : `delete from ${name}`;
}

/** Upsert: of rows with the same key in one statement only the last counts (databases refuse to touch a row twice). */
function lastPerKey(rows: CellValue[][], keyIndexes: number[]): CellValue[][] {
	const seen = new Map<string, number>();
	rows.forEach((r, i) => seen.set(JSON.stringify(keyIndexes.map(k => r[k])), i));
	return rows.filter((_r, i) => seen.get(JSON.stringify(keyIndexes.map(k => rows[i][k]))) === i);
}

/** Whole rows in one JSON parameter: PostgreSQL reads them with json_populate_recordset (Redshift can not). */
const jsonRows = (engine: PlatformId): boolean => dialectOf(engine) === 'postgres' && engine !== 'redshift';

/** Rows as a JSON array of objects: text values as strings, `raw` columns (JSON values) as themselves. */
function rowsJson(columns: string[], rows: CellValue[][], raw: ReadonlySet<string>): string {
	const keys = columns.map(c => JSON.stringify(c));
	const flags = columns.map(c => raw.has(c));
	return `[${rows.map(r => `{${r.map((v, i) => `${keys[i]}:${v === null ? 'null' : flags[i] ? v : JSON.stringify(v)}`).join(',')}}`).join(',')}]`;
}

/**
 * INSERTs for a group of rows, as many rows per statement as the dialect takes (`maxParams`, `maxRows`).
 * `key`: the primary key, for upserts. `rawJson`: columns whose values are JSON documents (not text).
 *
 * PostgreSQL gets the rows as one JSON parameter (json_populate_recordset converts every value with the
 * column type's own input, like a typed literal): thousands of bind parameters make it slow to plan.
 */
export function insertStatements(engine: PlatformId, schema: string, table: string, group: RowGroup, mode: ImportMode, key: string[], limits: { maxParams: number; maxRows: number }, rawJson: ReadonlySet<string> = new Set()): Statement[] {
	const d = dialectOf(engine);
	const name = qualifiedName(engine, schema, table);
	const q = (c: string): string => quoteIdent(engine, c);
	const { columns } = group;
	const keyIndexes = key.map(k => columns.indexOf(k));
	const upsert = mode === 'upsert' && key.length > 0 && keyIndexes.every(i => i >= 0);
	const rows = upsert ? lastPerKey(group.rows, keyIndexes) : group.rows;
	const json = jsonRows(engine) && columns.length > 0;
	const perStatement = json ? Math.max(1, limits.maxRows) : Math.max(1, Math.min(limits.maxRows, Math.floor(limits.maxParams / Math.max(1, columns.length))));
	const others = columns.filter(c => !key.includes(c));
	const out: Statement[] = [];
	for (let start = 0; start < rows.length; start += perStatement) {
		const chunk = rows.slice(start, start + perStatement);
		const params: CellValue[] = [];
		const values = json
			? ''
			: chunk
					.map(r => {
						const cells = r.map(v => {
							params.push(v);
							return placeholder(engine, params.length);
						});
						return `(${cells.join(', ')})`;
					})
					.join(', ');
		const list = columns.map(q).join(', ');
		let sql: string;
		if (json) params.push(rowsJson(columns, chunk, rawJson));
		const rowsSql = json ? `select ${list} from json_populate_recordset(null::${name}, $1::json)` : `values ${values}`;
		if (columns.length === 0) sql = d === 'mysql' ? `insert into ${name} () values ()` : `insert into ${name} default values`;
		else if (!upsert) sql = `insert into ${name} (${list}) ${rowsSql}`;
		else if (d === 'mysql') sql = `insert into ${name} (${list}) values ${values} on duplicate key update ${(others.length ? others : key).map(c => `${q(c)} = values(${q(c)})`).join(', ')}`;
		else if (d === 'sqlserver') {
			const on = key.map(k => `t.${q(k)} = s.${q(k)}`).join(' and ');
			const set = others.map(c => `t.${q(c)} = s.${q(c)}`).join(', ');
			sql = `merge into ${name} with (holdlock) as t using (values ${values}) as s (${list}) on ${on}${set ? ` when matched then update set ${set}` : ''} when not matched then insert (${list}) values (${columns.map(c => `s.${q(c)}`).join(', ')});`;
		} else {
			// PostgreSQL, SQLite, DuckDB: ON CONFLICT on the primary key.
			const set = others.map(c => `${q(c)} = excluded.${q(c)}`).join(', ');
			sql = `insert into ${name} (${list}) ${rowsSql} on conflict (${key.map(q).join(', ')}) do ${set ? `update set ${set}` : 'nothing'}`;
		}
		out.push({ sql, params, rows: columns.length === 0 ? 1 : chunk.length });
		// Rows without any column are inserted one statement each.
		if (columns.length === 0) for (let i = 1; i < chunk.length; i++) out.push({ sql, params: [], rows: 1 });
	}
	return out;
}

/** Rows grouped by the columns they leave out (`undefined` cells), first-seen order kept. */
export function groupRows(columns: string[], rows: (CellValue | undefined)[][]): RowGroup[] {
	const groups = new Map<string, RowGroup & { keep: number[] }>();
	for (const r of rows) {
		const mask = r.map(v => (v === undefined ? '0' : '1')).join('');
		let g = groups.get(mask);
		if (!g) {
			const keep = r.flatMap((v, i) => (v === undefined ? [] : [i]));
			g = { columns: keep.map(i => columns[i]), rows: [], keep };
			groups.set(mask, g);
		}
		g.rows.push(g.keep.map(i => r[i] as CellValue));
	}
	return [...groups.values()].map(({ columns: c, rows: r }) => ({ columns: c, rows: r }));
}
