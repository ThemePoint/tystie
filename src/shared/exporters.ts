import type { CellValue, ExportFormat } from './ipc';
import type { PlatformId } from './platforms';
import { literal, qualifiedName, quoteIdent } from './sqlNames';

/** Rows to write out; `table` names the INSERT target (otherwise `result`). */
export interface ExportTable {
	columns: string[];
	rows: CellValue[][];
	engine: PlatformId;
	table?: { schema: string; name: string };
}

export const EXTENSIONS: Record<ExportFormat, string> = { csv: 'csv', tsv: 'tsv', json: 'json', xlsx: 'xlsx', sql: 'sql', markdown: 'md', xml: 'xml' };

/** A value written as a number (JSON, SQL, Excel). */
export const NUMBER = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i;

/** Columns whose values are all numbers (or NULL); written as numbers in JSON and Excel. */
export const numericColumns = (t: ExportTable): boolean[] => t.columns.map((_c, i) => t.rows.length > 0 && t.rows.every(r => r[i] === null || r[i] === undefined || NUMBER.test(r[i] ?? '')));

function csvCell(value: CellValue): string {
	if (value === null || value === undefined) return '';
	return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

const tsvCell = (value: CellValue): string => (value ?? '').replace(/[\t\n\r]/g, ' ');
const xmlText = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** A column as an element: its own name where XML allows it, `<column name="…">` otherwise. */
function xmlCell(column: string, value: CellValue): string {
	const valid = /^[A-Za-z_][\w.-]*$/.test(column) && !/^xml/i.test(column);
	const open = valid ? column : `column name="${xmlText(column)}"`;
	const close = valid ? column : 'column';
	return value === null || value === undefined ? `<${open} null="true"/>` : `<${open}>${xmlText(value)}</${close}>`;
}
const markdownCell = (value: CellValue): string => (value === null ? 'NULL' : value.replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>'));

/** Every text format (Excel is binary and written in main). `header: false` leaves out the column names of CSV and TSV. */
export function formatRows(format: Exclude<ExportFormat, 'xlsx'>, t: ExportTable, options: { header?: boolean } = {}): string {
	const withHeader = <T>(header: T, rows: T[]): T[] => (options.header === false ? rows : [header, ...rows]);
	switch (format) {
		case 'csv':
			return (
				withHeader(
					t.columns.map(csvCell),
					t.rows.map(r => r.map(csvCell)),
				)
					.map(line => line.join(','))
					.join('\r\n') + '\r\n'
			);
		case 'tsv':
			return (
				withHeader(
					t.columns.map(tsvCell),
					t.rows.map(r => r.map(tsvCell)),
				)
					.map(line => line.join('\t'))
					.join('\n') + '\n'
			);
		case 'json': {
			const numeric = numericColumns(t);
			const objects = t.rows.map(r => Object.fromEntries(t.columns.map((c, i) => [c, r[i] === null || r[i] === undefined ? null : numeric[i] ? Number(r[i]) : r[i]])));
			return JSON.stringify(objects, null, 2) + '\n';
		}
		case 'markdown': {
			const numeric = numericColumns(t);
			const header = `| ${t.columns.map(markdownCell).join(' | ')} |`;
			const rule = `| ${t.columns.map((_c, i) => (numeric[i] ? '---:' : '---')).join(' | ')} |`;
			return [header, rule, ...t.rows.map(r => `| ${r.map(markdownCell).join(' | ')} |`)].join('\n') + '\n';
		}
		case 'xml':
			return ['<?xml version="1.0" encoding="UTF-8"?>', '<rows>', ...t.rows.map(r => `  <row>${t.columns.map((c, i) => `\n    ${xmlCell(c, r[i])}`).join('')}\n  </row>`), '</rows>'].join('\n') + '\n';
		case 'sql': {
			const numeric = numericColumns(t);
			const target = t.table ? qualifiedName(t.engine, t.table.schema, t.table.name) : quoteIdent(t.engine, 'result');
			const columns = t.columns.map(c => quoteIdent(t.engine, c)).join(', ');
			const value = (v: CellValue, i: number): string => (v === null || v === undefined ? 'NULL' : numeric[i] ? v : literal(t.engine, v));
			return t.rows.map(r => `INSERT INTO ${target} (${columns}) VALUES (${r.map(value).join(', ')});`).join('\n') + '\n';
		}
	}
}

/**
 * A text format written piece by piece (exports streamed from a cursor, see main/export): `head`, then
 * `rows` for each chunk, then `tail`; together the same text as formatRows. `numeric` is decided up front
 * (from the column types), and a value that does not look like a number is still written as text.
 */
export function formatStream(format: Exclude<ExportFormat, 'xlsx'>, t: Omit<ExportTable, 'rows'>, numeric: boolean[]): { head(): string; rows(rows: CellValue[][]): string; tail(): string } {
	const isNumber = (v: CellValue, i: number): boolean => !!numeric[i] && v !== null && v !== undefined && NUMBER.test(v);
	let written = 0;
	switch (format) {
		case 'csv':
			return { head: () => t.columns.map(csvCell).join(',') + '\r\n', rows: rows => rows.map(r => r.map(csvCell).join(',') + '\r\n').join(''), tail: () => '' };
		case 'tsv':
			return { head: () => t.columns.map(tsvCell).join('\t') + '\n', rows: rows => rows.map(r => r.map(tsvCell).join('\t') + '\n').join(''), tail: () => '' };
		case 'json':
			return {
				head: () => '[',
				rows: rows =>
					rows
						.map(r => {
							const object = Object.fromEntries(t.columns.map((c, i) => [c, r[i] === null || r[i] === undefined ? null : isNumber(r[i], i) ? Number(r[i]) : r[i]]));
							return (written++ ? ',\n' : '\n') + JSON.stringify(object, null, 2).replace(/^/gm, '  ');
						})
						.join(''),
				tail: () => (written ? '\n]\n' : ']\n'),
			};
		case 'markdown':
			return {
				head: () => `| ${t.columns.map(markdownCell).join(' | ')} |\n| ${t.columns.map((_c, i) => (numeric[i] ? '---:' : '---')).join(' | ')} |\n`,
				rows: rows => rows.map(r => `| ${r.map(markdownCell).join(' | ')} |\n`).join(''),
				tail: () => '',
			};
		case 'xml':
			return {
				head: () => '<?xml version="1.0" encoding="UTF-8"?>\n<rows>\n',
				rows: rows => rows.map(r => `  <row>${t.columns.map((c, i) => `\n    ${xmlCell(c, r[i])}`).join('')}\n  </row>\n`).join(''),
				tail: () => '</rows>\n',
			};
		case 'sql': {
			const target = t.table ? qualifiedName(t.engine, t.table.schema, t.table.name) : quoteIdent(t.engine, 'result');
			const columns = t.columns.map(c => quoteIdent(t.engine, c)).join(', ');
			const value = (v: CellValue, i: number): string => (v === null || v === undefined ? 'NULL' : isNumber(v, i) ? v : literal(t.engine, v));
			return {
				head: () => '',
				rows: rows => {
					written += rows.length;
					return rows.map(r => `INSERT INTO ${target} (${columns}) VALUES (${r.map(value).join(', ')});\n`).join('');
				},
				tail: () => (written ? '' : '\n'),
			};
		}
	}
}
