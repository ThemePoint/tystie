import type { CellValue, ColumnInfo, Connection, QueryResult, SchemaInfo, TableChanges, TableDetails, TableShape } from '../../shared/ipc';
import { parseSearchStatement } from '../../shared/searchRequests';
import type { SearchAdminRequest, SearchAdminResponse } from '../../shared/searchAdmin';
import { isReadStatement } from '../../shared/sqlStatements';
import type { TableFilter } from '../../shared/sqlNames';
import type { Activity } from './activity';
import { HttpApi, type HttpReply } from './httpApi';
import { parseMiniSql, parseOrderBy, parseWhere, type OrderItem, type Where } from './restSql';
import { MAX_QUERY_ROWS, param, toCell, type DriverSession, type Endpoint, type NativeTables } from './types';

/**
 * What the drivers of the `rest` platforms (Meilisearch, Typesense, Solr, CouchDB) share: the session
 * around a backend (explorer, data view, console with requests and the small SQL of restSql, edits,
 * admin requests), the HTTP client and turning JSON into rows. Each backend only speaks its own API.
 */

export type Json = Record<string, unknown>;
export const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
export const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? n : 0;
};
export const enc = encodeURIComponent;

/** Columns kept at most from documents (console results without a schema). */
export const MAX_COLUMNS = 300;
/** Changes saved at most at once in the data view. */
export const MAX_EDITS = 1000;

export interface RestField {
	name: string;
	/** `string`, `number`, `boolean`, `object`, `array`, or the platform's own type (`int32`, `pdate`, …). */
	type: string;
	/** Set by the server, never written (Typesense's id is written, CouchDB's _attachments are not). */
	generated?: boolean;
}

export interface RestShape {
	fields: RestField[];
	/** The fields that name a document (shown first, the data view's key). */
	key: string[];
	view: boolean;
	/** Why it can't be edited even so (a reduce view). */
	readOnly?: boolean;
}

export interface RestTable {
	schema: string;
	name: string;
	kind: 'table' | 'view';
	rows: number;
	bytes: number;
	note?: string;
}

export interface SelectSpec {
	table: string;
	columns: string[] | null;
	where: Where;
	orderBy: OrderItem[];
	limit: number;
	offset: number;
}

export interface Grid {
	columns: string[];
	rows: unknown[][];
	truncated?: boolean;
	affected?: number;
	notices?: string[];
}

export interface RestEdits {
	preview: string[];
	apply(): Promise<void>;
}

export interface RestBackend {
	serverVersion: string;
	/** Schemas in explorer order (empty ones too) and the tables in them. */
	tables(): Promise<{ schemas: string[]; tables: RestTable[] }>;
	shape(table: string): Promise<RestShape>;
	/** One page; `limit` rows at most, `truncated` when there are more. */
	select(spec: SelectSpec): Promise<Grid>;
	count(table: string, where: Where): Promise<number>;
	/** Deletes what the filter matches; resolves with how many. */
	deleteWhere(table: string, where: Where): Promise<number>;
	drop(table: string): Promise<void>;
	request(method: string, path: string, body: string | undefined, maxRows: number): Promise<Grid>;
	edits(table: string, shape: TableShape, changes: TableChanges): Promise<RestEdits>;
	/** The table's definition as the console requests that create it again. */
	details(table: string): Promise<string>;
	admin(request: SearchAdminRequest): Promise<SearchAdminResponse>;
	activity?: Activity;
	ping(): Promise<void>;
	cancel(): void;
	close(): void;
}

// ---------------------------------------------------------------- HTTP

/** The HTTP client of a `rest` connection: host, port, an optional path prefix, TLS, auth headers. */
export function restApi(connection: Connection, endpoint: Endpoint, defaultPort: number, headers: () => Record<string, string>, defaultPrefix: string = ''): HttpApi {
	const prefix = param(connection, 'pathPrefix')?.trim() || defaultPrefix;
	return new HttpApi(connection, endpoint, { defaultPort, prefix, clouds: /\.typesense\.net$|\.meilisearch\.io$|\.cloudant\.com$/i, headers });
}

/** Basic auth from the connection's user and the vault's password; none without a user. */
export function basicAuth(connection: Connection, endpoint: Endpoint): Record<string, string> {
	const user = endpoint.user ?? connection.user ?? '';
	if (connection.auth !== 'password' || !user) return {};
	return { authorization: `Basic ${Buffer.from(`${user}:${endpoint.password ?? ''}`).toString('base64')}` };
}

/** The server's error as a sentence (Meilisearch, Typesense, Solr and CouchDB each say it their way). */
export function replyError(reply: HttpReply, label: string): string {
	const o = obj(reply.json);
	const e = o.error;
	const text =
		(typeof e === 'object' && e ? str(obj(e).msg) || str(obj(e).message) : '') ||
		(typeof e === 'string' && o.reason ? `${e}: ${str(o.reason)}` : typeof e === 'string' ? e : '') ||
		str(o.message) ||
		reply.text.trim().slice(0, 300) ||
		`HTTP ${reply.status}`;
	if (reply.status === 401) return `Login failed: check the ${label} credentials (${text})`;
	if (reply.status === 403) return `Permission denied: ${text}`;
	return text.split('\n')[0];
}

/** A request that must succeed: its JSON, or the server's error. */
export async function must<T = Json>(reply: Promise<HttpReply>, label: string): Promise<T> {
	const r = await reply;
	if (r.status >= 200 && r.status < 300) return (r.json ?? (r.text ? safeJson(r.text) : undefined)) as T;
	throw new Error(replyError(r, label));
}

export function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------- JSON as rows

/** Documents as rows: `lead` columns first, then their fields in first-seen order. */
export function docsGrid(docs: unknown[], lead: string[] = [], known: string[] = []): Grid {
	const columns = [...lead];
	for (const k of known) if (!columns.includes(k)) columns.push(k);
	const objects = docs.map(obj);
	for (const d of objects) for (const k of Object.keys(d)) if (!columns.includes(k) && columns.length < MAX_COLUMNS) columns.push(k);
	return { columns, rows: objects.map(d => columns.map(c => d[c])) };
}

/** A list of objects (or values) as rows. */
export function listGrid(items: unknown[]): Grid {
	const columns: string[] = [];
	const maps = items.map(item => {
		const m = new Map<string, unknown>();
		if (item && typeof item === 'object' && !Array.isArray(item)) for (const [k, v] of Object.entries(item as Json)) m.set(k, v);
		else m.set('value', item);
		for (const k of m.keys()) if (!columns.includes(k) && columns.length < MAX_COLUMNS) columns.push(k);
		return m;
	});
	return { columns, rows: maps.map(m => columns.map(c => m.get(c))) };
}

/** Any JSON answer as rows: lists as rows, an object of objects one row per key, else one row. */
export function jsonGrid(json: unknown): Grid {
	if (Array.isArray(json)) return listGrid(json);
	const o = obj(json);
	const values = Object.values(o);
	if (values.length > 0 && values.every(v => v && typeof v === 'object' && !Array.isArray(v))) {
		const grid = listGrid(values);
		return { columns: ['name', ...grid.columns], rows: Object.keys(o).map((k, i) => [k, ...grid.rows[i]]) };
	}
	if (json === undefined || json === null || typeof json !== 'object') return { columns: ['value'], rows: [[json ?? null]] };
	return listGrid([o]);
}

/** Facet counts as rows (field, value, count). */
export function facetGrid(facets: { field: string; value: unknown; count: number }[], notice?: string): Grid {
	return { columns: ['facet', 'value', 'count'], rows: facets.map(f => [f.field, f.value, f.count]), ...(notice ? { notices: [notice] } : {}) };
}

/** Field types seen in sample documents: one type each, `mixed` where they differ. */
export function inferFields(docs: unknown[], skip: string[] = []): RestField[] {
	const types = new Map<string, string>();
	for (const d of docs.map(obj))
		for (const [k, v] of Object.entries(d)) {
			if (skip.includes(k)) continue;
			const t = v === null || v === undefined ? '' : Array.isArray(v) ? 'array' : typeof v === 'object' ? 'object' : typeof v === 'number' || typeof v === 'bigint' ? 'number' : typeof v === 'boolean' ? 'boolean' : 'string';
			const before = types.get(k);
			if (before === undefined || before === '') types.set(k, t);
			else if (t && before !== t) types.set(k, 'mixed');
		}
	return [...types].map(([name, type]) => ({ name, type: type || 'string' }));
}

const NUMBER = /^(number|int|int32|int64|integer|long|float|double|pint|plong|pfloat|pdouble|tint|tlong|tfloat|tdouble)$/i;
const BOOLEAN = /^(boolean|bool)$/i;

/** A grid cell's text as the JSON value to store, after the field's type. */
export function typedValue(text: CellValue, type: string, column: string): unknown {
	if (text === null) return null;
	const t = text.trim();
	if (NUMBER.test(type)) {
		if (!/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(t)) throw new Error(`${column}: "${text}" is not a number`);
		return Number(t);
	}
	if (BOOLEAN.test(type)) {
		if (!/^(true|false)$/i.test(t)) throw new Error(`${column}: "${text}" is not true or false`);
		return t.toLowerCase() === 'true';
	}
	const multi = /\[\]$/.test(type) || /^(array|object|mixed|auto|geopoint|object\[\])$/i.test(type) || type === 'unknown';
	if (multi || /^[[{]/.test(t)) {
		if (/^[[{]/.test(t) || (multi && /^(-?\d+(\.\d+)?|true|false|null)$/.test(t)))
			try {
				return JSON.parse(t);
			} catch {
				if (multi) throw new Error(`${column}: not valid JSON`);
			}
	}
	return text;
}

/** Name patterns of the connection's database field (`shop_*, logs`): what the explorer lists. */
export function namePattern(connection: Connection): (name: string) => boolean {
	const parts = (connection.database ?? '')
		.split(',')
		.map(p => p.trim())
		.filter(Boolean);
	if (!parts.length || parts.includes('*')) return () => true;
	const tests = parts.map(
		p =>
			new RegExp(
				`^${p
					.replace(/[.+^${}()|[\]\\]/g, '\\$&')
					.replace(/\*/g, '.*')
					.replace(/\?/g, '.')}$`,
			),
	);
	return name => tests.some(t => t.test(name));
}

/** A finished request as console rows. */
const asResult = (grid: Grid, started: number, maxRows: number): QueryResult => ({
	columns: grid.columns,
	rows: grid.rows.slice(0, maxRows).map(r => r.map(toCell)),
	truncated: !!grid.truncated || grid.rows.length > maxRows,
	durationMs: Date.now() - started,
	...(grid.affected !== undefined ? { affected: grid.affected } : {}),
	...(grid.notices?.length ? { notices: grid.notices } : {}),
});

// ---------------------------------------------------------------- the session

export function restSession(connection: Connection, backend: RestBackend): DriverSession {
	const readOnly = !!connection.readOnly;
	const shapes = new Map<string, { shape: RestShape; at: number }>();
	async function shapeOf(table: string): Promise<RestShape> {
		const hit = shapes.get(table);
		if (hit && Date.now() - hit.at < 30_000) return hit.shape;
		const shape = await backend.shape(table);
		shapes.set(table, { shape, at: Date.now() });
		return shape;
	}

	async function listSchemas(): Promise<SchemaInfo[]> {
		const { schemas, tables } = await backend.tables();
		const map = new Map<string, SchemaInfo>(schemas.map(name => [name, { name, tables: [] }]));
		for (const t of tables) {
			if (!map.has(t.schema)) map.set(t.schema, { name: t.schema, tables: [] });
			map.get(t.schema)?.tables.push({ name: t.name, kind: t.kind, rowEstimate: t.rows, sizeBytes: t.bytes, ...(t.note ? { note: t.note } : {}) });
		}
		for (const s of map.values()) s.tables.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'table' ? -1 : 1));
		return [...map.values()];
	}

	/** Key columns first, then what was asked for. */
	const keyFirst = (grid: Grid, key: string[]): Grid => {
		const order = [...key.filter(k => grid.columns.includes(k)), ...grid.columns.filter(c => !key.includes(c))];
		return { ...grid, columns: order, rows: grid.rows.map(r => order.map(c => r[grid.columns.indexOf(c)])) };
	};

	async function rows(_schema: string, table: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
		const started = Date.now();
		const shape = await shapeOf(table);
		const grid = await backend.select({ table, columns: null, where: parseWhere(filter.where), orderBy: parseOrderBy(filter.orderBy), limit, offset });
		// The data view shows the known fields, even where a page has none of them.
		const known = [...shape.key, ...shape.fields.map(f => f.name)];
		const columns = [...known.filter((c, i) => known.indexOf(c) === i), ...grid.columns.filter(c => !known.includes(c))];
		return asResult({ ...grid, columns, rows: grid.rows.map(r => columns.map(c => r[grid.columns.indexOf(c)])) }, started, limit);
	}

	async function runSql(text: string, maxRows: number, started: number): Promise<QueryResult> {
		const statement = parseMiniSql(text);
		if (statement.kind === 'drop') {
			await backend.drop(statement.table);
			shapes.delete(statement.table);
			return asResult({ columns: ['dropped'], rows: [[statement.table]], affected: 0 }, started, maxRows);
		}
		if (statement.kind === 'delete') {
			const n = await backend.deleteWhere(statement.table, statement.where);
			return asResult({ columns: ['deleted'], rows: [[n]], affected: n }, started, maxRows);
		}
		if (statement.count) return asResult({ columns: ['count'], rows: [[await backend.count(statement.table, statement.where)]] }, started, maxRows);
		const shape = await shapeOf(statement.table);
		const limit = Math.min(statement.limit ?? maxRows, maxRows);
		const grid = await backend.select({ table: statement.table, columns: statement.columns, where: statement.where, orderBy: statement.orderBy, limit, offset: statement.offset });
		return asResult({ ...keyFirst(grid, statement.columns ?? shape.key), truncated: grid.truncated && (statement.limit === null || statement.limit > limit) }, started, limit);
	}

	async function query(text: string, maxRows: number = MAX_QUERY_ROWS): Promise<QueryResult> {
		const started = Date.now();
		if (readOnly && !isReadStatement(text, connection.engine)) throw new Error('This connection is read-only. Only requests and statements that read are allowed.');
		const request = parseSearchStatement(text);
		if (request.kind === 'sql') {
			if (!request.sql) throw new Error('Nothing to run');
			return runSql(request.sql, maxRows, started);
		}
		const grid = await backend.request(request.method, request.path, request.body, maxRows);
		if (request.method !== 'GET' && request.method !== 'HEAD') shapes.clear();
		return asResult(grid, started, maxRows);
	}

	async function tableInfo(_schema: string, table: string): Promise<Omit<TableShape, 'readOnly'>> {
		const shape = await shapeOf(table);
		const columns: ColumnInfo[] = [
			...shape.key.map(k => ({ name: k, type: shape.fields.find(f => f.name === k)?.type ?? 'string', nullable: false, hasDefault: true, generated: false })),
			...shape.fields.filter(f => !shape.key.includes(f.name)).map(f => ({ name: f.name, type: f.type, nullable: true, hasDefault: false, generated: !!f.generated })),
		];
		return { kind: shape.view || shape.readOnly ? 'view' : 'table', columns, primaryKey: shape.key };
	}

	const native: NativeTables = {
		rows,
		count: async (_schema, table, filter) => backend.count(table, parseWhere(filter.where)),
		preview: async (_schema, table, shape, changes) => (await backend.edits(table, shape, changes)).preview,
		...(readOnly
			? {}
			: {
					async apply(_schema: string, table: string, shape: TableShape, changes: TableChanges): Promise<void> {
						if (shape.kind === 'view') throw new Error('This is read-only here. Edit the table itself.');
						const count = (changes.updates?.length ?? 0) + (changes.inserts?.length ?? 0) + (changes.deletes?.length ?? 0);
						if (count > MAX_EDITS) throw new Error(`At most ${MAX_EDITS} changes can be saved at once. Save in parts.`);
						await (await backend.edits(table, shape, changes)).apply();
					},
				}),
	};

	return {
		serverVersion: backend.serverVersion,
		native,
		ping: () => backend.ping(),
		listSchemas,
		listObjects: async () => [],
		query,
		async cancel() {
			backend.cancel();
		},
		tableInfo,
		async diagram(schema: string) {
			const list =
				(await listSchemas())
					.find(s => s.name === schema)
					?.tables.filter(t => t.kind === 'table')
					.slice(0, 60) ?? [];
			const tables = await Promise.all(
				list.map(async t => {
					const shape = await shapeOf(t.name).catch(() => ({ fields: [], key: [] as string[] }));
					return {
						name: t.name,
						kind: 'table' as const,
						columns: [...shape.key.map(k => ({ name: k, type: 'key', nullable: false, pk: true })), ...shape.fields.filter(f => !shape.key.includes(f.name)).map(f => ({ name: f.name, type: f.type, nullable: true, pk: false }))],
					};
				}),
			);
			return { tables, relations: [] };
		},
		async tableDetails(_schema: string, table: string): Promise<TableDetails> {
			return { foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: await backend.details(table) };
		},
		async columnCatalog() {
			const out: Record<string, Record<string, [string, string, 0 | 1][]>> = {};
			for (const s of await listSchemas()) {
				out[s.name] = {};
				for (const t of s.tables.slice(0, 100)) out[s.name][t.name] = (await shapeOf(t.name).catch(() => undefined))?.fields.map(f => [f.name, f.type, 1]) ?? [];
			}
			return out;
		},
		async searchAdmin(request: SearchAdminRequest): Promise<SearchAdminResponse> {
			const result = await backend.admin(request);
			if (request.op === 'saveResource' || request.op === 'deleteResource') shapes.delete(request.table);
			return result;
		},
		...(backend.activity ? { activity: backend.activity } : {}),
		async close() {
			backend.close();
		},
	};
}

/** Polls until `done` says so, at most `ms` long (asynchronous writes: Meilisearch tasks, Solr commits). */
export async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, ms: number = 60_000): Promise<T> {
	const until = Date.now() + ms;
	let delay = 50;
	for (;;) {
		const value = await read();
		if (done(value) || Date.now() > until) return value;
		await new Promise(r => setTimeout(r, delay));
		delay = Math.min(delay * 2, 1000);
	}
}

/** Pretty JSON for the details and settings views. */
export const pretty = (value: unknown): string => JSON.stringify(value, null, 2);
