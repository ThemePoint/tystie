import type { ColumnInfo, Connection, SchemaInfo, TableChanges, TableIndex } from '../../../shared/ipc';
import { encodeBody } from '../../../shared/searchRequests';
import type { TableFilter } from '../../../shared/sqlNames';
import { parseVectorStatement, shortSegments } from '../../../shared/vectorRequests';
import { milvusExpression, parseVectorSort } from '../../../shared/vectorFilter';
import { type Driver, type Endpoint } from '../types';
import { arr, cellValue, jsonGrid, keyOf, num, obj, objectsGrid, previewRequest, sampledType, str, vectorSession, VectorHttp, type CollectionShape, type Grid, type Json, type VectorImpl } from './common';

/**
 * Milvus 2.4 and later, and Zilliz Cloud, through the RESTful API v2 (`/v2/vectordb/…`, on the same port
 * as gRPC, 19530): no SDK, no gRPC. Databases are schemas, collections tables; an entity is a row with the
 * schema's fields (dynamic fields after them). Reads need the collection loaded (Milvus refuses queries
 * otherwise); the explorer marks collections that are not. The login is `user:password`, or a token
 * (Zilliz API key) without a user, sent as a bearer token. Milvus answers HTTP 200 with a code of its own.
 */

const V = 'v2/vectordb';
/** offset + limit of a query (Milvus' maxQueryResultWindow, 16 384 by default). */
const RESULT_WINDOW = 16_384;
/** Entities sampled for dynamic field names. */
const SAMPLE = 50;

interface Field {
	name: string;
	type: string;
	primary: boolean;
	autoId: boolean;
	dim?: number;
	element?: string;
	nullable: boolean;
}

interface Described {
	fields: Field[];
	dynamic: boolean;
	indexes: Json[];
	load: string;
	raw: Json;
}

const isVectorField = (type: string): boolean => /Vector$/i.test(type);

/** Array fields come back from some versions as their protobuf (`{"Data":{"StringData":{"data":[…]}}}`): as the list. */
function plainValue(v: unknown): unknown {
	if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
	const data = (v as Json).Data;
	if (Object.keys(v).length !== 1 || !data || typeof data !== 'object') return v;
	const inner = Object.values(data as Json)[0];
	return inner && typeof inner === 'object' && Array.isArray((inner as Json).data) ? (inner as Json).data : v;
}
const plainEntity = (e: unknown): Json => Object.fromEntries(Object.entries(obj(e)).map(([k, v]) => [k, plainValue(v)]));

export function milvusGrid(json: unknown): Grid {
	const o = obj(json);
	const data = 'data' in o ? o.data : json;
	if (Array.isArray(data)) {
		// A search answers a list per query vector in older versions, one flat list (with `distance`) in newer ones.
		if (data.length && data.every(Array.isArray))
			return objectsGrid(
				data.flatMap((list, q) => arr(list).map(e => ({ query: q, ...obj(e) }))),
				['query', 'id', 'distance'],
			);
		if (data.every(v => typeof v === 'string')) return { columns: ['name'], rows: data.map(v => [v]) };
		if (data.every(v => v && typeof v === 'object' && !Array.isArray(v))) return objectsGrid(data.map(plainEntity), ['count(*)', 'id', 'distance']);
	}
	if (data && typeof data === 'object' && !Array.isArray(data)) {
		const d = data as Json;
		if (Array.isArray(d.fields)) return objectsGrid(d.fields.map(f => ({ ...obj(f), params: obj(f).params })));
		return jsonGrid(d);
	}
	return jsonGrid(data ?? o);
}

export const milvusDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint) {
		const user = (endpoint.user ?? connection.user ?? '').trim();
		const secret = connection.auth === 'password' ? (endpoint.password ?? '') : '';
		const token = connection.auth === 'password' ? (user ? `${user}:${secret}` : secret.trim()) : '';
		const api = new VectorHttp(connection, endpoint, { defaultPort: 19530, clouds: /\.(zillizcloud\.com|cloud\.zilliz\.com)$/i, headers: (): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {}) }, 'Milvus');
		try {
			const reply = await api.raw('POST', `${V}/databases/list`, {});
			if (reply.status === 404) throw new Error('This server has no RESTful API v2 at /v2/vectordb (Milvus 2.4 or later is needed). Check host and port (usually 19530).');
			if (reply.status === 401) throw new Error('Milvus refused the login (401). Check user and password, or the token.');
			const o = obj(reply.json);
			if (reply.status !== 200 || o.code === undefined) throw new Error(`This does not look like Milvus (no answer from /v2/vectordb). HTTP ${reply.status}`);
			if (o.code !== 0) throw new Error(milvusError(o));
			const version = await serverVersion(api);
			return vectorSession(milvusImpl(connection, api, version, arr(o.data).map(str)));
		} catch (err) {
			api.close();
			throw err;
		}
	},
};

/** The server's version: the REST API has none, the health port is not always reachable, so a guess from what answers. */
async function serverVersion(api: VectorHttp): Promise<string> {
	const reply = await api.raw('GET', 'api/v1/version').catch(() => null);
	const v = str(obj(reply?.json).version) || str(obj(obj(reply?.json).data).version);
	return v ? `Milvus ${v}` : 'Milvus';
}

function milvusError(o: Json): string {
	const message = str(o.message);
	if (o.code === 1800 || /not authenticated|auth/i.test(message)) return `Milvus refused the login: ${message}. Check user and password, or the token.`;
	if (/collection not loaded|not loaded/i.test(message)) return `Milvus: the collection is not loaded, so it can not be read (${message}). Load it with POST collections/load in the console.`;
	return `Milvus: ${message || `code ${String(o.code)}`}`;
}

function milvusImpl(connection: Connection, api: VectorHttp, version: string, initialDbs: string[]): VectorImpl {
	const defaultDb = (connection.database ?? '').trim() || 'default';
	async function call<T = unknown>(op: string, body: Json, console: boolean = false): Promise<T> {
		const reply = await api.raw('POST', `${V}/${op}`, body, { console });
		const o = obj(reply.json);
		if (reply.status === 401) throw new Error('Milvus refused the login (401). Check user and password, or the token.');
		if (reply.status < 200 || reply.status >= 300) throw new Error(`Milvus: HTTP ${reply.status} ${reply.text.slice(0, 200)}`);
		if (o.code !== 0 && o.code !== 200) throw new Error(milvusError(o));
		return o.data as T;
	}

	async function databases(): Promise<string[]> {
		const list = arr(await call('databases/list', {}).catch(() => initialDbs)).map(str);
		const all = list.length ? list : ['default'];
		// The connection's own database first.
		return [...all.filter(d => d === defaultDb), ...all.filter(d => d !== defaultDb).sort()];
	}

	async function describe(db: string, collection: string): Promise<Described> {
		const d = obj(await call('collections/describe', { dbName: db, collectionName: collection }));
		const fields: Field[] = arr(d.fields).map(x => {
			const f = obj(x);
			const params = Object.fromEntries(arr(f.params).map(p => [str(obj(p).key), str(obj(p).value)]));
			return { name: str(f.name), type: str(f.type), primary: f.primaryKey === true, autoId: f.autoId === true, dim: params.dim ? Number(params.dim) : undefined, element: str(f.elementType) || undefined, nullable: f.nullable === true };
		});
		return { fields, dynamic: d.enableDynamicField === true, indexes: arr(d.indexes).map(obj), load: str(d.load), raw: d };
	}

	/** Entities of a collection: counted when it is loaded (the statistics lag until segments are flushed), else the statistics. */
	async function entityCount(db: string, name: string, loaded: boolean, stats: Json): Promise<number> {
		if (!loaded) return num(stats.rowCount);
		const data = await call('entities/query', { dbName: db, collectionName: name, filter: '', outputFields: ['count(*)'], consistencyLevel: 'Strong' }).catch(() => null);
		return data ? num(obj(arr(data)[0])['count(*)']) : num(stats.rowCount);
	}

	const metricOf = (d: Described, field: string): string => str(d.indexes.find(i => str(i.fieldName) === field)?.metricType);

	async function schemas(): Promise<SchemaInfo[]> {
		return Promise.all(
			(await databases()).map(async db => {
				const names = arr(await call('collections/list', { dbName: db }).catch(() => [])).map(str);
				const tables = await Promise.all(
					names.map(async name => {
						const [stats, load] = await Promise.all([
							call<Json>('collections/get_stats', { dbName: db, collectionName: name }).catch(() => ({}) as Json),
							call<Json>('collections/get_load_state', { dbName: db, collectionName: name }).catch(() => ({}) as Json),
						]);
						const state = str(obj(load).loadState);
						return {
							name,
							kind: 'table' as const,
							rowEstimate: await entityCount(db, name, state === 'LoadStateLoaded', obj(stats)),
							sizeBytes: 0,
							...(state && state !== 'LoadStateLoaded' ? { note: state === 'LoadStateLoading' ? 'loading' : 'not loaded' } : {}),
						};
					}),
				);
				return { name: db, tables: tables.sort((a, b) => a.name.localeCompare(b.name)) };
			}),
		);
	}

	const outputFields = (d: Described): string[] => [...d.fields.map(f => f.name), ...(d.dynamic ? ['$meta'] : [])];

	async function shape(db: string, table: string): Promise<CollectionShape> {
		const d = await describe(db, table);
		const pk = d.fields.find(f => f.primary);
		if (!pk) throw new Error('This collection has no primary key field');
		const columns: ColumnInfo[] = d.fields.map(f => ({
			name: f.name,
			type: isVectorField(f.type)
				? `${f.type === 'FloatVector' ? 'vector' : f.type.replace(/Vector$/, '_vector').toLowerCase()}(${f.dim ?? '?'}${metricOf(d, f.name) ? `, ${metricOf(d, f.name)}` : ''})`
				: f.type === 'Array'
					? `${(f.element ?? 'any').toLowerCase()}[]`
					: f.type.toLowerCase(),
			nullable: f.nullable || (!f.primary && !isVectorField(f.type)),
			hasDefault: f.autoId,
			generated: false,
		}));
		// Dynamic fields: names from a few entities (only when the collection is loaded).
		if (d.dynamic && d.load === 'LoadStateLoaded') {
			const sample = arr(await call('entities/query', { dbName: db, collectionName: table, filter: '', outputFields: ['$meta'], limit: SAMPLE }).catch(() => [])).map(obj);
			const own = new Set(d.fields.map(f => f.name));
			const keys = [...new Set(sample.flatMap(e => Object.keys(e)).filter(k => !own.has(k)))];
			for (const k of keys) columns.push({ name: k, type: sampledType(sample.map(e => e[k])), nullable: true, hasDefault: true, generated: false });
		}
		return { columns, key: pk.name };
	}

	const jsonFields = (d: Described): Set<string> => new Set(d.fields.filter(f => f.type === 'JSON').map(f => f.name));

	async function page(db: string, table: string, filter: TableFilter, limit: number, offset: number): Promise<{ grid: Grid; more: boolean }> {
		if (parseVectorSort(filter.orderBy).length) throw new Error('Milvus queries can not be sorted. Leave the sort field empty.');
		if (offset + limit + 1 > RESULT_WINDOW) throw new Error(`Milvus pages up to ${RESULT_WINDOW.toLocaleString('en')} entities. Narrow the filter.`);
		const d = await describe(db, table);
		const pk = d.fields.find(f => f.primary)?.name ?? 'id';
		// Strong: the data view shows what was just saved (the collections' default, Bounded, reads a few seconds behind).
		const rows = arr(await call('entities/query', { dbName: db, collectionName: table, filter: milvusExpression(filter.where, jsonFields(d)), outputFields: outputFields(d), limit: limit + 1, offset, consistencyLevel: 'Strong' })).map(
			plainEntity,
		);
		return { grid: objectsGrid(rows, [pk]), more: rows.length > limit };
	}

	async function count(db: string, table: string, filter: TableFilter): Promise<number> {
		const d = await describe(db, table);
		const data = arr(await call('entities/query', { dbName: db, collectionName: table, filter: milvusExpression(filter.where, jsonFields(d)), outputFields: ['count(*)'], consistencyLevel: 'Strong' }));
		return num(obj(data[0])['count(*)']);
	}

	async function changes(db: string, table: string, shape: CollectionShape, edits: TableChanges): Promise<{ preview: string[]; run: () => Promise<void> }> {
		const d = await describe(db, table);
		const types = new Map(shape.columns.map(c => [c.name, c.type]));
		const pkField = d.fields.find(f => f.primary)!;
		const numericKey = /^int/i.test(pkField.type);
		const keyValue = (text: string): number | string => (numericKey ? Number(text) : text);
		const keyList = (ids: (number | string)[]): string => `${pkField.name} in ${JSON.stringify(ids)}`;
		const steps: { op: string; body: Json }[] = [];
		const valuesOf = (values: [string, string | null][]): Json => Object.fromEntries(values.filter(([c]) => c !== 'distance').map(([c, v]) => [c, cellValue(v, types.get(c) ?? 'any', c)]));
		const deletes = edits.deletes.map(x => keyValue(keyOf(x.key, pkField.name)));
		if (deletes.length) steps.push({ op: 'entities/delete', body: { dbName: db, collectionName: table, filter: keyList(deletes) } });
		if (edits.updates.length) {
			if (edits.updates.some(u => pkField.name in u.values)) throw new Error("An entity's primary key can't be changed. Add a new entity instead.");
			// Upsert writes whole entities: the others' current values are read first and kept.
			const ids = edits.updates.map(u => keyValue(keyOf(u.key, pkField.name)));
			const current = arr(await call('entities/get', { dbName: db, collectionName: table, id: ids, outputFields: outputFields(d) })).map(plainEntity);
			const byId = new Map(current.map(e => [String(e[pkField.name]), e]));
			const data = edits.updates.map(u => {
				const id = keyOf(u.key, pkField.name);
				const base = byId.get(id);
				if (!base) throw new Error(`Entity ${id} is gone (deleted meanwhile?)`);
				const { $meta, ...rest } = base;
				return { ...rest, ...obj($meta), ...valuesOf(Object.entries(u.values)) };
			});
			steps.push({ op: 'entities/upsert', body: { dbName: db, collectionName: table, data } });
		}
		if (edits.inserts.length) {
			const data = edits.inserts.map(i => {
				const values = Object.entries(i.values).filter(([, v]) => v !== null && v !== undefined && v !== '');
				const row = valuesOf(values);
				if (!pkField.autoId && row[pkField.name] === undefined) throw new Error(`A new entity needs its ${pkField.name}`);
				for (const f of d.fields) if (isVectorField(f.type) && row[f.name] === undefined) throw new Error(`A new entity needs ${f.name}: a JSON list of numbers, e.g. [0.1, 0.2, 0.3]`);
				return row;
			});
			steps.push({ op: 'entities/insert', body: { dbName: db, collectionName: table, data } });
		}
		return {
			preview: steps.map(s => previewRequest('POST', `${V}/${s.op}`, s.body)),
			run: async () => {
				for (const s of steps) await call(s.op, s.body);
			},
		};
	}

	async function consoleRun(text: string, maxRows: number, schema: string | null): Promise<Grid> {
		const r = parseVectorStatement(text);
		if (r.kind === 'graphql') throw new Error('Milvus takes requests, e.g. POST entities/search with a JSON body below');
		const s = shortSegments('milvus', r.segments);
		const path = r.segments[0] === 'v2' || r.segments[0] === 'api' ? r.path : `${V}/${r.path}`;
		const raw = encodeBody(path, r.bodyText);
		let body: Json = raw ? (JSON.parse(raw) as Json) : {};
		// The console's database, unless the request names one (databases/… name it themselves).
		if (s[0] !== 'databases' && !('dbName' in body) && path.startsWith(V)) body = { dbName: schema || defaultDb, ...body };
		// Delete everything (the DDL's "empty", or filter true): Milvus takes no constant expression, so it becomes `<key> not in []`.
		if (s.join('/') === 'entities/delete' && typeof body.filter === 'string' && /^\s*(true|1\s*==\s*1)?\s*$/i.test(body.filter) && typeof body.collectionName === 'string') {
			const key = (await describe(str(body.dbName) || defaultDb, body.collectionName)).fields.find(f => f.primary)?.name;
			if (key) body = { ...body, filter: `${key} not in []` };
		}
		if ((s.join('/') === 'entities/query' || s.join('/') === 'entities/search') && !('limit' in body) && !arr(body.outputFields).includes('count(*)')) body.limit = Math.min(maxRows, RESULT_WINDOW);
		const reply = await api.raw(r.method, path, r.method === 'GET' ? undefined : body, { console: true });
		if (reply.status < 200 || reply.status >= 300) throw new Error(`Milvus: HTTP ${reply.status} ${reply.text.slice(0, 300)}`);
		const o = obj(reply.json);
		if (o.code !== undefined && o.code !== 0 && o.code !== 200) throw new Error(milvusError(o));
		return milvusGrid(reply.json);
	}

	async function overview(): Promise<Grid> {
		const rows: unknown[][] = [];
		for (const db of await databases()) {
			const names = arr(await call('collections/list', { dbName: db }).catch(() => [])).map(str);
			for (const name of names) {
				const [d, stats, load] = await Promise.all([
					describe(db, name).catch(() => null),
					call<Json>('collections/get_stats', { dbName: db, collectionName: name }).catch(() => ({}) as Json),
					call<Json>('collections/get_load_state', { dbName: db, collectionName: name }).catch(() => ({}) as Json),
				]);
				const state = str(obj(load).loadState);
				const vectors = d?.fields.filter(f => isVectorField(f.type)).map(f => `${f.name}: ${f.dim ?? '?'} ${metricOf(d, f.name) || 'no index'}`) ?? [];
				// Index progress per vector index.
				let indexed: number | null = null;
				let pending = 0;
				const problems: string[] = [];
				for (const idx of d?.indexes ?? []) {
					const info = obj(arr(await call('indexes/describe', { dbName: db, collectionName: name, indexName: str(idx.indexName) }).catch(() => []))[0]);
					if (info.indexedRows !== undefined) indexed = (indexed ?? 0) + num(info.indexedRows);
					pending += num(info.pendingRows);
					if (str(info.indexState) === 'Failed') problems.push(`index ${str(idx.indexName)} failed: ${str(info.failReason)}`);
				}
				if (d && d.fields.some(f => isVectorField(f.type) && !metricOf(d, f.name))) problems.push('a vector field has no index');
				const status = state === 'LoadStateLoaded' ? (pending > 0 ? 'indexing' : 'loaded') : state === 'LoadStateLoading' ? 'loading' : 'not loaded';
				rows.push([`${db}/${name}`, status, await entityCount(db, name, state === 'LoadStateLoaded', obj(stats)), indexed, null, vectors.join(', '), problems.join(', ')]);
			}
		}
		return { columns: ['collection', 'status', 'points', 'indexed', 'segments', 'vectors', 'problem'], rows };
	}

	async function details(db: string, table: string): Promise<{ ddl: string; indexes: TableIndex[] }> {
		const d = await describe(db, table);
		const partitions = arr(await call('partitions/list', { dbName: db, collectionName: table }).catch(() => [])).map(str);
		const indexInfo = await Promise.all(d.indexes.map(async i => obj(arr(await call('indexes/describe', { dbName: db, collectionName: table, indexName: str(i.indexName) }).catch(() => []))[0])));
		const definition = {
			dbName: db,
			collectionName: table,
			...(str(d.raw.description) ? { description: d.raw.description } : {}),
			schema: {
				autoId: d.fields.some(f => f.primary && f.autoId),
				enableDynamicField: d.dynamic,
				fields: arr(d.raw.fields).map(x => {
					const f = obj(x);
					const params = Object.fromEntries(arr(f.params).map(p => [str(obj(p).key), str(obj(p).value)]));
					return {
						fieldName: f.name,
						dataType: f.type,
						...(f.primaryKey ? { isPrimary: true } : {}),
						...(f.elementType ? { elementDataType: f.elementType } : {}),
						...(Object.keys(params).length ? { elementTypeParams: params } : {}),
						...(f.nullable ? { nullable: true } : {}),
					};
				}),
			},
			indexParams: indexInfo.map(i => ({ fieldName: i.fieldName, indexName: i.indexName, metricType: i.metricType, indexType: i.indexType })),
		};
		const info = [`# ${version}, load state ${d.load || 'unknown'}, shards ${num(d.raw.shardsNum)}, consistency ${str(d.raw.consistencyLevel)}`, `# partitions: ${partitions.join(', ') || '–'}`];
		const indexes: TableIndex[] = indexInfo.map(i => ({
			name: str(i.indexName),
			columns: [str(i.fieldName)],
			unique: false,
			primary: false,
			definition: `${str(i.indexType)}, ${str(i.metricType)}, ${str(i.indexState)}${i.indexedRows !== undefined ? `, ${num(i.indexedRows)} of ${num(i.totalRows)} rows` : ''}`,
		}));
		return { ddl: [...info, '', previewRequest('POST', `${V}/collections/create`, definition)].join('\n'), indexes };
	}

	return {
		engine: 'milvus',
		product: 'Milvus',
		version,
		readOnly: !!connection.readOnly,
		async ping() {
			await call('collections/list', { dbName: defaultDb });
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
