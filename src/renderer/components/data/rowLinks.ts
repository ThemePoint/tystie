import { onBeforeUnmount } from 'vue';
import type { CellValue, ForeignKeyRef, SchemaInfo, TableDetails, TableShape } from '../../../shared/ipc';
import { dialectOf, type PlatformId } from '../../../shared/platforms';
import { REF_COUNT_CAP, type RefCountItem } from '../../../shared/inspect';

/**
 * Row navigation along foreign keys: table structure and keys cached per table, counts of referencing
 * rows (capped, cancellable), and which console result columns come straight from one table.
 */

// ---- structure cache: keys and columns per table, for a few minutes (a structure change refreshes it) ----
const TTL_MS = 5 * 60_000;
interface Cached<T> {
	at: number;
	value: Promise<T | null>;
}
const detailsCache = new Map<string, Cached<TableDetails>>();
const shapeCache = new Map<string, Cached<TableShape>>();
const keyOf = (connectionId: string, schema: string, table: string): string => `${connectionId}|${schema}|${table}`;

function cached<T>(cache: Map<string, Cached<T>>, key: string, load: () => Promise<T>): Promise<T | null> {
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
	const value = load().catch(() => {
		cache.delete(key);
		return null;
	});
	cache.set(key, { at: Date.now(), value });
	return value;
}
export const tableDetailsCached = (connectionId: string, schema: string, table: string): Promise<TableDetails | null> => cached(detailsCache, keyOf(connectionId, schema, table), () => window.api.connections.tableDetails(connectionId, schema, table));
export const tableShapeCached = (connectionId: string, schema: string, table: string): Promise<TableShape | null> => cached(shapeCache, keyOf(connectionId, schema, table), () => window.api.connections.tableInfo(connectionId, schema, table));
/** What a table page just loaded replaces what is cached. */
export function rememberStructure(connectionId: string, schema: string, table: string, shape: TableShape | null, details: TableDetails | null): void {
	const key = keyOf(connectionId, schema, table);
	if (shape) shapeCache.set(key, { at: Date.now(), value: Promise.resolve(shape) });
	else shapeCache.delete(key);
	if (details) detailsCache.set(key, { at: Date.now(), value: Promise.resolve(details) });
	else detailsCache.delete(key);
}

// ---- counting referencing rows ----
export interface RefCount {
	/** null: not counted (failed); `capped`: at least REF_COUNT_CAP + 1 rows. */
	n: number | null;
	capped: boolean;
}
export const refCountLabel = (count: RefCount | undefined): string => (!count || count.n === null ? '' : count.capped ? `${REF_COUNT_CAP}+` : String(count.n));

/** One count request at a time: a newer one (another row) or unmounting cancels the one running. */
export function useRefCounts() {
	let current: { connectionId: string; requestId: string } | null = null;
	function cancel(): void {
		if (!current) return;
		void window.api.connections.inspect(current.connectionId, { op: 'cancel', requestId: current.requestId }).catch(() => undefined);
		current = null;
	}
	async function count(connectionId: string, items: RefCountItem[]): Promise<RefCount[] | null> {
		cancel();
		if (!items.length) return [];
		const mine = { connectionId, requestId: crypto.randomUUID() };
		current = mine;
		try {
			// Plain copies: the items may come from reactive state.
			const response = await window.api.connections.inspect(connectionId, { op: 'refCounts', requestId: mine.requestId, items: items.map(i => ({ schema: i.schema, table: i.table, columns: [...i.columns], values: [...i.values] })) });
			if (current !== mine || response.op !== 'refCounts') return null;
			return response.counts.map(n => ({ n, capped: n !== null && n > REF_COUNT_CAP }));
		} catch {
			return current === mine ? items.map(() => ({ n: null, capped: false })) : null;
		} finally {
			if (current === mine) current = null;
		}
	}
	onBeforeUnmount(cancel);
	return { count, cancel };
}

/** The values of a key's own columns in a row given as column names and cells. */
export function keyValues(key: ForeignKeyRef, columns: string[], cells: (CellValue | undefined)[]): (CellValue | undefined)[] | null {
	const values = key.columns.map(c => {
		const i = columns.indexOf(c);
		return i < 0 ? undefined : cells[i];
	});
	return key.columns.every(c => columns.includes(c)) ? values : null;
}

// ---- console results: columns that come straight from one table ----

/** Comments and string literals blanked (quoted names stay), so keywords inside them don't count. */
const codeOnly = (sql: string): string =>
	sql
		.replace(/--[^\n]*/g, ' ')
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/'(?:[^']|'')*'/g, "''")
		.replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, "''");

/** One table read by a console statement, and for each result column the table column it shows (null: computed). */
export interface TracedSource {
	schema: string;
	table: string;
	columns: (string | null)[];
}

const IDENT = String.raw`(?:"(?:[^"]|"")+"|\`(?:[^\`]|\`\`)+\`|\[(?:[^\]]|\]\])+\]|[A-Za-z_][\w$]*)`;
const unquote = (name: string): { name: string; quoted: boolean } => {
	const q = name[0];
	if (q === '"' || q === '`') return { name: name.slice(1, -1).replace(q === '"' ? /""/g : /``/g, q), quoted: true };
	if (q === '[') return { name: name.slice(1, -1).replace(/\]\]/g, ']'), quoted: true };
	return { name, quoted: false };
};
/** Commas outside parentheses and quotes. */
function splitTop(list: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < list.length; i++) {
		const c = list[i];
		if (c === '(') depth++;
		else if (c === ')') depth--;
		else if (c === ',' && depth === 0) {
			parts.push(list.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(list.slice(start));
	return parts.map(p => p.trim());
}

/**
 * `select a, b as c, t.* from schema.table t where …`: a single table without joins, grouping,
 * set operations or subqueries. Anything less clear is not traced (no links rather than wrong ones).
 */
export function traceSource(sql: string, engine: PlatformId, resultColumns: string[], schemas: SchemaInfo[], defaultSchema?: string): TracedSource | null {
	// Literals and comments blanked, so keywords inside them don't count; names keep their quotes.
	const code = codeOnly(sql).trim().replace(/;\s*$/, '');
	const match = new RegExp(String.raw`^select\s+(?:distinct\s+)?([\s\S]+?)\s+from\s+(${IDENT}(?:\s*\.\s*${IDENT})?)(?:\s+(?:as\s+)?(${IDENT}))?(\s+(?:where|order\s+by|limit|offset|fetch)\b[\s\S]*)?$`, 'i').exec(code);
	if (!match) return null;
	const [, list, name, alias, rest = ''] = match;
	if (/\b(select|join|group\s+by|having|union|intersect|except|window|over|pivot)\b/i.test(list + ' ' + rest)) return null;
	if (alias && /^(where|order|limit|offset|fetch|join|left|right|inner|full|cross|natural|group|union|tablesample)$/i.test(alias)) return null;
	if (/^\s*top\b/i.test(list)) return null;
	const parts = name.split(new RegExp(String.raw`\s*\.\s*(?=${IDENT}$)`)).map(unquote);
	const tableName = parts[parts.length - 1];
	const schemaName = parts.length > 1 ? parts[0] : undefined;
	const where = resolveTable(engine, schemas, tableName, schemaName, defaultSchema);
	if (!where) return null;
	const own = (alias ? unquote(alias).name : tableName.name).toLowerCase();
	// Result column name → table column, from the select list.
	const items = splitTop(list);
	const named = new Map<string, string | null>();
	let star = false;
	for (const item of items) {
		const starred = new RegExp(String.raw`^(?:(${IDENT})\s*\.\s*)?\*$`).exec(item);
		if (starred) {
			if (starred[1] && unquote(starred[1]).name.toLowerCase() !== own && unquote(starred[1]).name.toLowerCase() !== tableName.name.toLowerCase()) return null;
			star = true;
			continue;
		}
		const plain = new RegExp(String.raw`^(?:(${IDENT})\s*\.\s*)?(${IDENT})(?:\s+(?:as\s+)?(${IDENT}))?$`, 'i').exec(item);
		if (plain && !/^(as)$/i.test(unquote(plain[2]).name)) {
			const column = unquote(plain[2]).name;
			const shown = plain[3] ? unquote(plain[3]).name : column;
			// The same result name from two places can't be told apart.
			named.set(shown, named.has(shown) ? null : column);
			continue;
		}
		// An expression: its result name is whatever the alias says, never a table column.
		const aliased = new RegExp(String.raw`\s(?:as\s+)?(${IDENT})$`, 'i').exec(item);
		if (aliased) named.set(unquote(aliased[1]).name, null);
	}
	const columns = resultColumns.map(c => {
		if (named.has(c)) return named.get(c) ?? null;
		// Unquoted names come back folded (PostgreSQL lower case): match ignoring case when unique.
		const loose = [...named.keys()].filter(k => k.toLowerCase() === c.toLowerCase());
		if (loose.length === 1) return named.get(loose[0]) ?? null;
		return star ? c : null;
	});
	return columns.some(Boolean) ? { ...where, columns } : null;
}

/** The schema an unqualified table name means: the console's schema, else the only schema that has it, else the platform default. */
function resolveTable(engine: PlatformId, schemas: SchemaInfo[], table: { name: string; quoted: boolean }, schema: { name: string; quoted: boolean } | undefined, defaultSchema?: string): { schema: string; table: string } | null {
	const find = (list: SchemaInfo[]): { schema: string; table: string } | null => {
		for (const s of list) {
			const exact = s.tables.find(t => t.name === table.name);
			const loose = table.quoted ? undefined : s.tables.filter(t => t.name.toLowerCase() === table.name.toLowerCase());
			const hit = exact ?? (loose?.length === 1 ? loose[0] : undefined);
			if (hit) return { schema: s.name, table: hit.name };
		}
		return null;
	};
	const named = (n: string): SchemaInfo[] => schemas.filter(s => s.name === n || s.name.toLowerCase() === n.toLowerCase());
	if (schema) return find(named(schema.name));
	if (defaultSchema) return find(named(defaultSchema));
	const holding = schemas.filter(s => find([s]));
	if (holding.length === 1) return find(holding);
	const fallback = { postgres: 'public', sqlserver: 'dbo', sqlite: 'main', duckdb: 'main' }[dialectOf(engine) as string];
	return fallback ? find(named(fallback)) : null;
}
