import type { CellValue, ColumnInfo } from '../../../shared/ipc';
import { NUMBER, numericColumns } from '../../../shared/exporters';
import type { CellEdit, GridRow } from './useTableEdits';

/**
 * Editing a table's text view (JSON, CSV, TSV) and playing it back as pending edits: the text is read
 * strictly, rows are matched by primary key against the rows shown, and what differs becomes cell
 * edits, new rows and (only when asked) deletions. A cell counts as changed only when its text differs
 * from what the export wrote for it, so the text as shown always reads back as "no changes", even
 * where a format can't tell values apart (NULL and an empty string in CSV, line breaks in TSV).
 */

export type EditableTextFormat = 'json' | 'csv' | 'tsv';
export const isEditableTextFormat = (format: string): format is EditableTextFormat => format === 'json' || format === 'csv' || format === 'tsv';

export type TextReason =
	'jsonSyntax' | 'jsonNotArray' | 'jsonNotObject' | 'jsonDuplicateKey' | 'csvQuote' | 'csvStray' | 'header' | 'fieldCount' | 'duplicateColumn' | 'unknownColumn' | 'duplicateKey' | 'missingKey' | 'type' | 'option' | 'notNull' | 'required';

/** Why the text can't be applied, at a line of the text (1-based). */
export interface TextProblem {
	line: number;
	reason: TextReason;
	params?: Record<string, string | number>;
}

/** A value as read from the text. JSON keeps a number's own digits (no rounding of big integers). */
export type TextCell =
	| { kind: 'null' }
	| { kind: 'text'; value: string }
	| { kind: 'number'; source: string }
	| { kind: 'bool'; value: boolean }
	/** A nested object or array, as compact JSON. */
	| { kind: 'raw'; value: string }
	/** A CSV / TSV field; `quoted`: written in quotes (CSV), so empty means an empty string. */
	| { kind: 'field'; value: string; quoted: boolean };

/** One row of the text: only the columns it names (a JSON key left out stays as it is). */
export interface TextRow {
	line: number;
	cells: Map<string, TextCell>;
}

export type ParsedText = { rows: TextRow[]; header?: { line: number; columns: string[] } } | { problem: TextProblem };

// ---- reading ----

function lineIndex(text: string): (pos: number) => number {
	const starts = [0];
	for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
	return pos => {
		let lo = 0;
		let hi = starts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (starts[mid] <= pos) lo = mid;
			else hi = mid - 1;
		}
		return lo + 1;
	};
}

class JsonFailure {
	constructor(
		public pos: number,
		public reason: TextReason,
		public params?: Record<string, string | number>,
	) {}
}

const NUMBER_TOKEN = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/** An array of objects, read with positions; nested values are checked and kept as JSON. */
function parseJson(text: string): ParsedText {
	const lineOf = lineIndex(text);
	let i = 0;
	const ws = (): void => {
		while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++;
	};
	const fail = (reason: TextReason = 'jsonSyntax', params?: Record<string, string | number>): never => {
		throw new JsonFailure(i, reason, params);
	};
	const string = (): string => {
		const start = i++;
		while (i < text.length && text[i] !== '"') {
			if (text.charCodeAt(i) < 0x20) fail();
			i += text[i] === '\\' ? 2 : 1;
		}
		if (i >= text.length) {
			i = start;
			fail();
		}
		i++;
		try {
			return JSON.parse(text.slice(start, i)) as string;
		} catch {
			i = start;
			return fail();
		}
	};
	const literal = (word: string): void => {
		if (text.startsWith(word, i)) i += word.length;
		else fail();
	};
	/** Any value, only checked (for nested objects and arrays). */
	const skip = (depth: number): void => {
		ws();
		const c = text[i];
		if (depth > 200) fail();
		if (c === '"') return void string();
		if (c === '{' || c === '[') {
			const close = c === '{' ? '}' : ']';
			i++;
			ws();
			if (text[i] === close) return void i++;
			for (;;) {
				if (c === '{') {
					ws();
					if (text[i] !== '"') fail();
					string();
					ws();
					if (text[i++] !== ':') {
						i--;
						fail();
					}
				}
				skip(depth + 1);
				ws();
				if (text[i] === ',') {
					i++;
					continue;
				}
				if (text[i] === close) return void i++;
				fail();
			}
		}
		if (c === 't') return literal('true');
		if (c === 'f') return literal('false');
		if (c === 'n') return literal('null');
		NUMBER_TOKEN.lastIndex = i;
		const m = NUMBER_TOKEN.exec(text);
		if (!m) fail();
		i += m![0].length;
	};
	const value = (): TextCell => {
		ws();
		const c = text[i];
		if (c === '"') return { kind: 'text', value: string() };
		if (c === '{' || c === '[') {
			const start = i;
			skip(0);
			return { kind: 'raw', value: JSON.stringify(JSON.parse(text.slice(start, i))) };
		}
		if (c === 't' || c === 'f') {
			literal(c === 't' ? 'true' : 'false');
			return { kind: 'bool', value: c === 't' };
		}
		if (c === 'n') {
			literal('null');
			return { kind: 'null' };
		}
		NUMBER_TOKEN.lastIndex = i;
		const m = NUMBER_TOKEN.exec(text);
		if (!m) return fail();
		i += m[0].length;
		return { kind: 'number', source: m[0] };
	};
	try {
		ws();
		if (text[i] !== '[') fail('jsonNotArray');
		i++;
		const rows: TextRow[] = [];
		ws();
		if (text[i] === ']') i++;
		else
			for (;;) {
				ws();
				if (text[i] !== '{') fail(i < text.length ? 'jsonNotObject' : 'jsonSyntax');
				const line = lineOf(i);
				i++;
				const cells = new Map<string, TextCell>();
				ws();
				if (text[i] === '}') i++;
				else
					for (;;) {
						ws();
						if (text[i] !== '"') fail();
						const keyAt = i;
						const key = string();
						if (cells.has(key)) {
							i = keyAt;
							fail('jsonDuplicateKey', { column: key });
						}
						ws();
						if (text[i] !== ':') fail();
						i++;
						cells.set(key, value());
						ws();
						if (text[i] === ',') {
							i++;
							continue;
						}
						if (text[i] === '}') {
							i++;
							break;
						}
						fail();
					}
				rows.push({ line, cells });
				ws();
				if (text[i] === ',') {
					i++;
					continue;
				}
				if (text[i] === ']') {
					i++;
					break;
				}
				fail();
			}
		ws();
		if (i < text.length) fail();
		return { rows };
	} catch (err) {
		if (err instanceof JsonFailure) return { problem: { line: lineOf(Math.min(err.pos, text.length)), reason: err.reason, ...(err.params ? { params: err.params } : {}) } };
		throw err;
	}
}

/** Records of CSV (RFC 4180, as the export writes it) with the line each starts on. */
function csvRecords(text: string): { line: number; fields: { value: string; quoted: boolean }[] }[] | TextProblem {
	const records: { line: number; fields: { value: string; quoted: boolean }[] }[] = [];
	let line = 1;
	let i = 0;
	while (i < text.length) {
		const start = line;
		const fields: { value: string; quoted: boolean }[] = [];
		for (;;) {
			if (text[i] === '"') {
				const quoteLine = line;
				let value = '';
				i++;
				for (;;) {
					if (i >= text.length) return { line: quoteLine, reason: 'csvQuote' };
					const c = text[i];
					if (c === '"') {
						if (text[i + 1] === '"') {
							value += '"';
							i += 2;
							continue;
						}
						i++;
						break;
					}
					if (c === '\n') line++;
					value += c;
					i++;
				}
				fields.push({ value, quoted: true });
				const next = text[i];
				if (next !== undefined && next !== ',' && next !== '\n' && next !== '\r') return { line, reason: 'csvStray' };
			} else {
				let end = i;
				while (end < text.length && text[end] !== ',' && text[end] !== '\n' && text[end] !== '\r') end++;
				const value = text.slice(i, end);
				if (value.includes('"')) return { line, reason: 'csvStray' };
				fields.push({ value, quoted: false });
				i = end;
			}
			if (text[i] === ',') {
				i++;
				continue;
			}
			break;
		}
		if (text[i] === '\r') i++;
		if (text[i] === '\n') {
			i++;
			line++;
		}
		records.push({ line: start, fields });
	}
	return records;
}

function tsvRecords(text: string): { line: number; fields: { value: string; quoted: boolean }[] }[] {
	const lines = text.split('\n');
	if (lines[lines.length - 1] === '') lines.pop();
	return lines.map((l, n) => ({
		line: n + 1,
		fields: l
			.replace(/\r$/, '')
			.split('\t')
			.map(value => ({ value, quoted: false })),
	}));
}

/** A header line with column names, then one record per row. */
function parseDelimited(text: string, format: 'csv' | 'tsv'): ParsedText {
	const records = format === 'csv' ? csvRecords(text) : tsvRecords(text);
	if (!Array.isArray(records)) return { problem: records };
	const [head, ...body] = records;
	if (!head || (head.fields.length === 1 && head.fields[0].value === '')) return { problem: { line: 1, reason: 'header' } };
	const columns = head.fields.map(f => f.value);
	const seen = new Set<string>();
	for (const c of columns) {
		if (seen.has(c)) return { problem: { line: head.line, reason: 'duplicateColumn', params: { column: c } } };
		seen.add(c);
	}
	const rows: TextRow[] = [];
	for (const record of body) {
		// A blank line between rows (several columns): nothing. With one column it is a row with an empty value.
		if (columns.length > 1 && record.fields.length === 1 && record.fields[0].value === '' && !record.fields[0].quoted) continue;
		if (record.fields.length !== columns.length) return { problem: { line: record.line, reason: 'fieldCount', params: { found: record.fields.length, expected: columns.length } } };
		rows.push({ line: record.line, cells: new Map(columns.map((c, j) => [c, { kind: 'field', ...record.fields[j] }])) });
	}
	return { rows, header: { line: head.line, columns } };
}

export function parseText(format: EditableTextFormat, text: string): ParsedText {
	return format === 'json' ? parseJson(text) : parseDelimited(text, format);
}

// ---- comparing with the rows shown ----

const unifyBreaks = (value: string): string => value.replace(/\r\n?/g, '\n');

/** What the export wrote for a value, comparable with `cellToken`. */
function valueToken(format: EditableTextFormat, value: CellValue | undefined, numeric: boolean): string {
	if (value === null || value === undefined) return format === 'json' ? 'null' : '';
	if (format === 'json') return numeric && NUMBER.test(value) ? `n:${Number(value)}` : `s:${value}`;
	// The editor keeps line breaks as \n: a value with \r\n in quotes is still the same.
	return format === 'tsv' ? value.replace(/[\t\n\r]/g, ' ') : unifyBreaks(value);
}
function cellToken(cell: TextCell): string {
	switch (cell.kind) {
		case 'null':
			return 'null';
		case 'text':
			return `s:${cell.value}`;
		case 'number':
			return `n:${Number(cell.source)}`;
		case 'bool':
			return `b:${cell.value}`;
		case 'raw':
			return `r:${cell.value}`;
		case 'field':
			// Quotes around nothing: an empty string, which the export writes without them.
			return cell.quoted && cell.value === '' ? '\u0000""' : unifyBreaks(cell.value);
	}
}

const TEXTUAL = /char|text|string|clob|citext|name|enum|set/i;
/** An unquoted empty field: NULL, or an empty string where NULL is not allowed but text is. */
const emptyField = (column: ColumnInfo | undefined): CellValue => (column && !column.nullable && TEXTUAL.test(column.type) ? '' : null);

/** The value a text cell stands for. */
function cellValue(cell: TextCell, column: ColumnInfo | undefined): CellValue {
	switch (cell.kind) {
		case 'null':
			return null;
		case 'text':
		case 'raw':
			return cell.value;
		case 'number':
			return cell.source;
		case 'bool':
			return String(cell.value);
		case 'field':
			return cell.value === '' && !cell.quoted ? emptyField(column) : cell.value;
	}
}
/** A CSV / TSV field left empty in a new row: the column's default when it has one. */
const isBlank = (cell: TextCell): boolean => cell.kind === 'null' || (cell.kind === 'field' && cell.value === '' && !cell.quoted);

const INTEGER = /^(tiny|small|medium|big)?int(eger)?\d*( unsigned)?$|^(small|big)?serial\d*$|^int[248]$|^(u?int(8|16|32|64|128|256))$/i;
const DECIMAL = /^(numeric|decimal|real|double( precision)?|float\d*|float[48]|number|dec)(\s*\(.*\))?( unsigned)?$/i;
const BOOLEAN = /^bool(ean)?$/i;
const UUID_TYPE = /^uuid$/i;
const JSON_TYPE = /^jsonb?$/i;

/** Cheap checks of a value against the column type; anything not recognised passes (the database decides). */
function typeProblem(value: string, column: ColumnInfo): 'type' | 'option' | null {
	const type = column.type.trim();
	if (type.includes('[]') || type.startsWith('_')) return null;
	if (column.options?.length && !column.options.includes(value)) return 'option';
	if (INTEGER.test(type)) return /^\s*[+-]?\d+\s*$/.test(value) ? null : 'type';
	if (DECIMAL.test(type)) return /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(value) || /^[+-]?(nan|infinity|inf)$/i.test(value.trim()) ? null : 'type';
	if (BOOLEAN.test(type)) return /^\s*(true|false|t|f|1|0|yes|no|y|n|on|off)\s*$/i.test(value) ? null : 'type';
	if (UUID_TYPE.test(type)) return /^\s*\{?[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\}?\s*$/i.test(value) ? null : 'type';
	if (JSON_TYPE.test(type)) {
		try {
			JSON.parse(value);
			return null;
		} catch {
			return 'type';
		}
	}
	return null;
}

export interface DiffInput {
	format: EditableTextFormat;
	/** Result columns, in the grid's order. */
	columns: string[];
	/** The rows as the grid shows them (with unsaved edits; new rows after the loaded ones). */
	rows: GridRow[];
	/** How many of `rows` were loaded (the others are unsaved new rows). */
	loaded: number;
	primaryKey: string[];
	/** The table's columns (types, NULL, defaults). */
	table: ColumnInfo[];
	/** Result columns that can't be written (generated, binary, expressions). */
	readOnly: Set<number>;
}

export interface TextDiff {
	/** Cells of existing and unsaved new rows, by grid row index. */
	cells: CellEdit[];
	/** New rows: their values by column index (a column left out gets its default). */
	inserts: { col: number; value: CellValue }[][];
	/** Rows marked for deletion that the text has again: the mark is taken back. */
	restore: number[];
	/** Rows shown (loaded or new) that the text leaves out: deleted only when asked. */
	missing: number[];
	/** Changes to key and read-only columns, left out. */
	ignored: number;
}

const short = (value: string): string => (value.length > 40 ? `${value.slice(0, 40)}…` : value);

/** The text compared with the rows shown: what to change, or why it can't be applied. */
export function diffText(input: DiffInput, parsed: { rows: TextRow[]; header?: { line: number; columns: string[] } }): TextDiff | { problems: TextProblem[] } {
	const { format, columns, rows, loaded, primaryKey, readOnly } = input;
	const problems: TextProblem[] = [];
	const columnIndex = new Map(columns.map((c, i) => [c, i]));
	const info = columns.map(c => input.table.find(t => t.name === c));
	const keyIndexes = primaryKey.map(k => columnIndex.get(k) ?? -1);
	const isKey = new Set(keyIndexes);
	// Numbers as the text view wrote them: over the rows it shows.
	const shown = rows.map((r, i) => ({ r, i })).filter(({ r }) => r.state !== 'deleted');
	const numeric = numericColumns({ columns, rows: shown.map(({ r }) => r.cells.map(v => v ?? null)), engine: 'postgres' });
	const token = (row: number, col: number): string => valueToken(format, rows[row].cells[col], numeric[col]);

	// Columns the text names must be the result's.
	if (parsed.header) {
		const unknown = parsed.header.columns.find(c => !columnIndex.has(c));
		if (unknown !== undefined) return { problems: [{ line: parsed.header.line, reason: 'unknownColumn', params: { column: unknown } }] };
	} else
		for (const row of parsed.rows)
			for (const name of row.cells.keys())
				if (!columnIndex.has(name)) {
					problems.push({ line: row.line, reason: 'unknownColumn', params: { column: name } });
					break;
				}
	if (problems.length) return { problems };

	// ---- matching by key ----
	const keyOfText = (row: TextRow): string | null => {
		const parts: string[] = [];
		for (const k of primaryKey) {
			const cell = row.cells.get(k);
			if (!cell || isBlank(cell)) return null;
			parts.push(cellToken(cell));
		}
		return JSON.stringify(parts);
	};
	const keyOfRow = (row: number): string => JSON.stringify(keyIndexes.map(i => token(row, i)));
	const byKey = new Map<string, number>();
	for (let r = 0; r < loaded; r++) byKey.set(keyOfRow(r), r);

	const matched = new Map<number, number>(); // text row index → grid row
	const seen = new Map<string, number>();
	const unmatched: number[] = [];
	parsed.rows.forEach((row, t) => {
		const key = keyOfText(row);
		if (key !== null) {
			if (seen.has(key)) {
				problems.push({ line: row.line, reason: 'duplicateKey', params: { key: primaryKey.map(k => short(String(cellValue(row.cells.get(k)!, undefined)))).join(', ') } });
				return;
			}
			seen.set(key, t);
			const r = byKey.get(key);
			if (r !== undefined) return void matched.set(t, r);
		}
		unmatched.push(t);
	});
	if (problems.length) return { problems };

	const taken = new Set(matched.values());
	let missingLoaded = shown.filter(({ i }) => i < loaded && !taken.has(i)).map(({ i }) => i);
	/** Share of the other columns that are as they were (null: the text names none). */
	const alike = (t: number, r: number): number | null => {
		let compared = 0;
		let same = 0;
		for (const [name, cell] of parsed.rows[t].cells) {
			const col = columnIndex.get(name)!;
			if (isKey.has(col)) continue;
			compared++;
			if (cellToken(cell) === token(r, col)) same++;
		}
		return compared ? same / compared : null;
	};
	// A row whose key was changed in the text: a row the text lost, with everything else as it was, or
	// at its place with at least half of it as it was.
	const keyMoved = new Map<number, number>();
	const position = new Map(shown.map(({ i }, n) => [i, n]));
	for (const t of [...unmatched]) {
		if (keyOfText(parsed.rows[t]) === null) continue;
		const candidates = missingLoaded.filter(r => alike(t, r) === 1 || (position.get(r) === t && (alike(t, r) ?? 0) >= 0.5));
		if (!candidates.length) continue;
		const r = candidates.find(c => position.get(c) === t) ?? candidates[0];
		keyMoved.set(t, r);
		missingLoaded = missingLoaded.filter(c => c !== r);
		unmatched.splice(unmatched.indexOf(t), 1);
	}

	// The other rows of the text: unsaved new rows (the same first), else rows to add.
	const pendingNew = rows.map((_r, i) => i).filter(i => i >= loaded);
	const sameRow = (t: number, r: number): boolean => [...parsed.rows[t].cells].every(([name, cell]) => cellToken(cell) === token(r, columnIndex.get(name)!));
	const newMatched = new Map<number, number>();
	for (const t of unmatched) {
		const r = pendingNew.find(p => ![...newMatched.values()].includes(p) && sameRow(t, p));
		if (r !== undefined) newMatched.set(t, r);
	}
	// Then the most alike (an edited new row stays that row), in order where none is.
	const sameCells = (t: number, r: number): number => [...parsed.rows[t].cells].filter(([name, cell]) => cellToken(cell) === token(r, columnIndex.get(name)!)).length;
	for (const t of unmatched) {
		if (newMatched.has(t)) continue;
		let best: number | undefined;
		for (const p of pendingNew) if (![...newMatched.values()].includes(p) && (best === undefined || sameCells(t, p) > sameCells(t, best))) best = p;
		if (best === undefined) break;
		newMatched.set(t, best);
	}
	const usedNew = new Set(newMatched.values());
	const keyGenerated = primaryKey.every(k => {
		const c = input.table.find(t => t.name === k);
		return !!c && (c.hasDefault || c.generated);
	});

	// ---- what changes ----
	const diff: TextDiff = { cells: [], inserts: [], restore: [], missing: [...missingLoaded, ...pendingNew.filter(p => !usedNew.has(p))], ignored: 0 };
	/** A changed value: checked against the column, or a problem. */
	const checked = (row: TextRow, name: string, value: CellValue): boolean => {
		const column = info[columnIndex.get(name)!];
		if (!column) return true;
		if (value === null) {
			if (column.nullable) return true;
			problems.push({ line: row.line, reason: 'notNull', params: { column: name } });
			return false;
		}
		const problem = typeProblem(value, column);
		if (!problem) return true;
		problems.push({ line: row.line, reason: problem, params: { column: name, type: column.type, value: short(value) } });
		return false;
	};
	/** Changes of an existing or unsaved new row. */
	const update = (t: number, r: number, isNew: boolean): void => {
		const row = parsed.rows[t];
		for (const [name, cell] of row.cells) {
			const col = columnIndex.get(name)!;
			if (cellToken(cell) === token(r, col)) continue;
			if ((isKey.has(col) && !isNew) || readOnly.has(col)) {
				diff.ignored++;
				continue;
			}
			const column = info[col];
			// A new row's empty field: back to the default where there is one.
			const value = isNew && format !== 'json' && isBlank(cell) && column?.hasDefault ? undefined : cellValue(cell, column);
			if (value === rows[r].cells[col]) continue;
			if (value !== undefined && !checked(row, name, value)) continue;
			diff.cells.push({ row: r, col, value });
		}
	};
	parsed.rows.forEach((row, t) => {
		const r = matched.get(t) ?? keyMoved.get(t);
		if (r !== undefined) {
			if (rows[r].state === 'deleted') diff.restore.push(r);
			update(t, r, false);
			return;
		}
		const p = newMatched.get(t);
		if (p !== undefined) return update(t, p, true);
		// A row to add.
		if (keyOfText(row) === null && !keyGenerated) {
			problems.push({ line: row.line, reason: 'missingKey', params: { columns: primaryKey.join(', ') } });
			return;
		}
		const values: { col: number; value: CellValue }[] = [];
		for (const [name, cell] of row.cells) {
			const col = columnIndex.get(name)!;
			const column = info[col];
			if (readOnly.has(col)) {
				if (!isBlank(cell)) diff.ignored++;
				continue;
			}
			// Left empty: the default (generated keys, columns with a default); JSON null means NULL, except for a generated key.
			if (isBlank(cell) && (isKey.has(col) ? keyGenerated : format !== 'json' && column?.hasDefault)) continue;
			const value = cellValue(cell, column);
			if (checked(row, name, value)) values.push({ col, value });
		}
		for (const column of info)
			if (column && !column.nullable && !column.hasDefault && !column.generated && !row.cells.has(column.name) && !readOnly.has(columnIndex.get(column.name)!))
				problems.push({ line: row.line, reason: 'required', params: { column: column.name } });
		diff.inserts.push(values);
	});
	if (problems.length) return { problems };
	return diff;
}

/** Nothing would change. */
export const emptyDiff = (diff: TextDiff): boolean => !diff.cells.length && !diff.inserts.length && !diff.restore.length && !diff.missing.length;

/** The edits a diff needs, as one undo step; `deleteMissing` also marks the rows the text left out. */
export function applyTextDiff(edits: { batch(change: () => void): void; setCells(cells: CellEdit[]): void; addRow(): number; toggleDeletes(rows: number[]): void }, diff: TextDiff, loaded: number, deleteMissing: boolean): void {
	edits.batch(() => {
		if (diff.restore.length) edits.toggleDeletes(diff.restore);
		if (diff.cells.length) edits.setCells(diff.cells);
		for (const values of diff.inserts) {
			const row = edits.addRow();
			if (values.length) edits.setCells(values.map(v => ({ row, col: v.col, value: v.value })));
		}
		if (!deleteMissing) return;
		// Loaded rows get a mark; unsaved new rows go (last first, so the indexes still hold).
		const marks = diff.missing.filter(r => r < loaded);
		if (marks.length) edits.toggleDeletes(marks);
		const added = diff.missing.filter(r => r >= loaded).sort((a, b) => b - a);
		if (added.length) edits.toggleDeletes(added);
	});
}
