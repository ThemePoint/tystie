import { dialectOf, type PlatformId } from './platforms';
import { qualifiedName, quoteIdent } from './sqlNames';
import { findParams, isIdentType, ParamError, paramLabel, paramNames, type IdentParamType, type ParamValue, type QueryParams } from './sqlParams';

/**
 * Typed parameters of a snippet: how each `:name` is asked for when it runs. Values (text, number, date,
 * date and time, a fixed choice) are bound as before. Schemas, tables and columns come from the
 * connection's catalog and are put into the SQL as quoted names, since databases do not bind names: main
 * checks each against the catalog right before the statement is sent (see substituteIdentifiers).
 * A `:name` without a spec is asked for as before. Specs of names no longer in the text are left out on save.
 */

export const PARAM_SPEC_KINDS = ['text', 'number', 'date', 'datetime', 'choice', 'schema', 'table', 'column'] as const;
export type ParamSpecKind = (typeof PARAM_SPEC_KINDS)[number];

export interface ParamSpec {
	/** The `:name` without the colon. */
	name: string;
	kind: ParamSpecKind;
	/** Value to start with; for names the name itself (a table without schema parameter: `schema.table` or the table). */
	default?: string;
	/** `choice`: the values offered, in order. */
	choices?: string[];
	/** `table`: a schema parameter it lists the tables of (else every schema's). `column`: the table parameter it belongs to (needed). */
	parent?: string;
}

export const PARAM_SPECS_MAX = 50;
export const PARAM_SPEC_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const PARAM_SPEC_DEFAULT_MAX = 1000;
export const PARAM_SPEC_CHOICES_MAX = 100;
export const PARAM_SPEC_CHOICE_MAX = 200;

export const isIdentKind = (kind: ParamSpecKind): kind is IdentParamType => isIdentType(kind);

/** The type a spec's value is sent as. */
export function valueTypeOf(kind: ParamSpecKind): ParamValue['type'] {
	if (kind === 'date' || kind === 'datetime') return 'datetime';
	if (kind === 'choice') return 'text';
	return kind;
}

/** Specs by name for the names of `sql` (others are ignored). */
export function specsFor(specs: ParamSpec[] | undefined, names: string[]): Record<string, ParamSpec> {
	const wanted = new Set(names);
	return Object.fromEntries((specs ?? []).filter(s => wanted.has(s.name)).map(s => [s.name, s]));
}

/** Specs of the names still in `sql`, the rest dropped; a parent no longer there is dropped too. */
export function pruneSpecs(specs: ParamSpec[] | undefined, sql: string, engine: PlatformId): ParamSpec[] {
	const names = new Set(paramNames(sql, engine));
	const kept = (specs ?? []).filter(s => names.has(s.name));
	const kinds = new Map(kept.map(s => [s.name, s.kind]));
	return kept.map(s => {
		const wantParent = s.kind === 'table' ? 'schema' : s.kind === 'column' ? 'table' : null;
		if (!s.parent || (wantParent && kinds.get(s.parent) === wantParent)) return s;
		const copy = { ...s };
		delete copy.parent;
		return copy;
	});
}

/** The value a spec starts with in the form (its default, else empty; a choice: its first entry). */
export function initialValue(spec: ParamSpec): ParamValue {
	const type = valueTypeOf(spec.kind);
	const value = spec.default ?? (spec.kind === 'choice' ? (spec.choices?.[0] ?? '') : '');
	return { type, value };
}

/** Whether a remembered value still fits the spec (its type, a choice still offered). */
export function fitsSpec(spec: ParamSpec, value: ParamValue | undefined): value is ParamValue {
	if (!value || value.type !== valueTypeOf(spec.kind)) return false;
	if (spec.kind === 'choice') return !!spec.choices?.includes(value.value);
	return true;
}

/**
 * The values with their names placed: a table gets the schema of its schema parameter (or stays
 * `schema.table`), a column the schema and table of its table parameter. Values of other names stay.
 */
export function placeIdentifiers(params: QueryParams, specs: Record<string, ParamSpec>): QueryParams {
	const out: QueryParams = {};
	for (const [name, value] of Object.entries(params)) {
		const spec = specs[name];
		if (!spec || !isIdentKind(spec.kind)) {
			out[name] = value;
			continue;
		}
		if (spec.kind === 'schema') out[name] = { type: 'schema', value: value.value };
		else if (spec.kind === 'table') {
			const parent = spec.parent ? params[spec.parent] : undefined;
			out[name] = parent ? { type: 'table', value: value.value, schema: parent.value } : { type: 'table', value: value.value, schema: value.schema ?? '', qualified: true };
		} else {
			const tableSpec = spec.parent ? specs[spec.parent] : undefined;
			const table = spec.parent ? params[spec.parent] : undefined;
			const schema = table && tableSpec?.parent ? params[tableSpec.parent]?.value : table?.schema;
			out[name] = { type: 'column', value: value.value, schema: schema ?? '', table: table?.value ?? '' };
		}
	}
	return out;
}

/** What main reads from the catalog to check names: schemas with their tables, columns of some tables. */
export interface IdentCatalog {
	/** Table and view names per schema. */
	tables: Record<string, string[]>;
	/** Column names per `schema` + '\u0000' + `table`; only the tables asked for (see columnsNeeded). */
	columns: Record<string, string[]>;
}

export const columnKey = (schema: string, table: string): string => `${schema}\u0000${table}`;

/** The name parameters of `sql` that are given; empty: nothing to check or put in. */
export function identifierParams(sql: string, engine: PlatformId, params: QueryParams | undefined): string[] {
	if (!params) return [];
	return [...new Set(findParams(sql, engine).map(r => r.name))].filter(n => params[n] && isIdentType(params[n].type));
}

/** Tables whose columns are needed to check the column parameters. */
export const columnsNeeded = (names: string[], params: QueryParams): { schema: string; table: string }[] => names.filter(n => params[n].type === 'column').map(n => ({ schema: params[n].schema ?? '', table: params[n].table ?? '' }));

// Names are text from the catalog; control characters never are (and could confuse what reads the SQL later).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** One name as it goes into the SQL, checked against the catalog; throws ParamError. */
function identifierSql(engine: PlatformId, name: string, value: ParamValue, catalog: IdentCatalog): string {
	const label = paramLabel(name);
	const text = value.value;
	if (!text) throw new ParamError(`No value for ${label}`);
	for (const part of [text, value.schema ?? '', value.table ?? '']) if (CONTROL.test(part)) throw new ParamError(`${label} is not a valid name`);
	const has = (list: string[] | undefined, x: string): boolean => !!list && list.includes(x);
	if (value.type === 'schema') {
		if (!Object.prototype.hasOwnProperty.call(catalog.tables, text)) throw new ParamError(`${label}: there is no schema ${text}`);
		return quoteIdent(engine, text);
	}
	const schema = value.schema ?? '';
	if (value.type === 'table') {
		if (!has(catalog.tables[schema], text)) throw new ParamError(`${label}: there is no table ${text}${schema ? ` in ${schema}` : ''}`);
		return value.qualified ? qualifiedName(engine, schema, text) : quoteIdent(engine, text);
	}
	if (!has(catalog.columns[columnKey(schema, value.table ?? '')], text)) throw new ParamError(`${label}: there is no column ${text} in ${value.table || 'the table'}`);
	return quoteIdent(engine, text);
}

/**
 * The statement with its schema, table and column parameters replaced by their quoted names, and the
 * values left to bind. Names first, then binding: a quoted name is a quoted identifier to findParams,
 * so no `:x` inside a name is read as a parameter. Throws ParamError for a name not in the catalog.
 */
export function substituteIdentifiers(engine: PlatformId, sql: string, params: QueryParams, catalog: IdentCatalog): { sql: string; params: QueryParams } {
	const refs = findParams(sql, engine);
	const idents = new Set(identifierParams(sql, engine, params));
	if (!idents.size) return { sql, params };
	const quoted = new Map([...idents].map(name => [name, identifierSql(engine, name, params[name], catalog)]));
	let text = '';
	let at = 0;
	for (const ref of refs) {
		const replacement = quoted.get(ref.name);
		if (replacement === undefined) continue;
		text += sql.slice(at, ref.from) + replacement;
		at = ref.to;
	}
	text += sql.slice(at);
	const rest: QueryParams = Object.fromEntries(Object.entries(params).filter(([name]) => !idents.has(name)));
	// The value parameters must be exactly the ones that were there: a name never adds or hides one.
	const before = refs.filter(r => !idents.has(r.name)).map(r => r.name);
	const after = findParams(text, engine).map(r => r.name);
	if (before.length !== after.length || before.some((n, i) => n !== after[i])) throw new ParamError('A name changed the parameters of the statement');
	return { sql: text, params: rest };
}

/** Keywords a table name follows: a `:name` right after one of them stands for a table. */
const TABLE_BEFORE = /\b(?:from|join|update|into|table|truncate|describe|desc)\s*$/i;

/**
 * Specs for names that stand where SQL wants a name, guessed from the text, for consoles without
 * snippet specs: `from :t` is a table, `from :s.:t` a schema and its table, `:t.:c` a column of table
 * `:t`. Names `given` a spec, or used as a value anywhere, are left alone (asked for as values).
 */
export function inferIdentSpecs(sql: string, engine: PlatformId, given: ParamSpec[] = []): ParamSpec[] {
	// Cypher binds values only (`LOAD CSV FROM $url` is a value, not a table).
	if (dialectOf(engine) === 'cypher') return [];
	const refs = findParams(sql, engine);
	const known = new Set(given.map(s => s.name));
	const kinds = new Map<string, { kind: IdentParamType; parent?: string }>();
	const asValue = new Set<string>();
	refs.forEach((ref, i) => {
		const before = sql.slice(0, ref.from);
		const prev = refs[i - 1];
		const next = refs[i + 1];
		const qualifies = !!next && sql.slice(ref.to, next.from) === '.';
		const qualified = !!prev && sql.slice(prev.to, ref.from) === '.';
		const prevKind = prev ? kinds.get(prev.name)?.kind : undefined;
		if (qualified && prev && prevKind === 'schema') kinds.set(ref.name, { kind: 'table', parent: prev.name });
		else if (qualified && prev && prevKind === 'table') kinds.set(ref.name, { kind: 'column', parent: prev.name });
		else if (TABLE_BEFORE.test(before)) kinds.set(ref.name, { kind: qualifies ? 'schema' : 'table' });
		else if (qualifies && next && sql.slice(next.to, next.to + 1) !== '.' && !TABLE_BEFORE.test(before)) kinds.set(ref.name, { kind: 'table' });
		else if (!kinds.has(ref.name)) asValue.add(ref.name);
	});
	return [...kinds.entries()].filter(([name]) => !known.has(name) && !asValue.has(name)).map(([name, k]) => ({ name, kind: k.kind, ...(k.parent ? { parent: k.parent } : {}) }));
}
