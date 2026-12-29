import type { CellValue, ColumnInfo } from './ipc';
import { dialectOf, type PlatformId } from './platforms';
import type { DesignColumn } from './tableDesign';

/**
 * Importing rows from a file (CSV / TSV, JSON / NDJSON, Excel) into a table. Main reads the file and
 * writes the rows (main/dataImport); the window chooses how: which file column goes where, and how its
 * text is read (numbers with comma or dot, dates, booleans, empty cells). The conversion lives here so
 * the preview in the window and the import in main read every cell the same way.
 */

export type ImportFormat = 'csv' | 'json' | 'ndjson' | 'xlsx';
export const IMPORT_FORMATS: ImportFormat[] = ['csv', 'json', 'ndjson', 'xlsx'];
/** windows-1252 is what "Latin-1" files from Excel and older tools really are (€ and quotes included). */
export type ImportEncoding = 'utf-8' | 'windows-1252' | 'utf-16le';
export const IMPORT_ENCODINGS: ImportEncoding[] = ['utf-8', 'windows-1252', 'utf-16le'];
export const IMPORT_DELIMITERS = [',', ';', '\t', '|'] as const;
/** File types offered by the file picker and accepted when dropped. */
export const IMPORT_EXTENSIONS = ['csv', 'tsv', 'tab', 'txt', 'json', 'ndjson', 'jsonl', 'xlsx'];

/** How the file is read; detected when it is opened, changeable in the dialog. */
export interface ParseSettings {
	format: ImportFormat;
	encoding: ImportEncoding;
	/** CSV: one of IMPORT_DELIMITERS. */
	delimiter: string;
	/** CSV: `"`, `'` or empty for none. */
	quote: string;
	/** CSV, Excel, JSON arrays of arrays: the first row names the columns. */
	header: boolean;
	/** Excel: the sheet; empty: the first one. */
	sheet: string;
}

/** A file main has opened; later calls name it by `token`, never by path. */
export interface ImportFile {
	token: string;
	name: string;
	size: number;
	settings: ParseSettings;
	/** Excel: the workbook's sheets. */
	sheets: string[];
}

/** What a column's values look like (over the first rows), for suggestions and new tables. */
export interface ColumnProfile {
	/** Non-empty values seen. */
	values: number;
	empty: number;
	integer: number;
	/** Integers outside the 32 bit range. */
	bigInteger: number;
	decimalDot: number;
	decimalComma: number;
	/** Digits before and after the decimal separator, at most. */
	digits: number;
	scale: number;
	boolean: number;
	/** Values read as dates (no time) per order of day, month and year. */
	date: Record<DateOrder, number>;
	/** Values with a time of day, per order. */
	datetime: Record<DateOrder, number>;
	json: number;
	maxLength: number;
}

export interface FileSample {
	columns: string[];
	/** First rows, for the preview. */
	rows: CellValue[][];
	/** Rows the profiles are based on. */
	profiled: number;
	/** The whole file fit into the sample: `profiled` is its row count. */
	complete: boolean;
	profiles: ColumnProfile[];
}

export type ValueKind = 'text' | 'integer' | 'decimal' | 'boolean' | 'date' | 'datetime' | 'json';
export const VALUE_KINDS: ValueKind[] = ['text', 'integer', 'decimal', 'boolean', 'date', 'datetime', 'json'];
/** Order of day, month and year in a date; separators may be `-`, `.` or `/`. */
export type DateOrder = 'ymd' | 'dmy' | 'mdy';
export const DATE_ORDERS: DateOrder[] = ['ymd', 'dmy', 'mdy'];
/** An empty cell becomes NULL, the column's default (left out), or an empty string. */
export type EmptyAs = 'null' | 'default' | 'empty';

/** One mapped column: file column `source` goes into table column `target`, read as `kind`. */
export interface ColumnRule {
	source: number;
	target: string;
	kind: ValueKind;
	decimal: '.' | ',';
	dateOrder: DateOrder;
	empty: EmptyAs;
}

export type ImportMode = 'insert' | 'upsert';

export interface ImportPlan {
	schema: string;
	table: string;
	settings: ParseSettings;
	rules: ColumnRule[];
	mode: ImportMode;
	/** Empty the table first (in the same transaction where there is one). */
	truncate: boolean;
	/** `single`: all or nothing; `batches`: every batch is committed on its own. */
	transaction: 'single' | 'batches';
	batchSize: number;
	/** Rows that can not be read (or, in batches, written): stop, or skip them and go on. */
	onError: 'stop' | 'skip';
	/** Spaces around values are removed. */
	trim: boolean;
}

/** Why a cell can not be imported (i18n keys under dataImport.reason). */
export type InvalidReason = 'integer' | 'number' | 'boolean' | 'date' | 'datetime' | 'json' | 'required' | 'tooLong' | 'range';

export interface InvalidExample {
	/** 1-based data row (the header not counted). */
	row: number;
	column?: string;
	value?: string;
	reason?: InvalidReason;
	/** The database's message, for rows it refused. */
	message?: string;
}

export interface CheckResult {
	rows: number;
	invalidRows: number;
	/** Per rule (same order): invalid cells and a few of them. */
	columns: { invalid: number; examples: InvalidExample[] }[];
}

export interface ImportProgress {
	jobId: string;
	phase: 'truncate' | 'rows' | 'commit';
	rowsRead: number;
	written: number;
	skipped: number;
	/** Bytes of the file read so far, of `totalBytes`. */
	bytes: number;
	totalBytes: number;
}

export interface ImportSummary {
	rowsRead: number;
	written: number;
	/** Rows left out because a value could not be read. */
	skipped: number;
	/** Rows the database refused (skipped in batches mode). */
	failed: number;
	durationMs: number;
	cancelled: boolean;
	/** What stopped the import (the database's message); unset when it ran to the end. */
	error?: string;
	/** Data row the error is about, where known. */
	errorRow?: number;
	/** The unreadable value that stopped it (error policy `stop`). */
	invalid?: InvalidExample;
	/** Rows written and committed for good (nothing in a rolled-back transaction). */
	committed: number;
	truncated: boolean;
	examples: InvalidExample[];
}

/** What can be imported where; undefined: no import for this platform. */
export interface ImportSupport {
	/** Multi-row INSERT with bind parameters in transactions; otherwise the driver's bulk API. */
	sql: boolean;
	upsert: boolean;
	transactions: boolean;
	/** Most bind parameters per statement. */
	maxParams: number;
	/** Most rows per INSERT … VALUES. */
	maxRows: number;
}

export function importSupport(engine: PlatformId): ImportSupport | undefined {
	switch (dialectOf(engine)) {
		case 'postgres':
			// Redshift has no ON CONFLICT.
			return { sql: true, upsert: engine !== 'redshift', transactions: true, maxParams: 65_535, maxRows: 5000 };
		case 'mysql':
			return { sql: true, upsert: true, transactions: true, maxParams: 65_535, maxRows: 5000 };
		// SQL Server: 2100 parameters and 1000 rows per table value constructor.
		case 'sqlserver':
			return { sql: true, upsert: true, transactions: true, maxParams: 2000, maxRows: 1000 };
		case 'sqlite':
			return { sql: true, upsert: true, transactions: true, maxParams: 32_000, maxRows: 5000 };
		case 'duckdb':
			return { sql: true, upsert: true, transactions: true, maxParams: 30_000, maxRows: 2000 };
		// Inserts with FORMAT JSONEachRow over HTTP; no transactions, no upsert.
		case 'clickhouse':
			return { sql: false, upsert: false, transactions: false, maxParams: Infinity, maxRows: 100_000 };
		// insertMany; no transactions (a standalone server has none), no upsert.
		case 'mongodb':
			return { sql: false, upsert: false, transactions: false, maxParams: Infinity, maxRows: 10_000 };
		default:
			return undefined;
	}
}

export const DEFAULT_BATCH_SIZE = 1000;
export const MAX_BATCH_SIZE = 100_000;

// ---- reading cells ----

const INTEGER = /^[+-]?\d+$/;
const DECIMAL_DOT = /^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const DECIMAL_COMMA = /^[+-]?(?:\d{1,3}(?:\.\d{3})+|\d+)?(?:,\d+)?$/;
const TRUE_WORDS = new Set(['true', 't', 'yes', 'y', 'ja', 'j', '1', 'wahr', 'on']);
const FALSE_WORDS = new Set(['false', 'f', 'no', 'n', 'nein', '0', 'falsch', 'off']);
/** Date, optional time (`T` or space), optional fraction and offset. */
const DATE_PARTS = /^(\d{1,4})[-./](\d{1,2})[-./](\d{1,4})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i;

const pad = (n: number | string, width: number = 2): string => String(n).padStart(width, '0');

/** `1.234,56` → `1234.56`; null when it is no number in that notation. */
export function readNumber(text: string, decimal: '.' | ','): string | null {
	const s = text.replace(/[\s\u00A0\u202F']/g, '');
	if (!s || s === '+' || s === '-') return null;
	if (decimal === '.') {
		if (!DECIMAL_DOT.test(s) || !/\d/.test(s)) return null;
		return normalizeNumber(s.replace(/,/g, ''));
	}
	if (!DECIMAL_COMMA.test(s) || !/\d/.test(s)) return null;
	return normalizeNumber(s.replace(/\./g, '').replace(',', '.'));
}
function normalizeNumber(s: string): string {
	let out = s.startsWith('+') ? s.slice(1) : s;
	if (out.startsWith('.')) out = `0${out}`;
	if (out.startsWith('-.')) out = `-0${out.slice(1)}`;
	// 007 → 7: a valid number everywhere (JSON included).
	return out.replace(/^(-?)0+(?=\d)/, '$1');
}

export function readBoolean(text: string): boolean | null {
	const s = text.trim().toLowerCase();
	if (TRUE_WORDS.has(s)) return true;
	if (FALSE_WORDS.has(s)) return false;
	return null;
}

/** `{ date: 'YYYY-MM-DD', time?: 'HH:MM:SS[.fff]', offset?: '+02:00' }` in the given order; null when it is no date. */
export function readDate(text: string, order: DateOrder): { date: string; time?: string; offset?: string } | null {
	const m = DATE_PARTS.exec(text.trim());
	if (!m) return null;
	const [a, b, c] = [m[1], m[2], m[3]];
	let year: string, month: string, day: string;
	if (order === 'ymd') [year, month, day] = [a, b, c];
	else if (order === 'dmy') [day, month, year] = [a, b, c];
	else [month, day, year] = [a, b, c];
	// Two-digit years are not guessed; the year must have four digits.
	if (year.length !== 4 || day.length > 2 || month.length > 2) return null;
	const y = Number(year);
	const mo = Number(month);
	const d = Number(day);
	if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null;
	const date = `${year}-${pad(mo)}-${pad(d)}`;
	if (m[4] === undefined) return { date };
	const h = Number(m[4]);
	const mi = Number(m[5]);
	const s = Number(m[6] ?? 0);
	if (h > 24 || mi > 59 || s > 60 || (h === 24 && (mi || s))) return null;
	const time = `${pad(h)}:${pad(mi)}:${pad(s)}${m[7] ? `.${m[7]}` : ''}`;
	const z = m[8];
	const offset = !z ? undefined : z.toUpperCase() === 'Z' ? '+00:00' : z.length === 3 ? `${z}:00` : z.includes(':') ? z : `${z.slice(0, 3)}:${z.slice(3)}`;
	return { date, time, ...(offset ? { offset } : {}) };
}

/** `Nullable(LowCardinality(String))` → `string`: the type without ClickHouse's wrappers, lowercased. */
function baseType(type: string): string {
	let t = type.trim().toLowerCase();
	for (let m = /^(?:nullable|lowcardinality)\((.*)\)$/.exec(t); m; m = /^(?:nullable|lowcardinality)\((.*)\)$/.exec(t)) t = m[1].trim();
	return t;
}

/** What a table column's type expects, as a kind of value. */
export function kindOfType(type: string): ValueKind {
	const t = baseType(type);
	if (/^(bool|boolean)$|^bit$|^tinyint\(1\)/.test(t)) return 'boolean';
	if (/^jsonb?\b|^variant$|^object\(/.test(t)) return 'json';
	if (/^(timestamp|timestamptz|datetime|datetime2|datetime64|smalldatetime|datetimeoffset)\b/.test(t)) return 'datetime';
	if (/^date(32)?$/.test(t)) return 'date';
	if (/^(u?int(8|16|32|64|128|256)?|integer|bigint|smallint|tinyint|mediumint|int[248]|serial|bigserial|smallserial|hugeint|uhugeint|ubigint|uinteger|usmallint|utinyint)\b/.test(t)) return 'integer';
	// Oracle: NUMBER(10) holds integers, NUMBER(10,2) and NUMBER decimals.
	if (/^number\(\s*\d+\s*\)$/.test(t)) return 'integer';
	if (/^(numeric|decimal|dec|real|double|float\d*|money|smallmoney|number|binary_double|binary_float)\b/.test(t)) return 'decimal';
	return 'text';
}

/** Most characters a `varchar(n)`-like type takes; undefined: no limit known. */
function maxLength(type: string): number | undefined {
	const m = /^(?:n?var)?n?char(?:acter)?(?: varying)?2?\s*\((\d+)(?:\s+(?:char|byte))?\)/.exec(baseType(type));
	return m ? Number(m[1]) : undefined;
}

const RANGES: [RegExp, bigint, bigint][] = [
	[/^(smallint|int2|smallserial|int16)$/, -32768n, 32767n],
	[/^(integer|int|int4|serial|mediumint|int32)$/, -2147483648n, 2147483647n],
	[/^(bigint|int8|bigserial|int64)$/, -9223372036854775808n, 9223372036854775807n],
];
function inRange(value: string, type: string): boolean {
	const t = baseType(type);
	const range = RANGES.find(([re]) => re.test(t));
	if (!range) return true;
	const n = BigInt(value);
	return n >= range[1] && n <= range[2];
}

/** How a boolean is written for a column: 1/0 for numeric booleans (MySQL, SQL Server, SQLite), true/false elsewhere. */
export function booleanText(engine: PlatformId, type: string, value: boolean): string {
	const d = dialectOf(engine);
	const numeric = d === 'mysql' || d === 'sqlserver' || d === 'sqlite' || /int|bit|number/i.test(type);
	return numeric ? (value ? '1' : '0') : value ? 'true' : 'false';
}

/** A cell after its rule: the text to write, left out (`omit`, the column's default), or why not. */
export type Converted = { value: CellValue } | { omit: true } | { invalid: InvalidReason };

/** The target column's facts a conversion needs (from the table, or nothing for a document database). */
export type TargetColumn = Pick<ColumnInfo, 'type' | 'nullable' | 'hasDefault'> | undefined;

export function convertCell(raw: CellValue | undefined, rule: ColumnRule, target: TargetColumn, engine: PlatformId, trim: boolean): Converted {
	const text = raw === null || raw === undefined ? null : trim ? raw.trim() : raw;
	if (text === null || text === '') {
		if (rule.empty === 'default') return { omit: true };
		if (rule.empty === 'empty' && rule.kind === 'text') return { value: '' };
		// NULL into a NOT NULL column: its default where it has one, otherwise the row can not be written.
		if (target && !target.nullable) return target.hasDefault ? { omit: true } : { invalid: 'required' };
		return { value: null };
	}
	const type = target?.type ?? '';
	switch (rule.kind) {
		case 'text': {
			const limit = maxLength(type);
			if (limit !== undefined && [...text].length > limit) return { invalid: 'tooLong' };
			return { value: text };
		}
		case 'integer': {
			const n = readNumber(text, rule.decimal);
			if (n === null) return { invalid: 'integer' };
			// 12.00 is an integer; 12.5 is not.
			const whole = /^-?\d+(\.0+)?$/.test(n) ? n.replace(/\.0+$/, '') : /^-?\d+(\.\d+)?e\+?\d+$/i.test(n) && Number.isSafeInteger(Number(n)) ? String(Number(n)) : null;
			if (whole === null || !INTEGER.test(whole)) return { invalid: 'integer' };
			if (type && !inRange(whole, type)) return { invalid: 'range' };
			return { value: whole === '-0' ? '0' : whole };
		}
		case 'decimal': {
			const n = readNumber(text, rule.decimal);
			return n === null ? { invalid: 'number' } : { value: n };
		}
		case 'boolean': {
			const b = readBoolean(text);
			return b === null ? { invalid: 'boolean' } : { value: booleanText(engine, type, b) };
		}
		case 'date': {
			const d = readDate(text, rule.dateOrder);
			// A date with midnight (Excel writes dates that way) is still just a date.
			if (!d || (d.time && !/^00:00:00(\.0+)?$/.test(d.time))) return { invalid: 'date' };
			return { value: d.date };
		}
		case 'datetime': {
			const d = readDate(text, rule.dateOrder);
			if (!d) return { invalid: 'datetime' };
			return { value: `${d.date} ${d.time ?? '00:00:00'}${d.offset ?? ''}` };
		}
		case 'json': {
			try {
				JSON.parse(text);
				return { value: text };
			} catch {
				return { invalid: 'json' };
			}
		}
	}
}

// ---- profiles and suggestions ----

export function emptyProfile(): ColumnProfile {
	return { values: 0, empty: 0, integer: 0, bigInteger: 0, decimalDot: 0, decimalComma: 0, digits: 0, scale: 0, boolean: 0, date: { ymd: 0, dmy: 0, mdy: 0 }, datetime: { ymd: 0, dmy: 0, mdy: 0 }, json: 0, maxLength: 0 };
}

/** Counts what `raw` could be read as. */
export function profileCell(p: ColumnProfile, raw: CellValue | undefined): void {
	const text = raw?.trim() ?? '';
	if (!text) {
		p.empty++;
		return;
	}
	p.values++;
	p.maxLength = Math.max(p.maxLength, [...text].length);
	if (INTEGER.test(text.replace(/^\+/, ''))) {
		p.integer++;
		const digits = text.replace(/^[+-]/, '').replace(/^0+(?=\d)/, '');
		if (digits.length > 10 || Math.abs(Number(text)) > 2147483647) p.bigInteger++;
	}
	for (const sep of ['.', ','] as const) {
		const n = readNumber(text, sep);
		if (n === null || /e/i.test(n)) continue;
		if (sep === '.') p.decimalDot++;
		else p.decimalComma++;
	}
	const number = readNumber(text, '.') ?? readNumber(text, ',');
	if (number && !/e/i.test(number)) {
		const [whole, frac = ''] = number.replace(/^-/, '').split('.');
		p.digits = Math.max(p.digits, whole.replace(/^0+(?=\d)/, '').length);
		p.scale = Math.max(p.scale, frac.length);
	}
	if (readBoolean(text) !== null) p.boolean++;
	for (const order of DATE_ORDERS) {
		const d = readDate(text, order);
		if (!d) continue;
		if (d.time && !/^00:00:00(\.0+)?$/.test(d.time)) p.datetime[order]++;
		else p.date[order]++;
	}
	if ((text.startsWith('{') && text.endsWith('}')) || (text.startsWith('[') && text.endsWith(']'))) {
		try {
			JSON.parse(text);
			p.json++;
		} catch {
			// Not JSON.
		}
	}
}

/** The date order most values fit (dates and date times together). */
export function bestDateOrder(p: ColumnProfile): DateOrder {
	return DATE_ORDERS.reduce((best, o) => (p.date[o] + p.datetime[o] > p.date[best] + p.datetime[best] ? o : best), 'ymd' as DateOrder);
}

/** The decimal separator most values fit; a tie (only integers, or `1,5` vs `1.5` absent) keeps the dot. */
export const bestDecimal = (p: ColumnProfile): '.' | ',' => (p.decimalComma > p.decimalDot ? ',' : '.');

/** A kind every non-empty value of the column fits, the narrowest first; text when nothing fits all. */
export function suggestKind(p: ColumnProfile): ValueKind {
	const n = p.values;
	if (n === 0) return 'text';
	// 0 and 1 are integers first: a boolean column has words in it (true, ja, …).
	if (p.integer === n) return 'integer';
	if (p.boolean === n) return 'boolean';
	if (p.decimalDot === n || p.decimalComma === n) return 'decimal';
	const order = bestDateOrder(p);
	if (p.date[order] === n) return 'date';
	if (p.date[order] + p.datetime[order] === n) return 'datetime';
	if (p.json === n) return 'json';
	return 'text';
}

/** A first rule for file column `source` into `target` (a table column, or a new field). */
export function suggestRule(source: number, target: string, profile: ColumnProfile | undefined, column: ColumnInfo | undefined): ColumnRule {
	const p = profile ?? emptyProfile();
	const fileKind = suggestKind(p);
	const typeKind = column ? kindOfType(column.type) : fileKind;
	// Booleans in an integer column (MySQL tinyint, SQLite INTEGER, Oracle NUMBER(1)) are written as 1 / 0.
	const kind = typeKind === 'integer' && fileKind === 'boolean' ? 'boolean' : typeKind;
	// Empty cells: NULL where the column takes it, the default where it has one, empty text otherwise.
	const empty: EmptyAs = column && !column.nullable && column.hasDefault ? 'default' : column && !column.nullable && kind === 'text' ? 'empty' : 'null';
	return { source, target, kind, decimal: bestDecimal(p), dateOrder: bestDateOrder(p), empty };
}

/** Name comparison for auto-matching: case, spaces, `-` and `_` do not count. */
export const matchKey = (name: string): string =>
	name
		.toLowerCase()
		.normalize('NFKD')
		.replace(/[̀-ͯ]/g, '')
		.replace(/[\s_\-.]+/g, '');

/** File column → table column by name; unmatched columns are skipped (-1). Generated columns are never targets. */
export function autoMatch(fileColumns: string[], table: ColumnInfo[]): (string | null)[] {
	const used = new Set<string>();
	const writable = table.filter(c => !c.generated);
	return fileColumns.map(name => {
		const hit = writable.find(c => c.name === name && !used.has(c.name)) ?? writable.find(c => matchKey(c.name) === matchKey(name) && !used.has(c.name));
		if (!hit) return null;
		used.add(hit.name);
		return hit.name;
	});
}

// ---- new tables ----

/** A column name a database takes without trouble: letters, digits and `_`, not starting with a digit. */
export function columnNameFor(name: string, engine: PlatformId, index: number): string {
	let n = name
		.normalize('NFKD')
		.replace(/[̀-ͯ]/g, '')
		.replace(/ß/g, 'ss')
		.trim()
		.replace(/[^A-Za-z0-9_]+/g, '_')
		.replace(/^_+|_+$/g, '')
		.slice(0, 63);
	if (!n) n = `column_${index + 1}`;
	if (/^\d/.test(n)) n = `c_${n}`;
	return dialectOf(engine) === 'oracle' ? n.toUpperCase() : n.toLowerCase();
}

/** A type for values like the profiled ones, in the database's own words. */
export function typeFor(engine: PlatformId, kind: ValueKind, p: ColumnProfile): string {
	const d = dialectOf(engine);
	const big = p.bigInteger > 0;
	const scale = Math.min(Math.max(p.scale, 2), 18);
	const precision = Math.min(38, Math.max(p.digits + scale + 2, 10));
	const textLength = p.maxLength <= 50 ? 100 : p.maxLength <= 200 ? 255 : 0;
	const table: Record<string, Record<ValueKind, string>> = {
		postgres: { integer: big ? 'bigint' : 'integer', decimal: `numeric(${precision},${scale})`, boolean: 'boolean', date: 'date', datetime: 'timestamp', json: 'jsonb', text: 'text' },
		mysql: { integer: big ? 'bigint' : 'int', decimal: `decimal(${precision},${scale})`, boolean: 'tinyint(1)', date: 'date', datetime: 'datetime(3)', json: 'json', text: textLength ? `varchar(${textLength})` : 'text' },
		sqlserver: { integer: big ? 'bigint' : 'int', decimal: `decimal(${precision},${scale})`, boolean: 'bit', date: 'date', datetime: 'datetime2', json: 'nvarchar(max)', text: textLength ? `nvarchar(${textLength})` : 'nvarchar(max)' },
		oracle: {
			integer: big ? 'NUMBER(19)' : 'NUMBER(10)',
			decimal: `NUMBER(${precision},${scale})`,
			boolean: 'NUMBER(1)',
			date: 'DATE',
			datetime: 'TIMESTAMP',
			json: 'CLOB',
			text: p.maxLength <= 255 ? 'VARCHAR2(255 CHAR)' : p.maxLength <= 4000 ? 'VARCHAR2(4000 CHAR)' : 'CLOB',
		},
		duckdb: { integer: big ? 'BIGINT' : 'INTEGER', decimal: `DECIMAL(${precision},${scale})`, boolean: 'BOOLEAN', date: 'DATE', datetime: 'TIMESTAMP', json: 'JSON', text: 'VARCHAR' },
		sqlite: { integer: 'INTEGER', decimal: 'NUMERIC', boolean: 'INTEGER', date: 'TEXT', datetime: 'TEXT', json: 'TEXT', text: 'TEXT' },
	};
	return (table[d] ?? table.postgres)[kind];
}

/** Columns for a new table from the file's columns (all nullable, no key: the user chooses in the editor). */
export function designColumnsFor(engine: PlatformId, names: string[], profiles: ColumnProfile[]): DesignColumn[] {
	const used = new Set<string>();
	return names.map((name, i) => {
		const base = columnNameFor(name, engine, i);
		let n = base;
		for (let k = 2; used.has(n.toLowerCase()); k++) n = `${base}_${k}`;
		used.add(n.toLowerCase());
		const p = profiles[i] ?? emptyProfile();
		return { name: n, type: typeFor(engine, suggestKind(p), p), nullable: true, default: '' };
	});
}
