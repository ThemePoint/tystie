import type { CellValue, ColumnInfo, Connection, QueryResult, SchemaInfo, TableChanges, TableDetails, TableIndex, TableShape } from '../../../shared/ipc';
import type { TableFilter } from '../../../shared/sqlNames';
import { VECTOR_OVERVIEW, isVectorRead, type VectorEngine } from '../../../shared/vectorRequests';
import { HttpApi, type HttpOptions, type HttpReply } from '../httpApi';
import { MAX_QUERY_ROWS, toCell, type DriverSession, type Endpoint } from '../types';

/**
 * What the four vector database drivers share: JSON over HTTP (HttpApi), responses as grids, cell text
 * turned back into JSON values for writes, and the DriverSession built from a small per-platform part
 * (VectorImpl). Values are never logged.
 */

export type Json = Record<string, unknown>;
export const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
export const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
export const enc = encodeURIComponent;

/** Columns kept at most from payloads (the console and the data view). */
const MAX_COLUMNS = 200;
/** Edits saved at most in one go. */
export const MAX_CHANGES = 1000;

/** A grid before it becomes a QueryResult: values still JSON. */
export interface Grid {
	columns: string[];
	rows: unknown[][];
	truncated?: boolean;
	notices?: string[];
}

export function asResult(grid: Grid, started: number, maxRows: number = MAX_QUERY_ROWS): QueryResult {
	return {
		columns: grid.columns,
		rows: grid.rows.slice(0, maxRows).map(r => r.map(cell)),
		truncated: !!grid.truncated || grid.rows.length > maxRows,
		durationMs: Date.now() - started,
		...(grid.notices?.length ? { notices: grid.notices } : {}),
	};
}

/** A value as grid text: strings as they are, everything else as JSON (vectors as `[0.1,0.2,…]`). */
export function cell(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value === 'string') return value;
	return toCell(value);
}

/** Rows of objects: `first` columns in this order, then every other key in the order seen, then `last`. */
export function objectsGrid(items: Json[], first: string[] = [], last: string[] = []): Grid {
	const seen = new Set<string>([...first, ...last]);
	const middle: string[] = [];
	for (const item of items)
		for (const key of Object.keys(item))
			if (!seen.has(key) && middle.length < MAX_COLUMNS) {
				seen.add(key);
				middle.push(key);
			}
	const columns = [...first.filter(c => items.some(i => c in i)), ...middle, ...last.filter(c => items.some(i => c in i))];
	return { columns, rows: items.map(i => columns.map(c => i[c])) };
}

/** Any JSON as a grid: a list of objects as rows, a list of values as one column, an object as one row. */
export function jsonGrid(value: unknown): Grid {
	if (Array.isArray(value)) {
		if (value.every(v => v && typeof v === 'object' && !Array.isArray(v))) return objectsGrid(value as Json[]);
		return { columns: ['value'], rows: value.map(v => [v]) };
	}
	if (value && typeof value === 'object') {
		const o = value as Json;
		const keys = Object.keys(o);
		// An object holding one list of objects (`{ collections: [...] }`): its rows.
		const lists = keys.filter(k => Array.isArray(o[k]) && (o[k] as unknown[]).length > 0 && (o[k] as unknown[]).every(v => v && typeof v === 'object' && !Array.isArray(v)));
		if (lists.length === 1 && keys.length <= 3) return objectsGrid(o[lists[0]] as Json[]);
		return { columns: keys.length ? keys : ['response'], rows: [keys.length ? keys.map(k => o[k]) : [null]] };
	}
	return { columns: ['response'], rows: [[value]] };
}

/** Flattens nested objects into dotted keys, `depth` levels down (Aggregate results: `meta.count`). */
export function flattenObject(o: Json, depth: number = 2, prefix: string = ''): Json {
	const out: Json = {};
	for (const [k, v] of Object.entries(o)) {
		const key = prefix ? `${prefix}.${k}` : k;
		if (depth > 0 && v && typeof v === 'object' && !Array.isArray(v)) Object.assign(out, flattenObject(v as Json, depth - 1, key));
		else out[key] = v;
	}
	return out;
}

/** The vector type shown as a column's type: `vector(8, Cosine)`. */
export const vectorType = (dims: number | undefined, distance?: string): string => `vector(${dims ?? '?'}${distance ? `, ${distance}` : ''})`;

/**
 * A grid cell's text as the JSON value to write, by the column's type: numbers, booleans, JSON
 * (objects, lists, vectors), else text. An empty cell is null.
 */
export function cellValue(text: CellValue | undefined, type: string, column: string): unknown {
	if (text === null || text === undefined) return null;
	const t = type.toLowerCase();
	const json = (): unknown => {
		try {
			return JSON.parse(text);
		} catch (err) {
			throw new Error(`${column}: not valid JSON (${(err as Error).message})`);
		}
	};
	if (/^(vector|sparse|float_vector|float16|bfloat16|binary_vector|int8_vector)/.test(t)) {
		const v = json();
		if (!Array.isArray(v) && !(v && typeof v === 'object')) throw new Error(`${column}: a vector is a JSON list of numbers, e.g. [0.1, 0.2, 0.3]`);
		return v;
	}
	if (/^(int|integer|int8|int16|int32|int64|uint|long)/.test(t)) {
		if (!/^-?\d+$/.test(text.trim())) throw new Error(`${column}: not a whole number`);
		return Number(text.trim());
	}
	if (/^(float|double|number|real)/.test(t)) {
		const n = Number(text.trim());
		if (!text.trim() || !Number.isFinite(n)) throw new Error(`${column}: not a number`);
		return n;
	}
	if (/^bool/.test(t)) {
		if (/^(true|t|1)$/i.test(text.trim())) return true;
		if (/^(false|f|0)$/i.test(text.trim())) return false;
		throw new Error(`${column}: true or false`);
	}
	if (/^(json|object|array|keyword\[\]|.*\[\]$)/.test(t) || t === 'payload' || t === 'metadata') return json();
	if (t === 'any' || t === 'mixed' || t === 'unknown') {
		// Payload fields without a schema: JSON when the text is JSON, else text.
		const s = text.trim();
		if (/^(-?\d+(\.\d+)?([eE][-+]?\d+)?|true|false|null)$/.test(s) || /^[[{"]/.test(s)) {
			try {
				return JSON.parse(s);
			} catch {
				return text;
			}
		}
		return text;
	}
	return text;
}

/** Field types of payload values seen in a sample (Qdrant and Chroma have no schema): `keyword`, `integer`, `float`, `bool`, `json`. */
export function sampledType(values: unknown[]): string {
	let type = '';
	for (const v of values) {
		if (v === null || v === undefined) continue;
		const t = typeof v === 'string' ? 'keyword' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'float') : typeof v === 'boolean' ? 'bool' : Array.isArray(v) ? 'array' : 'json';
		if (!type) type = t;
		else if (type !== t) type = type === 'integer' && t === 'float' ? 'float' : type === 'float' && t === 'integer' ? 'float' : 'any';
	}
	return type || 'any';
}

/** The errors the vector APIs send back, as a sentence. */
export function apiError(reply: HttpReply, product: string): string {
	const j = (reply.json ?? tryJson(reply.text)) as unknown;
	const o = obj(j);
	const nested = obj(o.status).error ?? obj(o.error).message ?? (typeof o.error === 'string' ? (typeof o.message === 'string' ? `${o.error}: ${o.message}` : o.error) : undefined);
	const errors = arr(o.error)
		.map(e => str(obj(e).message))
		.filter(Boolean);
	const message =
		str(nested) ||
		errors.join(' ') ||
		str(o.message) ||
		str(o.detail) ||
		arr(o.errors)
			.map(e => str(obj(e).message))
			.join(' ') ||
		reply.text.trim().slice(0, 300);
	if (reply.status === 401) return `${product} refused the login (401). Check the API key.`;
	if (reply.status === 403) return `${product}: permission denied${message ? ` (${message})` : ''}`;
	if (reply.status === 404 && !message) return `${product}: not found (404). Check the path.`;
	return `${product}: ${message || `HTTP ${reply.status}`}`;
}

export function tryJson(text: string): unknown {
	try {
		return text ? JSON.parse(text) : undefined;
	} catch {
		return undefined;
	}
}

/** JSON over HTTP with the platform's errors as messages. */
export class VectorHttp {
	readonly http: HttpApi;
	constructor(
		connection: Connection,
		endpoint: Endpoint,
		options: { defaultPort: number; clouds: RegExp; headers: () => Record<string, string> },
		readonly product: string,
	) {
		this.http = new HttpApi(connection, endpoint, options);
	}

	async raw(method: string, path: string, body?: unknown, options: HttpOptions = {}): Promise<HttpReply> {
		const reply = await this.http.request(path, { ...options, method: method as HttpOptions['method'], ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
		if (reply.json === undefined && reply.text) reply.json = tryJson(reply.text);
		return reply;
	}

	/** A request that must succeed: its JSON. */
	async json<T = Json>(method: string, path: string, body?: unknown, options: HttpOptions = {}): Promise<T> {
		const reply = await this.raw(method, path, body, options);
		if (reply.status >= 200 && reply.status < 300) return reply.json as T;
		throw new Error(apiError(reply, this.product));
	}

	close(): void {
		this.http.close();
	}
}

/** A collection's grid columns and how to write them back. */
export interface CollectionShape {
	columns: ColumnInfo[];
	/** The id column (`id`, Milvus: the primary key field). */
	key: string;
	/** No edits (Weaviate tenants that are not active, …). */
	readOnly?: boolean;
}

/** One page of the data view. */
export interface Page {
	grid: Grid;
	more: boolean;
}

/** What each platform implements; vectorSession builds the DriverSession around it. */
export interface VectorImpl {
	engine: VectorEngine;
	product: string;
	version: string;
	readOnly: boolean;
	ping(): Promise<void>;
	schemas(): Promise<SchemaInfo[]>;
	shape(schema: string, table: string): Promise<CollectionShape>;
	page(schema: string, table: string, filter: TableFilter, limit: number, offset: number, shape: CollectionShape): Promise<Page>;
	count(schema: string, table: string, filter: TableFilter, shape: CollectionShape): Promise<number>;
	/** The edits as requests (preview) and how to run them. */
	changes(schema: string, table: string, shape: CollectionShape, changes: TableChanges): Promise<{ preview: string[]; run: () => Promise<void> }>;
	/** A console statement; `schema` the console's database (Milvus, Chroma) or null. */
	console(text: string, maxRows: number, schema: string | null): Promise<Grid>;
	/** One row per collection for the overview card. */
	overview(): Promise<Grid>;
	details(schema: string, table: string): Promise<{ ddl: string; indexes: TableIndex[] }>;
	cancel(): void;
	close(): void;
}

export function vectorSession(impl: VectorImpl): DriverSession {
	const shapes = new Map<string, { shape: CollectionShape; at: number }>();
	let current: string | null = null;
	async function shapeOf(schema: string, table: string): Promise<CollectionShape> {
		const key = `${schema}\u0000${table}`;
		const hit = shapes.get(key);
		if (hit && Date.now() - hit.at < 30_000) return hit.shape;
		const shape = await impl.shape(schema, table);
		shapes.set(key, { shape, at: Date.now() });
		return shape;
	}
	const refuseWrites = (): never => {
		throw new Error('This connection is read-only. Only requests that read are allowed.');
	};
	return {
		serverVersion: impl.version,
		ping: () => impl.ping(),
		listSchemas: () => impl.schemas(),
		listObjects: async () => [],
		async useSchema(schema: string | null) {
			current = schema;
		},
		async query(text: string, maxRows: number = MAX_QUERY_ROWS): Promise<QueryResult> {
			const started = Date.now();
			if (text.trim() === VECTOR_OVERVIEW) return asResult(await impl.overview(), started, maxRows);
			if (impl.readOnly && !isVectorRead(text, impl.engine)) refuseWrites();
			const grid = await impl.console(text, maxRows, current);
			// Collections may have changed.
			if (!isVectorRead(text, impl.engine)) shapes.clear();
			return asResult(grid, started, maxRows);
		},
		async cancel() {
			impl.cancel();
		},
		async tableInfo(schema: string, table: string): Promise<Omit<TableShape, 'readOnly'>> {
			const shape = await shapeOf(schema, table);
			return { kind: shape.readOnly ? 'view' : 'table', columns: shape.columns, primaryKey: [shape.key] };
		},
		async diagram(schema: string) {
			const list = (await impl.schemas()).find(s => s.name === schema)?.tables.slice(0, 60) ?? [];
			const tables = await Promise.all(
				list.map(async t => {
					const shape = await shapeOf(schema, t.name).catch(() => null);
					return { name: t.name, kind: 'table' as const, columns: (shape?.columns ?? []).map(c => ({ name: c.name, type: c.type, nullable: c.nullable, pk: c.name === shape?.key })) };
				}),
			);
			return { tables, relations: [] };
		},
		async tableDetails(schema: string, table: string): Promise<TableDetails> {
			const { ddl, indexes } = await impl.details(schema, table);
			return { foreignKeys: [], referencedBy: [], indexes, constraints: [], triggers: [], ddl };
		},
		async columnCatalog() {
			const out: Record<string, Record<string, [string, string, 0 | 1][]>> = {};
			for (const s of await impl.schemas()) {
				out[s.name] = {};
				for (const t of s.tables.slice(0, 100)) out[s.name][t.name] = ((await shapeOf(s.name, t.name).catch(() => null))?.columns ?? []).map(c => [c.name, c.type, c.nullable ? 1 : 0]);
			}
			return out;
		},
		native: {
			async rows(schema: string, table: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
				const started = Date.now();
				const shape = await shapeOf(schema, table);
				const page = await impl.page(schema, table, filter, limit, offset, shape);
				// The key first (the data view names rows by it), then the collection's columns in their order, then what else came.
				const known = shape.columns.map(c => c.name).filter(c => c !== shape.key);
				const order = [shape.key, ...known, ...page.grid.columns.filter(c => c !== shape.key && !known.includes(c))];
				const at = order.map(c => page.grid.columns.indexOf(c));
				return { columns: order, rows: page.grid.rows.slice(0, limit).map(r => at.map(i => (i < 0 ? null : cell(r[i])))), truncated: page.more, durationMs: Date.now() - started };
			},
			async count(schema: string, table: string, filter: TableFilter): Promise<number> {
				return impl.count(schema, table, filter, await shapeOf(schema, table));
			},
			async preview(schema: string, table: string, _shape: TableShape, changes: TableChanges): Promise<string[]> {
				return (await impl.changes(schema, table, await shapeOf(schema, table), changes)).preview;
			},
			...(impl.readOnly
				? {}
				: {
						async apply(schema: string, table: string, _shape: TableShape, changes: TableChanges): Promise<void> {
							const count = changes.updates.length + changes.inserts.length + changes.deletes.length;
							if (count > MAX_CHANGES) throw new Error(`At most ${MAX_CHANGES} changes can be saved at once. Save in parts.`);
							const shape = await shapeOf(schema, table);
							if (shape.readOnly) throw new Error('This collection can not be edited here');
							await (await impl.changes(schema, table, shape, changes)).run();
						},
					}),
		},
		async close() {
			impl.close();
		},
	};
}

/** The key of an edited row, as text. */
export function keyOf(key: Record<string, CellValue>, column: string): string {
	const id = key[column];
	if (id === null || id === undefined || id === '') throw new Error(`A row is not identified by its ${column}`);
	return id;
}

/** The request lines of a preview: method, path and the body formatted. */
export const previewRequest = (method: string, path: string, body?: unknown): string => `${method} ${path}${body === undefined ? '' : `\n${JSON.stringify(body, null, 2)}`}`;
