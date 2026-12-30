import type { ColumnInfo, Connection, SchemaInfo, TableChanges, TableIndex } from '../../../shared/ipc';
import { encodeBody } from '../../../shared/searchRequests';
import type { TableFilter } from '../../../shared/sqlNames';
import { parseVectorStatement, shortSegments } from '../../../shared/vectorRequests';
import { chromaFilter, parseVectorSort } from '../../../shared/vectorFilter';
import { type Driver, type Endpoint } from '../types';
import { arr, cellValue, enc, jsonGrid, keyOf, num, obj, objectsGrid, previewRequest, sampledType, str, vectorSession, vectorType, VectorHttp, type CollectionShape, type Grid, type Json, type VectorImpl } from './common';

/**
 * Chroma over its HTTP API: 1.x speaks API v2 (tenants, databases), 0.5 / 0.6 API v1 (the tenant and
 * database as query parameters, no list of databases). The connection's database field names the tenant
 * (default_tenant); its databases are the schemas, collections the tables. A record is a row: id,
 * document, the metadata's keys, embedding. The token goes as `Authorization: Bearer` and `X-Chroma-Token`.
 */

/** Records sampled for metadata keys. */
const SAMPLE = 100;
/** Ids counted at most for a filtered count (Chroma counts only whole collections). */
const COUNT_MAX = 100_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Columnar get / query answers (`ids`, `documents`, `metadatas`, `embeddings`, `distances`) as rows. */
export function chromaRows(reply: Json, query?: number): Json[] {
	const ids = arr(reply.ids);
	const docs = arr(reply.documents);
	const metas = arr(reply.metadatas);
	const embeddings = arr(reply.embeddings);
	const distances = arr(reply.distances);
	const uris = arr(reply.uris);
	return ids.map((id, i) => ({
		...(query !== undefined ? { query } : {}),
		id,
		...(distances.length ? { distance: distances[i] } : {}),
		...(docs.length ? { document: docs[i] } : {}),
		...obj(metas[i]),
		...(uris.length && uris[i] !== null ? { uri: uris[i] } : {}),
		...(embeddings.length ? { embedding: embeddings[i] } : {}),
	}));
}

export function chromaGrid(json: unknown): Grid {
	const o = obj(json);
	if (Array.isArray(o.ids)) {
		// query: one list per query embedding.
		if (o.ids.length && o.ids.every(Array.isArray)) {
			const ids = o.ids as unknown[];
			const rows = ids.flatMap((_ids, q) => chromaRows({ ids: ids[q], documents: arr(o.documents)[q], metadatas: arr(o.metadatas)[q], embeddings: arr(o.embeddings)[q], distances: arr(o.distances)[q], uris: arr(o.uris)[q] }, q));
			return objectsGrid(rows, ['query', 'id', 'distance', 'document'], ['embedding']);
		}
		return objectsGrid(chromaRows(o), ['id', 'document'], ['embedding']);
	}
	if (typeof json === 'number') return { columns: ['count'], rows: [[json]] };
	if (Array.isArray(json) && json.every(c => obj(c).name !== undefined && obj(c).id !== undefined && 'configuration_json' in obj(c)))
		return objectsGrid(json.map(c => ({ name: obj(c).name, id: obj(c).id, dimension: obj(c).dimension, metadata: obj(c).metadata, database: obj(c).database })));
	return jsonGrid(json);
}

export const chromaDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint) {
		const token = connection.auth === 'password' ? (endpoint.password ?? '').trim() : '';
		const api = new VectorHttp(connection, endpoint, { defaultPort: 8000, clouds: /\.trychroma\.com$/i, headers: (): Record<string, string> => (token ? { authorization: `Bearer ${token}`, 'x-chroma-token': token } : {}) }, 'Chroma');
		try {
			let v2 = true;
			let reply = await api.raw('GET', 'api/v2/version');
			if (reply.status === 404) {
				v2 = false;
				reply = await api.raw('GET', 'api/v1/version');
			}
			if (reply.status === 401 || reply.status === 403) throw new Error('Chroma refused the login. Check the token.');
			const version = typeof reply.json === 'string' ? reply.json : '';
			if (reply.status !== 200 || !version) throw new Error('This does not look like Chroma (no version at /api/v2/version). Check host and port (usually 8000).');
			const tenant = (connection.database ?? '').trim() || 'default_tenant';
			const impl = chromaImpl(connection, api, version, v2, tenant);
			// The login is checked by reading the tenant's databases (the version answers without one).
			await impl.schemas();
			return vectorSession(impl);
		} catch (err) {
			api.close();
			throw err;
		}
	},
};

function chromaImpl(connection: Connection, api: VectorHttp, version: string, v2: boolean, tenant: string): VectorImpl {
	const dbPath = (db: string): string => (v2 ? `api/v2/tenants/${enc(tenant)}/databases/${enc(db)}` : 'api/v1');
	const dbQuery = (db: string): Record<string, string> | undefined => (v2 ? undefined : { tenant, database: db });
	const ids = new Map<string, string>();
	async function collection(db: string, name: string): Promise<Json> {
		const c = await api.json('GET', `${dbPath(db)}/collections/${enc(name)}`, undefined, { query: dbQuery(db) });
		ids.set(`${db}\u0000${name}`, str(c.id));
		return c;
	}
	async function idOf(db: string, name: string): Promise<string> {
		if (UUID.test(name)) return name;
		return ids.get(`${db}\u0000${name}`) ?? str((await collection(db, name)).id);
	}
	const records = async (db: string, name: string, op: string, body: unknown): Promise<Json> => api.json('POST', `${dbPath(db)}/collections/${await idOf(db, name)}/${op}`, body, { query: dbQuery(db) });

	async function databases(): Promise<string[]> {
		if (!v2) return [(connection.params?.database ?? '').trim() || 'default_database'];
		return arr(await api.json<unknown[]>('GET', `api/v2/tenants/${enc(tenant)}/databases`))
			.map(d => str(obj(d).name))
			.sort((a, b) => (a === 'default_database' ? -1 : b === 'default_database' ? 1 : a.localeCompare(b)));
	}

	async function schemas(): Promise<SchemaInfo[]> {
		return Promise.all(
			(await databases()).map(async db => {
				const list = arr(await api.json<unknown[]>('GET', `${dbPath(db)}/collections`, undefined, { query: dbQuery(db) })).map(obj);
				const tables = await Promise.all(
					list.map(async c => {
						ids.set(`${db}\u0000${str(c.name)}`, str(c.id));
						const count = await api.json<number>('GET', `${dbPath(db)}/collections/${str(c.id)}/count`, undefined, { query: dbQuery(db) }).catch(() => 0);
						return { name: str(c.name), kind: 'table' as const, rowEstimate: num(count), sizeBytes: 0 };
					}),
				);
				return { name: db, tables: tables.sort((a, b) => a.name.localeCompare(b.name)) };
			}),
		);
	}

	const spaceOf = (c: Json): string => str(obj(c.metadata)['hnsw:space']) || str(obj(obj(c.configuration_json).hnsw).space) || str(obj(obj(c.configuration_json).spann).space) || 'l2';

	async function shape(db: string, table: string): Promise<CollectionShape> {
		const c = await collection(db, table);
		const sample = await records(db, table, 'get', { limit: SAMPLE, include: ['metadatas', 'embeddings'] });
		const metas = arr(sample.metadatas).map(obj);
		const dims = num(c.dimension) || arr(arr(sample.embeddings)[0]).length || undefined;
		const keys = [...new Set(metas.flatMap(m => Object.keys(m)))];
		const columns: ColumnInfo[] = [
			{ name: 'id', type: 'id', nullable: false, hasDefault: false, generated: false },
			{ name: 'document', type: 'document', nullable: true, hasDefault: true, generated: false },
			...keys.map(k => ({ name: k, type: sampledType(metas.map(m => m[k])), nullable: true, hasDefault: true, generated: false })),
			{ name: 'embedding', type: vectorType(dims, spaceOf(c)), nullable: false, hasDefault: false, generated: false },
		];
		return { columns, key: 'id' };
	}

	const noSort = (filter: TableFilter): void => {
		if (parseVectorSort(filter.orderBy).length) throw new Error('Chroma can not sort records. Leave the sort field empty.');
	};

	async function page(db: string, table: string, filter: TableFilter, limit: number, offset: number): Promise<{ grid: Grid; more: boolean }> {
		noSort(filter);
		const reply = await records(db, table, 'get', { ...chromaFilter(filter.where), limit: limit + 1, offset, include: ['documents', 'metadatas', 'embeddings'] });
		const rows = chromaRows(reply);
		return { grid: objectsGrid(rows, ['id', 'document'], ['embedding']), more: rows.length > limit };
	}

	async function count(db: string, table: string, filter: TableFilter): Promise<number> {
		const f = chromaFilter(filter.where);
		if (!f.where && !f.where_document && !f.ids) return num(await api.json<number>('GET', `${dbPath(db)}/collections/${await idOf(db, table)}/count`, undefined, { query: dbQuery(db) }));
		return arr((await records(db, table, 'get', { ...f, limit: COUNT_MAX, include: [] })).ids).length;
	}

	async function changes(db: string, table: string, shape: CollectionShape, edits: TableChanges): Promise<{ preview: string[]; run: () => Promise<void> }> {
		const types = new Map(shape.columns.map(c => [c.name, c.type]));
		const metaKeys = (values: [string, string | null][]): [string, string | null][] => values.filter(([c]) => c !== 'id' && c !== 'document' && c !== 'embedding' && c !== 'distance');
		const path = (op: string): string => `collections/${enc(table)}/${op}`;
		const steps: { op: string; body: Json }[] = [];
		const deletes = edits.deletes.map(d => keyOf(d.key, 'id'));
		if (deletes.length) steps.push({ op: 'delete', body: { ids: deletes } });
		if (edits.updates.length) {
			const updateIds = edits.updates.map(u => keyOf(u.key, 'id'));
			// Metadata is written whole: the record's other keys are read first and kept.
			const current = await records(db, table, 'get', { ids: updateIds, include: ['metadatas'] });
			const metaById = new Map(arr(current.ids).map((id, i) => [str(id), obj(arr(current.metadatas)[i])]));
			for (const u of edits.updates) {
				const id = keyOf(u.key, 'id');
				const values = Object.entries(u.values);
				if (values.some(([c]) => c === 'id')) throw new Error("A record's id can't be changed. Add a new record instead.");
				const meta = metaKeys(values);
				const body: Json = { ids: [id] };
				if (meta.length) {
					const merged: Json = { ...(metaById.get(id) ?? {}) };
					for (const [k, v] of meta) {
						const value = cellValue(v, types.get(k) ?? 'any', k);
						if (value === null) delete merged[k];
						else merged[k] = value;
					}
					body.metadatas = [merged];
				}
				const doc = values.find(([c]) => c === 'document');
				if (doc) body.documents = [doc[1] ?? ''];
				const emb = values.find(([c]) => c === 'embedding');
				if (emb) body.embeddings = [cellValue(emb[1], types.get('embedding') ?? 'vector', 'embedding')];
				steps.push({ op: 'update', body });
			}
		}
		if (edits.inserts.length) {
			const rows = edits.inserts.map(i => Object.entries(i.values).filter(([, v]) => v !== null && v !== undefined && v !== ''));
			const body: Json = {
				ids: rows.map(r => {
					const id = r.find(([c]) => c === 'id')?.[1];
					if (!id) throw new Error('A new record needs an id');
					return id;
				}),
				embeddings: rows.map(r => {
					const e = r.find(([c]) => c === 'embedding');
					if (!e) throw new Error('A new record needs its embedding: a JSON list of numbers, e.g. [0.1, 0.2, 0.3]');
					return cellValue(e[1], types.get('embedding') ?? 'vector', 'embedding');
				}),
				documents: rows.map(r => r.find(([c]) => c === 'document')?.[1] ?? null),
				metadatas: rows.map(r => {
					const meta = Object.fromEntries(metaKeys(r).map(([k, v]) => [k, cellValue(v, types.get(k) ?? 'any', k)]));
					return Object.keys(meta).length ? meta : null;
				}),
			};
			steps.push({ op: 'add', body });
		}
		return {
			preview: steps.map(s => previewRequest('POST', path(s.op), s.body)),
			run: async () => {
				for (const s of steps) await records(db, table, s.op, s.body);
			},
		};
	}

	/** A console path in full: `collections/<name>/…` in the console's database, the collection's id for its records. */
	async function resolve(path: string, segments: string[], db: string): Promise<{ path: string; query?: Record<string, string> }> {
		const [pathOnly, search = ''] = path.split('?');
		const params = Object.fromEntries(new URLSearchParams(search));
		if (pathOnly.startsWith('api/')) return { path: pathOnly, query: params };
		if (segments[0] === 'databases' && segments[2] === 'collections') db = segments[1];
		const s = shortSegments('chroma', segments);
		if (s[0] === 'collections') {
			const rest = s.slice(2).map(enc).join('/');
			const name = s[1];
			const target = name === undefined ? '' : rest ? `/${await idOf(db, name)}/${rest}` : `/${enc(name)}`;
			return { path: `${dbPath(db)}/collections${target}`, query: { ...params, ...(dbQuery(db) ?? {}) } };
		}
		return { path: `${v2 ? 'api/v2' : 'api/v1'}/${s.map(enc).join('/')}`, query: params };
	}

	async function consoleRun(text: string, maxRows: number, schema: string | null): Promise<Grid> {
		const r = parseVectorStatement(text);
		if (r.kind === 'graphql') throw new Error('Chroma takes requests, e.g. POST collections/products/query with a JSON body below');
		const db = schema || (await databases())[0] || 'default_database';
		const target = await resolve(r.path, r.segments, db);
		let body = encodeBody(r.path, r.bodyText);
		const last = r.segments.at(-1);
		if (r.method === 'POST' && last === 'get') {
			const parsed = body ? (JSON.parse(body) as Json) : {};
			if (!('limit' in parsed)) body = JSON.stringify({ ...parsed, limit: maxRows + 1 });
		}
		const reply = await api.raw(r.method, target.path, body, { console: true, query: target.query });
		if (reply.status < 200 || reply.status >= 300) throw new Error(errorOf(reply.json, reply.text, reply.status));
		if (reply.json === undefined)
			return {
				columns: ['response'],
				rows: reply.text
					.split('\n')
					.filter(Boolean)
					.map(l => [l]),
			};
		if (r.method !== 'GET' && reply.json === null) return { columns: ['result'], rows: [['ok']] };
		return chromaGrid(reply.json);
	}

	async function overview(): Promise<Grid> {
		const rows: unknown[][] = [];
		for (const db of await databases()) {
			const list = arr(await api.json<unknown[]>('GET', `${dbPath(db)}/collections`, undefined, { query: dbQuery(db) })).map(obj);
			for (const c of list) {
				const n = await api.json<number>('GET', `${dbPath(db)}/collections/${str(c.id)}/count`, undefined, { query: dbQuery(db) }).catch(() => null);
				rows.push([`${db}/${str(c.name)}`, n === null ? 'error' : 'ready', n, null, null, `${num(c.dimension) || '?'} ${spaceOf(c)}`, '']);
			}
		}
		return { columns: ['collection', 'status', 'points', 'indexed', 'segments', 'vectors', 'problem'], rows };
	}

	async function details(db: string, table: string): Promise<{ ddl: string; indexes: TableIndex[] }> {
		const c = await collection(db, table);
		const definition: Json = { name: c.name, metadata: c.metadata, ...(c.configuration_json ? { configuration: c.configuration_json } : {}) };
		const ddl = [`# id ${str(c.id)}, dimension ${num(c.dimension) || '?'}, database ${db}, tenant ${tenant}`, '', previewRequest('POST', 'collections', definition)].join('\n');
		const space = spaceOf(c);
		return { ddl, indexes: [{ name: 'hnsw', columns: ['embedding'], unique: false, primary: false, definition: `HNSW, ${space}` }] };
	}

	return {
		engine: 'chroma',
		product: 'Chroma',
		version: `Chroma ${version}${v2 ? '' : ' (API v1)'}`,
		readOnly: !!connection.readOnly,
		async ping() {
			await api.json('GET', v2 ? 'api/v2/heartbeat' : 'api/v1/heartbeat');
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

function errorOf(json: unknown, text: string, status: number): string {
	const o = obj(json);
	const message = [str(o.error), str(o.message)].filter(Boolean).join(': ') || text.trim().slice(0, 300);
	if (status === 401 || status === 403) return 'Chroma refused the request: check the token';
	return `Chroma: ${message || `HTTP ${status}`}`;
}
