import type { CellKind, ColumnMeta } from './cellKinds';

/** How a value is edited: a list of values, a date / time picker, a number field, or free text. */
export type Editor =
	| { kind: 'select'; options: string[] }
	| { kind: 'number'; spec: NumberSpec }
	| { kind: 'date' | 'time' | 'datetime' | 'text' }
	/** `strict`: the column is a JSON type, so only valid JSON can be saved. */
	| { kind: 'json'; strict: boolean }
	/** One-dimensional PostgreSQL array; each element gets the editor of the element type. */
	| { kind: 'array'; item: Editor };

export interface NumberSpec {
	integer: boolean;
	min?: bigint;
	max?: bigint;
	/** Digits after the decimal point allowed (numeric(p,s)). */
	scale?: number;
	/** Digits before the decimal point allowed. */
	digits?: number;
	unsigned?: boolean;
}

const INT_RANGES: [RegExp, bigint, bigint][] = [
	[/^(tinyint)/, -128n, 127n],
	[/^(smallint|int2|smallserial)/, -32768n, 32767n],
	[/^(mediumint)/, -8388608n, 8388607n],
	[/^(bigint|int8|bigserial)/, -9223372036854775808n, 9223372036854775807n],
	[/^(integer|int|int4|serial)\b/, -2147483648n, 2147483647n],
];

/** What a numeric column type accepts; null when the type is not a number. */
export function numberSpec(rawType: string): NumberSpec | null {
	const type = rawType.toLowerCase().trim();
	const unsigned = /unsigned/.test(type);
	for (const [pattern, min, max] of INT_RANGES)
		if (pattern.test(type)) {
			if (/^tinyint\(1\)/.test(type)) return null;
			return unsigned ? { integer: true, min: 0n, max: max * 2n + 1n, unsigned } : { integer: true, min, max };
		}
	const decimal = /^(numeric|decimal|number)(?:\((\d+)(?:,\s*(\d+))?\))?/.exec(type);
	if (decimal) {
		const precision = decimal[2] ? Number(decimal[2]) : undefined;
		const scale = decimal[3] !== undefined ? Number(decimal[3]) : decimal[2] ? 0 : undefined;
		return { integer: scale === 0, scale, digits: precision !== undefined && scale !== undefined ? precision - scale : undefined, ...(unsigned ? { min: 0n, unsigned } : {}) };
	}
	if (/^(real|float|double|money|smallmoney)/.test(type)) return { integer: false, ...(unsigned ? { min: 0n, unsigned } : {}) };
	return null;
}

/** Why a number does not fit its column (an i18n key with params), or null when it does. */
export function numberProblem(spec: NumberSpec, value: string): { key: string; params?: Record<string, string> } | null {
	const v = value.trim();
	if (v === '') return null;
	const pattern = spec.integer ? /^-?\d+$/ : /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
	if (!pattern.test(v)) return { key: spec.integer ? 'data.number.integer' : 'data.number.invalid' };
	if (spec.integer) {
		const n = BigInt(v);
		if ((spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max)) return { key: 'data.number.range', params: { min: String(spec.min), max: String(spec.max) } };
		return null;
	}
	if (spec.min !== undefined && v.startsWith('-')) return { key: 'data.number.unsigned' };
	const [whole, fraction = ''] = v.replace(/^-/, '').split('.');
	if (spec.scale !== undefined && fraction.length > spec.scale) return { key: 'data.number.scale', params: { n: String(spec.scale) } };
	if (spec.digits !== undefined && whole.replace(/^0+(?=\d)/, '').length > spec.digits) return { key: 'data.number.digits', params: { n: String(spec.digits) } };
	return null;
}

/** One step up or down; whole numbers in bigint so large ids stay exact. */
export function stepNumber(spec: NumberSpec, value: string, step: 1 | -1): string {
	const v = value.trim() || '0';
	if (/^-?\d+$/.test(v)) {
		let n = BigInt(v) + BigInt(step);
		if (spec.min !== undefined && n < spec.min) n = spec.min;
		if (spec.max !== undefined && n > spec.max) n = spec.max;
		return String(n);
	}
	const n = Number(v);
	if (!Number.isFinite(n)) return value;
	const decimals = v.split('.')[1]?.length ?? 0;
	return (n + step).toFixed(decimals);
}

/** The editor for a column and its current value (grid and record panel share it). */
export function editorFor(meta: ColumnMeta | undefined, kind: CellKind, value: string): Editor {
	const rawType = (meta?.type ?? '').toLowerCase().trim();
	// integer[], text[], user_role[] … (not integer[][]: more dimensions stay text).
	if (/\[\]$/.test(rawType) && !/\[\]\[\]$/.test(rawType)) {
		const itemType = rawType.slice(0, -2);
		return { kind: 'array', item: editorFor({ ...meta, type: itemType }, /^bool/.test(itemType) ? 'bool' : 'text', '') };
	}
	if (/json/.test(rawType)) return { kind: 'json', strict: true };
	// Vectors are edited as their text ([0.1,0.2,…]), not as a number or JSON.
	if (kind === 'vector') return { kind: 'text' };
	if (meta?.options?.length) return { kind: 'select', options: meta.options };
	// Booleans in the spelling the column already uses (MySQL: 1/0).
	if (kind === 'bool') return { kind: 'select', options: boolOptions(meta, value) };
	const type = (meta?.type ?? '').toLowerCase();
	if (type === 'date') return { kind: 'date' };
	if (/^time\b/.test(type)) return { kind: 'time' };
	if (/^(timestamp|datetime|smalldatetime|datetimeoffset)/.test(type)) return { kind: 'datetime' };
	const spec = numberSpec(type);
	if (spec) return { kind: 'number', spec };
	// Text that holds JSON (SQL Server nvarchar, SQLite text): the JSON editor, without forcing JSON.
	if (kind === 'json') return { kind: 'json', strict: false };
	return { kind: 'text' };
}

export const boolOptions = (meta: ColumnMeta | undefined, value: string): string[] => (/^[01]$/.test(value) || /tinyint|bit/i.test(meta?.type ?? '') ? ['1', '0'] : ['true', 'false']);

/** The opposite boolean, in the same spelling (`t` → `false`, `1` → `0`). */
export function toggled(meta: ColumnMeta | undefined, value: string | null | undefined): string {
	const [yes, no] = boolOptions(meta, value ?? '');
	return /^(t|true|1|yes)$/i.test(value ?? '') ? no : yes;
}

/** Date / time parts of a value; `rest` keeps fractions and time zone untouched. */
export interface DateParts {
	date: string;
	time: string;
	rest: string;
}
export function splitDate(mode: 'date' | 'time' | 'datetime', value: string): DateParts | null {
	const v = value.trim();
	if (mode === 'time') {
		const m = /^(\d{2}:\d{2}(?::\d{2})?)(.*)$/.exec(v);
		return v === '' ? { date: '', time: '', rest: '' } : m ? { date: '', time: m[1].length === 5 ? `${m[1]}:00` : m[1], rest: m[2] } : null;
	}
	const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?(.*)$/.exec(v);
	if (v === '') return { date: '', time: '', rest: '' };
	if (!m) return null;
	return { date: m[1], time: m[2] ? (m[2].length === 5 ? `${m[2]}:00` : m[2]) : '', rest: m[3] };
}
export function joinDate(mode: 'date' | 'time' | 'datetime', p: DateParts): string {
	if (mode === 'date') return p.date;
	if (mode === 'time') return p.time ? p.time + p.rest : '';
	if (!p.date) return '';
	return `${p.date} ${p.time || '00:00:00'}${p.rest}`;
}
