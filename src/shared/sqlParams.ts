import type { PlatformId } from './platforms';
import { dialectOf, type SqlDialect } from './platforms';
import { lineEnd, quoteEnd } from './sqlStatements';
import { findCypherParams } from './cypher';

/**
 * Query parameters: `:name` in a statement, entered in a small form when it runs and bound by the
 * driver, never spliced into the SQL. Every SQL platform that binds accepts `:name`; it is rewritten to
 * the driver's own placeholder (`$1`, `?`, `?1`, `@p1`, `:b1`, `{p1:String}`). Native styles kept where
 * they are natural: `$1` on PostgreSQL and its relatives and DuckDB, `{name:Type}` on ClickHouse.
 * Not parameters: `::type` casts, `:=`, names right after an identifier, `)`, `]` or a quote
 * (`col:field` paths in Snowflake, array slices), and anything inside strings, comments, quoted names
 * and dollar-quoted bodies. `?` is not offered (it is an operator in PostgreSQL's jsonb).
 */

export const PARAM_TYPES = ['text', 'number', 'datetime', 'boolean', 'null', 'list'] as const;
export type ParamType = (typeof PARAM_TYPES)[number];

/**
 * Names from the connection's catalog (typed snippet parameters, see shared/paramSpecs). Databases do
 * not bind names, so these are checked against the catalog in main and put into the SQL quoted, never bound.
 */
export const IDENT_PARAM_TYPES = ['schema', 'table', 'column'] as const;
export type IdentParamType = (typeof IDENT_PARAM_TYPES)[number];
export const isIdentType = (type: string): type is IdentParamType => (IDENT_PARAM_TYPES as readonly string[]).includes(type);

/** A value as entered: its type and the text typed (lists: comma separated). */
export interface ParamValue {
	type: ParamType | IdentParamType;
	value: string;
	/** Tables and columns: the schema they are in. */
	schema?: string;
	/** Columns: the table they are in. */
	table?: string;
	/** Tables: written as `schema.table` (no schema parameter in front of it). */
	qualified?: boolean;
}

/** Values by parameter name (`customer_id`, or `$1` for the native style). */
export type QueryParams = Record<string, ParamValue>;

/** What a driver binds: JSON-like values, lists as arrays. */
export type BindValue = string | number | boolean | null | (string | number)[];

export interface ParamRef {
	/** `customer_id`; `$1` for native positional parameters. */
	name: string;
	from: number;
	to: number;
	/** ClickHouse `{name:Type}`: the type written in the statement. */
	nativeType?: string;
}

/** How a driver wants its placeholders. */
type Style = 'dollar' | 'qmark' | 'qnum' | 'atp' | 'colon' | 'clickhouse' | 'cypher' | 'cosmos';

const STYLES: Partial<Record<SqlDialect, Style>> = {
	postgres: 'dollar',
	duckdb: 'dollar',
	couchbase: 'dollar',
	mysql: 'qmark',
	snowflake: 'qmark',
	bigquery: 'qmark',
	cassandra: 'qmark',
	dynamodb: 'qmark',
	sqlite: 'qnum',
	sqlserver: 'atp',
	oracle: 'colon',
	// The Statement Execution API binds named markers only (`:b1`), no `?`.
	databricks: 'colon',
	// Trino and Presto: a prepared statement (EXECUTE … USING), Athena: execution parameters.
	trino: 'qmark',
	clickhouse: 'clickhouse',
	// Cypher's own `$name`: bound by name, the statement stays as written.
	cypher: 'cypher',
	// Cosmos DB SQL's own `@name`: bound by name, the statement stays as written.
	cosmos: 'cosmos',
};

/** Whether the platform's driver binds parameters at all (a route may still refuse, e.g. Cloud SQL's Data API). */
export const canBindParams = (engine: PlatformId): boolean => !!STYLES[dialectOf(engine)];

const NAME_START = /[A-Za-z_]/;
const NAME_CHAR = /[A-Za-z0-9_]/;
/** A `:` right after one of these is no parameter (`a::int`, `col:field`, `f(x):y`, `"a":1`, `arr[1]:2`). */
const NOT_BEFORE = /[A-Za-z0-9_$:)\]"`'.}]/;

/** The parameters of one statement, in the order they appear (a name can appear more than once). */
export function findParams(sql: string, engine: PlatformId): ParamRef[] {
	const dialect = dialectOf(engine);
	const style = STYLES[dialect];
	if (!style) return [];
	if (style === 'cypher') return findCypherParams(sql);
	if (style === 'cosmos') return findCosmosParams(sql);
	const refs: ParamRef[] = [];
	const backslashStrings = dialect === 'mysql' || dialect === 'clickhouse' || dialect === 'bigquery' || dialect === 'databricks';
	const dollarQuotes = dialect === 'postgres' || dialect === 'snowflake' || dialect === 'duckdb';
	let i = 0;
	while (i < sql.length) {
		const ch = sql[i];
		const next = sql[i + 1];
		const prev = i > 0 ? sql[i - 1] : '';
		if (ch === '-' && next === '-') i = lineEnd(sql, i);
		else if (ch === '#' && dialect === 'mysql') i = lineEnd(sql, i);
		else if (ch === '/' && next === '*') {
			const end = sql.indexOf('*/', i + 2);
			i = end < 0 ? sql.length : end + 2;
		} else if (ch === "'") {
			// PostgreSQL's E'…' strings escape with a backslash.
			const escaped = backslashStrings || (dialect === 'postgres' && /[eE]/.test(prev) && !NAME_CHAR.test(sql[i - 2] ?? ''));
			i = quoteEnd(sql, i, "'", escaped);
		} else if (ch === '"' || ch === '`') i = quoteEnd(sql, i, ch, backslashStrings && ch === '"');
		else if (ch === '[' && dialect === 'sqlserver') i = quoteEnd(sql, i, ']', false);
		else if (ch === '$' && dollarQuotes && !NAME_CHAR.test(prev)) {
			const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0];
			const positional = style === 'dollar' ? /^\$(\d{1,4})(?![A-Za-z0-9_$])/.exec(sql.slice(i)) : null;
			if (tag) {
				const end = sql.indexOf(tag, i + tag.length);
				i = end < 0 ? sql.length : end + tag.length;
			} else if (positional) {
				refs.push({ name: `$${Number(positional[1])}`, from: i, to: i + positional[0].length });
				i += positional[0].length;
			} else i++;
		} else if (ch === '{' && dialect === 'clickhouse') {
			const native = /^\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^{}]+?)\s*\}/.exec(sql.slice(i));
			if (native) {
				refs.push({ name: native[1], from: i, to: i + native[0].length, nativeType: native[2] });
				i += native[0].length;
			} else i++;
		} else if (ch === ':' && next && NAME_START.test(next) && (!NOT_BEFORE.test(prev) || (prev === '.' && refs.at(-1)?.to === i - 1))) {
			// `.` right after a parameter starts the next one: `:schema.:table`.
			let end = i + 2;
			while (end < sql.length && NAME_CHAR.test(sql[end])) end++;
			// Oracle triggers: `:new.col` and `:old.col` are the row, not parameters.
			if (dialect === 'oracle' && sql[end] === '.') i = end;
			else {
				refs.push({ name: sql.slice(i + 1, end), from: i, to: end });
				i = end;
			}
		} else i++;
	}
	return refs;
}

/** Cosmos DB's `@name` outside strings and comments (`@` right after a name character is no parameter). */
function findCosmosParams(sql: string): ParamRef[] {
	const refs: ParamRef[] = [];
	let i = 0;
	while (i < sql.length) {
		const ch = sql[i];
		if (ch === '-' && sql[i + 1] === '-') i = lineEnd(sql, i);
		else if (ch === "'" || ch === '"') i = quoteEnd(sql, i, ch, true);
		else if (ch === '@' && NAME_START.test(sql[i + 1] ?? '') && !NAME_CHAR.test(sql[i - 1] ?? '')) {
			let end = i + 2;
			while (end < sql.length && NAME_CHAR.test(sql[end])) end++;
			refs.push({ name: sql.slice(i, end), from: i, to: end });
			i = end;
		} else i++;
	}
	return refs;
}

/** The distinct parameter names of a statement, in order of first appearance. */
export const paramNames = (sql: string, engine: PlatformId): string[] => [...new Set(findParams(sql, engine).map(r => r.name))];

export class ParamError extends Error {}

/** `:name` as written; native `$1` stays as it is. */
export const paramLabel = (name: string): string => (name.startsWith('$') || name.startsWith('@') ? name : `:${name}`);

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
const INTEGER = /^[-+]?\d+$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
/** List items that are plain numbers (no leading zeros, so `01234` stays text). */
const LIST_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/;

/** Date only (`2024-05-01`) or with a time. */
export const isDateOnly = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value);

/** Items of a list value: a JSON array, else comma separated. */
export function listItems(text: string): string[] {
	const trimmed = text.trim();
	if (trimmed.startsWith('[')) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (Array.isArray(parsed)) return parsed.map(v => (v === null ? '' : String(v)));
		} catch {
			// Not JSON: read as comma separated.
		}
	}
	return trimmed ? trimmed.split(',').map(s => s.trim()) : [];
}

/** The value a driver binds, checked; throws ParamError with a message for the user. */
export function bindValue(name: string, param: ParamValue): BindValue {
	const text = param.value ?? '';
	if (isIdentType(param.type)) throw new ParamError(`${paramLabel(name)} is a name and is put into the statement, not bound`);
	switch (param.type) {
		case 'null':
			return null;
		case 'text':
			return text;
		case 'number': {
			const trimmed = text.trim();
			if (!NUMBER.test(trimmed)) throw new ParamError(`${paramLabel(name)} is not a number`);
			const n = Number(trimmed);
			// Integers beyond 2^53 stay text, so no digit is lost; the server converts them.
			return INTEGER.test(trimmed) && !Number.isSafeInteger(n) ? trimmed.replace(/^\+/, '') : n;
		}
		case 'boolean': {
			const word = text.trim().toLowerCase();
			if (['true', '1', 'yes', 'ja', 'on'].includes(word)) return true;
			if (['false', '0', 'no', 'nein', 'off'].includes(word)) return false;
			throw new ParamError(`${paramLabel(name)} is not true or false`);
		}
		case 'datetime': {
			const trimmed = text.trim();
			if (!DATETIME.test(trimmed)) throw new ParamError(`${paramLabel(name)} is not a date (YYYY-MM-DD or YYYY-MM-DD HH:MM)`);
			// The `T` of <input type="datetime-local"> as a space, which every server reads.
			return trimmed.replace('T', ' ').replace(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2})$/, '$1:00');
		}
		case 'list': {
			const items = listItems(text);
			return items.every(v => LIST_NUMBER.test(v)) && items.length ? items.map(Number) : items;
		}
	}
	throw new ParamError(`${paramLabel(name)} has an unknown type`);
}

/** A statement rewritten for its driver, with the values in placeholder order. */
export interface BoundStatement {
	sql: string;
	values: BindValue[];
	/** The types as entered, parallel to `values`. */
	types: ParamType[];
	/** ClickHouse: the parameter's name in the request (`p1`, or the native name). */
	keys: string[];
	/** ClickHouse: the type in the statement for native `{name:Type}`, parallel to `values`. */
	nativeTypes: (string | undefined)[];
}

/** ClickHouse type of a value as entered. */
function clickhouseType(type: ParamType, value: BindValue): string {
	switch (type) {
		case 'number':
			return typeof value === 'number' && !Number.isInteger(value) ? 'Float64' : 'Int64';
		case 'boolean':
			return 'Bool';
		case 'datetime':
			return isDateOnly(String(value)) ? 'Date' : 'DateTime64(3)';
		case 'null':
			return 'Nullable(String)';
		case 'list': {
			const items = value as (string | number)[];
			return items.length && items.every(v => typeof v === 'number') ? (items.every(v => Number.isInteger(v)) ? 'Array(Int64)' : 'Array(Float64)') : 'Array(String)';
		}
		default:
			return 'String';
	}
}

/**
 * The statement with its parameters replaced by the driver's placeholders and the values in order.
 * Throws ParamError when a parameter has no value or a value does not fit its type.
 */
export function bindParams(engine: PlatformId, sql: string, params: QueryParams): BoundStatement {
	const style = STYLES[dialectOf(engine)];
	if (!style) throw new ParamError('This platform cannot bind parameters');
	const refs = findParams(sql, engine);
	const out: BoundStatement = { sql: '', values: [], types: [], keys: [], nativeTypes: [] };
	const missing = [...new Set(refs.map(r => r.name))].filter(name => !params[name]);
	if (missing.length) throw new ParamError(`No value for ${missing.map(paramLabel).join(', ')}`);
	if (style === 'cypher' || style === 'cosmos') {
		// Each name once, keyed without its `$` (`@`).
		for (const name of new Set(refs.map(r => r.name))) {
			out.values.push(bindValue(name, params[name]));
			out.types.push(params[name].type as ParamType);
			out.keys.push(name.slice(1));
			out.nativeTypes.push(undefined);
		}
		return { ...out, sql };
	}
	// Native `$n` keep their number; named parameters are numbered after the highest of them.
	const nativeMax = Math.max(0, ...refs.filter(r => r.name.startsWith('$')).map(r => Number(r.name.slice(1))));
	const slots = new Map<string, number>();
	const slotOf = (ref: ParamRef): number => {
		let slot = slots.get(ref.name);
		if (slot === undefined) {
			slot = ref.name.startsWith('$') ? Number(ref.name.slice(1)) - 1 : Math.max(nativeMax, ...[...slots.values()].map(s => s + 1));
			slots.set(ref.name, slot);
			const param = params[ref.name];
			const value = bindValue(ref.name, param);
			out.values[slot] = value;
			out.types[slot] = param.type as ParamType;
			out.keys[slot] = ref.nativeType ? ref.name : `p${slot + 1}`;
			out.nativeTypes[slot] = ref.nativeType;
		}
		return slot;
	};
	let at = 0;
	let text = '';
	for (const ref of refs) {
		text += sql.slice(at, ref.from);
		at = ref.to;
		if (style === 'qmark') {
			// One value per occurrence.
			const param = params[ref.name];
			out.values.push(bindValue(ref.name, param));
			out.types.push(param.type as ParamType);
			out.keys.push(`p${out.values.length}`);
			out.nativeTypes.push(undefined);
			text += '?';
			continue;
		}
		const slot = slotOf(ref);
		const n = slot + 1;
		if (style === 'dollar') text += `$${n}`;
		else if (style === 'qnum') text += `?${n}`;
		else if (style === 'atp') text += `@p${n}`;
		else if (style === 'colon') text += `:b${n}`;
		else text += ref.nativeType ? sql.slice(ref.from, ref.to) : `{p${n}:${clickhouseType(params[ref.name].type as ParamType, out.values[slot])}}`;
	}
	out.sql = text + sql.slice(at);
	// Native `$3` without `$1` and `$2`: the gaps would be sent as nothing.
	for (let i = 0; i < out.values.length; i++) if (!(i in out.values)) throw new ParamError(`No value for $${i + 1}`);
	return out;
}

/** The values of `names` from `params`, for one statement (unused values are not sent). */
export const pickParams = (params: QueryParams, names: string[]): QueryParams => Object.fromEntries(names.filter(n => params[n]).map(n => [n, params[n]]));

/** A guess for a new parameter's type from its name (`*_at`, `date`, `is_*`, `id`, …). */
export function guessType(name: string): ParamType {
	const n = name.toLowerCase();
	if (/(^|_)(ids|list)$/.test(n)) return 'list';
	if (/(^|_)(date|day|from|to|since|until|start|end|at|time)$/.test(n) || /^(date|day|since|until)/.test(n)) return 'datetime';
	if (/^(is|has|can)_/.test(n)) return 'boolean';
	if (/(^|_)(id|count|limit|offset|n|num|amount|min|max|year|month)$/.test(n) || /^\$\d+$/.test(n)) return 'number';
	return 'text';
}

/** Longest schema, table or column name taken from the window. */
export const IDENT_MAX = 500;

/** Parameters from the window, checked (IPC input is not trusted); undefined when none were sent. */
export function cleanParams(raw: unknown): QueryParams | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== 'object' || Array.isArray(raw)) throw new ParamError('Invalid parameters');
	const entries = Object.entries(raw as Record<string, unknown>);
	if (entries.length > 200) throw new ParamError('Too many parameters');
	const out: QueryParams = {};
	for (const [name, value] of entries) {
		const v = value as Partial<ParamValue> | null;
		if (!/^(\$\d{1,4}|[$@]?[A-Za-z_][A-Za-z0-9_]{0,127})$/.test(name) || !v || typeof v !== 'object' || typeof v.value !== 'string' || v.value.length > 1_000_000) throw new ParamError(`Invalid value for ${paramLabel(name)}`);
		if (isIdentType(String(v.type))) {
			const ok = (x: unknown, optional: boolean): boolean => (x === undefined ? optional : typeof x === 'string' && x.length <= IDENT_MAX);
			if (v.value.length > IDENT_MAX || !ok(v.schema, true) || !ok(v.table, true) || (v.qualified !== undefined && typeof v.qualified !== 'boolean')) throw new ParamError(`Invalid name for ${paramLabel(name)}`);
			out[name] = { type: v.type as IdentParamType, value: v.value, ...(v.schema !== undefined ? { schema: v.schema } : {}), ...(v.table !== undefined ? { table: v.table } : {}), ...(v.qualified ? { qualified: true } : {}) };
			continue;
		}
		if (!(PARAM_TYPES as readonly string[]).includes(v.type as string)) throw new ParamError(`Invalid value for ${paramLabel(name)}`);
		out[name] = { type: v.type as ParamType, value: v.value };
	}
	return out;
}
