import { randomUUID } from 'node:crypto';
import type { ColumnInfo, Connection, SchemaInfo, TableChanges, TableIndex, TableInfo } from '../../../shared/ipc';
import { encodeBody } from '../../../shared/searchRequests';
import type { TableFilter } from '../../../shared/sqlNames';
import { parseVectorStatement } from '../../../shared/vectorRequests';
import { parseVectorSort, qdrantFilter } from '../../../shared/vectorFilter';
import { type Driver, type Endpoint } from '../types';
import { arr, cellValue, enc, keyOf, num, obj, objectsGrid, jsonGrid, previewRequest, sampledType, str, vectorSession, vectorType, VectorHttp, type CollectionShape, type Grid, type Json, type VectorImpl } from './common';

/**
 * Qdrant over its REST API (port 6333), 1.x. Collections are the tables of one schema, aliases its
 * views. A point is a row: its id, the payload's top-level keys as columns, then its vector (or one column
 * per named vector, `vector.<name>`). Pages come from the Query API (1.10 and later, with an offset),
 * older servers scroll from the start. The API key goes as `api-key`.
 */

const SCHEMA = 'collections';
/** Points sampled for payload keys that have no index. */
const SAMPLE = 50;
/** How far a page may lie without the Query API (scrolling there), or when sorted. */
const SCROLL_WINDOW = 10_000;

interface Collection {
	status: string;
	optimizer: string;
	points: number;
	indexed: number;
	segments: number;
	/** `''`: one unnamed vector. */
	vectors: { name: string; size: number; distance: string }[];
	sparse: string[];
	payloadSchema: Json;
	config: Json;
	raw: Json;
}

function collectionOf(result: Json): Collection {
	const config = obj(result.config);
	const params = obj(config.params);
	const v = obj(params.vectors);
	const vectors = 'size' in v ? [{ name: '', size: num(v.size), distance: str(v.distance) }] : Object.entries(v).map(([name, x]) => ({ name, size: num(obj(x).size), distance: str(obj(x).distance) }));
	const optimizer = result.optimizer_status;
	return {
		status: str(result.status),
		optimizer: typeof optimizer === 'string' ? optimizer : obj(optimizer).error ? `error: ${str(obj(optimizer).error)}` : 'ok',
		points: num(result.points_count ?? result.vectors_count),
		indexed: num(result.indexed_vectors_count),
		segments: num(result.segments_count),
		vectors,
		sparse: Object.keys(obj(params.sparse_vectors)),
		payloadSchema: obj(result.payload_schema),
		config,
		raw: result,
	};
}

/** A point as a flat row: id, score, payload keys, vectors. */
function pointRow(p: Json): Json {
	const row: Json = { id: p.id };
	if (p.score !== undefined) row.score = p.score;
	for (const [k, v] of Object.entries(obj(p.payload))) row[k] = v;
	const vector = p.vector;
	if (Array.isArray(vector)) row.vector = vector;
	else if (vector && typeof vector === 'object') for (const [name, x] of Object.entries(vector as Json)) row[`vector.${name}`] = x;
	return row;
}

function pointsGrid(points: unknown[], extra: Json = {}): Grid {
	const rows = points.map(p => ({ ...extra, ...pointRow(obj(p)) }));
	const vectorCols = [...new Set(rows.flatMap(r => Object.keys(r).filter(k => k === 'vector' || k.startsWith('vector.'))))];
	return objectsGrid(rows, [...Object.keys(extra), 'id', 'score'], vectorCols);
}

const looksLikePoints = (list: unknown[]): boolean => list.length > 0 && list.every(p => p && typeof p === 'object' && 'id' in (p as Json) && ('payload' in (p as Json) || 'vector' in (p as Json) || 'score' in (p as Json)));

/** A response as rows: points of searches, scrolls and queries, counts, lists of collections, else the result as it is. */
export function qdrantGrid(json: unknown): Grid {
	const o = obj(json);
	const result = 'result' in o ? o.result : json;
	if (Array.isArray(result)) {
		if (looksLikePoints(result)) return pointsGrid(result);
		// Batch searches: one list per query.
		if (result.length && result.every(Array.isArray)) {
			const grid = { columns: [] as string[], rows: [] as unknown[][] };
			const all = result.flatMap((list, i) => (list as unknown[]).map(p => ({ query: i, ...pointRow(obj(p)) })));
			return all.length ? objectsGrid(all, ['query', 'id', 'score']) : grid;
		}
		if (result.length && result.every(r => Array.isArray(obj(r).points))) {
			const all = result.flatMap((r, i) => arr(obj(r).points).map(p => ({ query: i, ...pointRow(obj(p)) })));
			return objectsGrid(all, ['query', 'id', 'score']);
		}
		return jsonGrid(result);
	}
	const r = obj(result);
	if (Array.isArray(r.points)) return { ...pointsGrid(r.points), ...(r.next_page_offset !== undefined && r.next_page_offset !== null ? { notices: [`next_page_offset: ${JSON.stringify(r.next_page_offset)}`] } : {}) };
	if (Array.isArray(r.groups))
		return objectsGrid(
			r.groups.flatMap(g => arr(obj(g).hits).map(h => ({ group: obj(g).id, ...pointRow(obj(h)) }))),
			['group', 'id', 'score'],
		);
	if (Array.isArray(r.collections)) return objectsGrid(r.collections.map(obj));
	if (Array.isArray(r.aliases)) return objectsGrid(r.aliases.map(obj));
	if (Array.isArray(r.hits)) return jsonGrid(r.hits);
	if (result && typeof result === 'object') return jsonGrid(result);
	return { columns: ['result', 'status', 'time'], rows: [[result, o.status, o.time]] };
}

/** A point id from a cell: whole numbers as numbers, UUIDs as text. */
const pointId = (text: string): number | string => (/^\d+$/.test(text.trim()) ? Number(text.trim()) : text.trim());

export const qdrantDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint) {
		const key = connection.auth === 'password' ? (endpoint.password ?? '').trim() : '';
		const api = new VectorHttp(connection, endpoint, { defaultPort: 6333, clouds: /\.cloud\.qdrant\.io$/i, headers: (): Record<string, string> => (key ? { 'api-key': key } : {}) }, 'Qdrant');
		try {
			const root = await api.json('GET', '');
			const version = str(root.version);
			if (!version || !/qdrant/i.test(str(root.title))) throw new Error('This does not look like Qdrant (GET / gave no version). Check host and port (REST, usually 6333).');
			// Without an API key / with a wrong one, / still answers: the collections tell.
			await api.json('GET', 'collections');
			const [major, minor] = version.split('.').map(Number);
			const queryApi = major > 1 || (major === 1 && minor >= 10);
			return vectorSession(qdrantImpl(connection, api, version, queryApi));
		} catch (err) {
			api.close();
			throw err;
		}
	},
};

function qdrantImpl(connection: Connection, api: VectorHttp, version: string, queryApi: boolean): VectorImpl {
	const collection = async (name: string): Promise<Collection> => collectionOf(obj((await api.json('GET', `collections/${enc(name)}`)).result));
	const filterOf = (filter: TableFilter): Json | undefined => qdrantFilter(filter.where);

	async function schemas(): Promise<SchemaInfo[]> {
		const names = arr(obj((await api.json('GET', 'collections')).result).collections).map(c => str(obj(c).name));
		const tables: TableInfo[] = await Promise.all(
			names.map(async name => {
				const c = await collection(name).catch(() => null);
				return { name, kind: 'table' as const, rowEstimate: c?.points ?? 0, sizeBytes: 0, ...(c && c.status !== 'green' ? { note: c.status } : {}) };
			}),
		);
		const aliases = arr(obj((await api.json('GET', 'aliases').catch(() => ({}) as Json)).result).aliases).map(obj);
		for (const a of aliases) tables.push({ name: str(a.alias_name), kind: 'view', rowEstimate: tables.find(t => t.name === str(a.collection_name))?.rowEstimate ?? 0, sizeBytes: 0, note: `alias of ${str(a.collection_name)}` });
		return [{ name: SCHEMA, tables: tables.sort((a, b) => a.name.localeCompare(b.name)) }];
	}

	const isAlias = async (name: string): Promise<boolean> => arr(obj((await api.json('GET', 'aliases').catch(() => ({}) as Json)).result).aliases).some(a => str(obj(a).alias_name) === name);

	async function shape(_schema: string, table: string): Promise<CollectionShape> {
		const c = await collection(table);
		const sample = arr(obj((await api.json('POST', `collections/${enc(table)}/points/scroll`, { limit: SAMPLE, with_payload: true, with_vector: false })).result).points).map(p => obj(obj(p).payload));
		const columns: ColumnInfo[] = [{ name: 'id', type: 'id', nullable: false, hasDefault: true, generated: false }];
		const seen = new Set<string>();
		for (const [field, info] of Object.entries(c.payloadSchema)) {
			if (field.includes('.') || field.includes('[')) continue;
			seen.add(field);
			columns.push({ name: field, type: str(obj(info).data_type) || 'any', nullable: true, hasDefault: true, generated: false });
		}
		for (const p of sample)
			for (const k of Object.keys(p))
				if (!seen.has(k)) {
					seen.add(k);
					columns.push({ name: k, type: sampledType(sample.map(x => x[k])), nullable: true, hasDefault: true, generated: false });
				}
		for (const v of c.vectors) columns.push({ name: v.name ? `vector.${v.name}` : 'vector', type: vectorType(v.size, v.distance), nullable: !!v.name, hasDefault: false, generated: false });
		return { columns, key: 'id', readOnly: await isAlias(table) };
	}

	async function page(_schema: string, table: string, filter: TableFilter, limit: number, offset: number): Promise<{ grid: Grid; more: boolean }> {
		const f = filterOf(filter);
		const sort = parseVectorSort(filter.orderBy);
		if (sort.length > 1) throw new Error('Qdrant sorts by one payload field (with an index on it)');
		let points: unknown[];
		if (queryApi && !sort.length) {
			const reply = await api.json('POST', `collections/${enc(table)}/points/query`, { limit: limit + 1, offset, with_payload: true, with_vector: true, ...(f ? { filter: f } : {}) });
			points = arr(obj(reply.result).points);
		} else {
			if (offset + limit > SCROLL_WINDOW) throw new Error(`Qdrant pages up to ${SCROLL_WINDOW.toLocaleString('en')} points here${sort.length ? ' when sorted' : ''}. Narrow the filter.`);
			const reply = await api.json('POST', `collections/${enc(table)}/points/scroll`, {
				limit: offset + limit + 1,
				with_payload: true,
				with_vector: true,
				...(f ? { filter: f } : {}),
				...(sort.length ? { order_by: { key: sort[0].field, direction: sort[0].dir } } : {}),
			});
			points = arr(obj(reply.result).points).slice(offset);
		}
		// The Query API scores every point 1 without a query: no score column in the data view.
		return { grid: pointsGrid(points.map(p => ({ ...obj(p), score: undefined }))), more: points.length > limit };
	}

	async function count(_schema: string, table: string, filter: TableFilter): Promise<number> {
		const f = filterOf(filter);
		return num(obj((await api.json('POST', `collections/${enc(table)}/points/count`, { exact: true, ...(f ? { filter: f } : {}) })).result).count);
	}

	async function changes(_schema: string, table: string, shape: CollectionShape, edits: TableChanges): Promise<{ preview: string[]; run: () => Promise<void> }> {
		const types = new Map(shape.columns.map(c => [c.name, c.type]));
		const path = `collections/${enc(table)}/points`;
		const steps: { method: string; path: string; body: unknown }[] = [];
		const vectorsOf = (values: [string, string | null][]): unknown => {
			const named = values.filter(([c]) => c.startsWith('vector.'));
			const plain = values.find(([c]) => c === 'vector');
			if (plain) return cellValue(plain[1], types.get('vector') ?? 'vector', 'vector');
			if (named.length) return Object.fromEntries(named.map(([c, v]) => [c.slice(7), cellValue(v, types.get(c) ?? 'vector', c)]));
			return undefined;
		};
		const payloadOf = (values: [string, string | null][]): Json => Object.fromEntries(values.filter(([c]) => c !== 'id' && c !== 'vector' && !c.startsWith('vector.') && c !== 'score').map(([c, v]) => [c, cellValue(v, types.get(c) ?? 'any', c)]));
		const deletes = edits.deletes.map(d => pointId(keyOf(d.key, 'id')));
		if (deletes.length) steps.push({ method: 'POST', path: `${path}/delete?wait=true`, body: { points: deletes } });
		for (const u of edits.updates) {
			const id = pointId(keyOf(u.key, 'id'));
			const values = Object.entries(u.values);
			if (values.some(([c]) => c === 'id')) throw new Error("A point's id can't be changed. Add a new point instead.");
			const payload = payloadOf(values);
			if (Object.keys(payload).length) steps.push({ method: 'POST', path: `${path}/payload?wait=true`, body: { payload, points: [id] } });
			const vector = vectorsOf(values);
			if (vector !== undefined) steps.push({ method: 'PUT', path: `${path}/vectors?wait=true`, body: { points: [{ id, vector }] } });
		}
		const inserts = edits.inserts.map(i => {
			const values = Object.entries(i.values).filter(([, v]) => v !== null && v !== undefined && v !== '');
			const id = values.find(([c]) => c === 'id')?.[1];
			const vector = vectorsOf(values);
			if (vector === undefined) throw new Error('A new point needs its vector: a JSON list of numbers, e.g. [0.1, 0.2, 0.3]');
			return { id: id ? pointId(id) : randomUUID(), vector, payload: payloadOf(values) };
		});
		if (inserts.length) steps.push({ method: 'PUT', path: `${path}?wait=true`, body: { points: inserts } });
		return {
			preview: steps.map(s => previewRequest(s.method, s.path, s.body)),
			run: async () => {
				for (const s of steps) await api.json(s.method, s.path, s.body);
			},
		};
	}

	async function consoleRun(text: string, maxRows: number): Promise<Grid> {
		const r = parseVectorStatement(text);
		if (r.kind === 'graphql') throw new Error('Qdrant takes requests, e.g. POST collections/products/points/search with a JSON body below');
		let body = encodeBody(r.path, r.bodyText);
		// Searches, scrolls and queries without a limit get the console's row limit instead of 10.
		const last = r.segments.at(-1) ?? '';
		if (r.method === 'POST' && r.segments.includes('points') && ['search', 'scroll', 'query', 'recommend', 'discover'].includes(last)) {
			const parsed = body ? (JSON.parse(body) as Json) : {};
			if (!('limit' in parsed)) body = JSON.stringify({ ...parsed, limit: Math.min(maxRows, 10_000) });
		}
		const reply = await api.raw(r.method, r.path, body, { console: true });
		if (reply.status < 200 || reply.status >= 300) {
			if (r.method === 'HEAD') return { columns: ['status'], rows: [[reply.status]] };
			throw new Error(apiErrorText(reply.json, reply.text, reply.status));
		}
		if (reply.json === undefined)
			return {
				columns: ['response'],
				rows: reply.text
					.split('\n')
					.filter(Boolean)
					.map(l => [l]),
			};
		return qdrantGrid(reply.json);
	}

	async function overview(): Promise<Grid> {
		const names = arr(obj((await api.json('GET', 'collections')).result).collections).map(c => str(obj(c).name));
		const rows = await Promise.all(
			names.map(async name => {
				const c = await collection(name).catch((err: Error) => ({ error: err.message }) as const);
				if ('error' in c) return [name, 'error', null, null, null, '', c.error];
				const vectors = c.vectors.map(v => `${v.name ? `${v.name}: ` : ''}${v.size} ${v.distance}`).join(', ') + (c.sparse.length ? ` + sparse ${c.sparse.join(', ')}` : '');
				return [name, c.status, c.points, c.indexed, c.segments, vectors, c.optimizer === 'ok' ? '' : c.optimizer];
			}),
		);
		return { columns: ['collection', 'status', 'points', 'indexed', 'segments', 'vectors', 'problem'], rows };
	}

	async function details(_schema: string, table: string): Promise<{ ddl: string; indexes: TableIndex[] }> {
		const c = await collection(table);
		const p = obj(c.config.params);
		const definition: Json = {
			vectors: p.vectors,
			...(p.sparse_vectors ? { sparse_vectors: p.sparse_vectors } : {}),
			...(p.shard_number !== undefined ? { shard_number: p.shard_number } : {}),
			...(p.replication_factor !== undefined ? { replication_factor: p.replication_factor } : {}),
			...(p.on_disk_payload !== undefined ? { on_disk_payload: p.on_disk_payload } : {}),
			hnsw_config: c.config.hnsw_config,
			optimizers_config: c.config.optimizer_config,
			...(c.config.quantization_config ? { quantization_config: c.config.quantization_config } : {}),
		};
		const indexLines = Object.entries(c.payloadSchema).map(([field, info]) => previewRequest('PUT', `collections/${enc(table)}/index`, { field_name: field, field_schema: obj(info).params ?? obj(info).data_type }));
		const snapshots = arr((await api.json('GET', `collections/${enc(table)}/snapshots`).catch(() => ({}) as Json)).result).map(obj);
		const info = [
			`# status ${c.status}, optimizer ${c.optimizer}`,
			`# ${c.points} points, ${c.indexed} vectors indexed, ${c.segments} segments`,
			...(snapshots.length ? ['# snapshots (read-only here):', ...snapshots.map(s => `#   ${str(s.name)}  ${num(s.size).toLocaleString('en')} bytes  ${str(s.creation_time)}`)] : []),
		];
		const indexes: TableIndex[] = [
			...c.vectors.map(v => ({ name: v.name ? `hnsw (${v.name})` : 'hnsw', columns: [v.name ? `vector.${v.name}` : 'vector'], unique: false, primary: false, definition: `HNSW, ${v.distance}, ${v.size} dimensions` })),
			...Object.entries(c.payloadSchema).map(([field, x]) => ({ name: field, columns: [field], unique: false, primary: false, definition: `payload index (${str(obj(x).data_type)}), ${num(obj(x).points)} points` })),
		];
		return { ddl: [...info, '', previewRequest('PUT', `collections/${enc(table)}`, definition), ...indexLines].join('\n'), indexes };
	}

	return {
		engine: 'qdrant',
		product: 'Qdrant',
		version: `Qdrant ${version}`,
		readOnly: !!connection.readOnly,
		async ping() {
			await api.json('GET', 'collections');
		},
		schemas,
		shape,
		page,
		count,
		changes,
		console: consoleRun,
		overview,
		details,
		cancel: () => api.http.cancel(),
		close: () => api.close(),
	};
}

function apiErrorText(json: unknown, text: string, status: number): string {
	const o = obj(json);
	const message = str(obj(o.status).error) || str(o.status && typeof o.status === 'string' ? o.status : '') || text.trim().slice(0, 300);
	if (status === 401 || status === 403) return 'Qdrant refused the request: check the API key (a read-only key can not write)';
	return `Qdrant: ${message || `HTTP ${status}`}`;
}
