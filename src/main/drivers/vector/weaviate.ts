import type { ColumnInfo, Connection, SchemaInfo, TableChanges, TableIndex, TableInfo } from '../../../shared/ipc';
import { encodeBody } from '../../../shared/searchRequests';
import type { TableFilter } from '../../../shared/sqlNames';
import { WEAVIATE_TENANTS, parseVectorStatement, shortSegments, weaviateTable } from '../../../shared/vectorRequests';
import { graphqlArg, parseVectorSort, weaviateKind, weaviateWhere, type WeaviateKind } from '../../../shared/vectorFilter';
import { parseHeaders } from '../httpApi';
import { param, type Driver, type Endpoint } from '../types';
import { arr, cellValue, enc, flattenObject, jsonGrid, keyOf, num, obj, objectsGrid, previewRequest, str, vectorSession, vectorType, VectorHttp, type CollectionShape, type Grid, type Json, type VectorImpl } from './common';

/**
 * Weaviate 1.x over REST (schema, objects) and GraphQL (pages, filters, counts, searches). Collections
 * without multi-tenancy are the tables of the schema `collections`. A multi-tenant collection is a schema
 * `<Class> (tenants)` whose tables are its tenants. An object is a row: id, its properties (nested objects
 * as JSON, cross-references left out), then its vector (named vectors: `vector.<name>`). The API key goes
 * as a bearer token, `headers` (module keys such as X-OpenAI-Api-Key) as they are.
 */

const SCHEMA = 'collections';
/** limit + offset of a Get, capped by QUERY_MAXIMUM_RESULTS (10 000 by default). */
const RESULT_WINDOW = 10_000;
/** Tenants listed at most per collection. */
const TENANTS_MAX = 500;

interface ClassDef {
	name: string;
	properties: Json[];
	multiTenant: boolean;
	/** Named vectors (1.24 and later); empty: one vector. */
	named: { name: string; distance: string; index: string }[];
	distance: string;
	index: string;
	raw: Json;
}

function classOf(c: Json): ClassDef {
	const vc = obj(c.vectorConfig);
	return {
		name: str(c.class),
		properties: arr(c.properties).map(obj),
		multiTenant: obj(c.multiTenancyConfig).enabled === true,
		named: Object.entries(vc).map(([name, v]) => ({ name, distance: str(obj(obj(v).vectorIndexConfig).distance) || 'cosine', index: str(obj(v).vectorIndexType) || 'hnsw' })),
		distance: str(obj(c.vectorIndexConfig).distance) || 'cosine',
		index: str(c.vectorIndexType) || 'hnsw',
		raw: c,
	};
}

/** A property's data type: `text`, `int[]`, `object`; a cross-reference names its target class (capitalized). */
const typeOf = (p: Json): string => str(arr(p.dataType)[0]);
const isReference = (type: string): boolean => /^[A-Z]/.test(type);

/** The GraphQL selection of a property (nested objects with their fields, geo and phone with theirs). */
function selection(p: Json): string | null {
	const type = typeOf(p);
	const name = str(p.name);
	if (isReference(type)) return null;
	if (type === 'object' || type === 'object[]') {
		const inner = arr(p.nestedProperties)
			.map(x => selection(obj(x)))
			.filter(Boolean);
		return inner.length ? `${name} { ${inner.join(' ')} }` : null;
	}
	if (type === 'geoCoordinates') return `${name} { latitude longitude }`;
	if (type === 'phoneNumber') return `${name} { input internationalFormatted countryCode national nationalFormatted valid }`;
	return name;
}

/** An object of a GraphQL Get as a row: id, scores, properties, vectors. */
function getRow(o: Json): Json {
	const add = obj(o._additional);
	const row: Json = add.id !== undefined ? { id: add.id } : {};
	for (const k of ['distance', 'certainty', 'score', 'explainScore']) if (add[k] !== undefined && add[k] !== null) row[k] = add[k];
	for (const [k, v] of Object.entries(o)) if (k !== '_additional') row[k] = v;
	if (Array.isArray(add.vector) && add.vector.length) row.vector = add.vector;
	for (const [name, v] of Object.entries(obj(add.vectors))) row[`vector.${name}`] = v;
	return row;
}

/** A REST object (`/v1/objects`) as a row. */
function restRow(o: Json): Json {
	const row: Json = { id: o.id, ...(o.tenant ? { tenant: o.tenant } : {}), ...obj(o.properties) };
	if (Array.isArray(o.vector) && o.vector.length) row.vector = o.vector;
	for (const [name, v] of Object.entries(obj(o.vectors))) row[`vector.${name}`] = v;
	return row;
}

const vectorCols = (rows: Json[]): string[] => [...new Set(rows.flatMap(r => Object.keys(r).filter(k => k === 'vector' || k.startsWith('vector.'))))];

export function weaviateGrid(json: unknown): Grid {
	const o = obj(json);
	const errors = arr(o.errors)
		.map(e => str(obj(e).message))
		.filter(Boolean);
	if (errors.length && !o.data) throw new Error(`Weaviate: ${errors.join(' ')}`);
	const data = obj(o.data);
	if (o.data !== undefined) {
		const notices = errors.length ? [errors.join(' ')] : undefined;
		const rows: Json[] = [];
		const many = Object.values(data).reduce<number>((n, v) => n + Object.keys(obj(v)).length, 0) > 1;
		for (const [op, classes] of Object.entries(data))
			for (const [cls, list] of Object.entries(obj(classes))) for (const item of arr(list)) rows.push({ ...(many ? { class: cls } : {}), ...(op === 'Get' ? getRow(obj(item)) : flattenObject(obj(item))) });
		return { ...objectsGrid(rows, ['class', 'id', 'distance', 'certainty', 'score'], vectorCols(rows)), notices };
	}
	if (Array.isArray(o.objects)) {
		const rows = o.objects.map(x => restRow(obj(x)));
		return objectsGrid(rows, ['id', 'tenant'], vectorCols(rows));
	}
	if (Array.isArray(o.classes))
		return objectsGrid(o.classes.map(c => ({ class: obj(c).class, description: obj(c).description, properties: arr(obj(c).properties).length, multiTenancy: obj(obj(c).multiTenancyConfig).enabled === true, vectorizer: obj(c).vectorizer })));
	// A batch delete: what matched (a dry run's count first).
	if (o.results && typeof o.results === 'object' && 'matches' in obj(o.results)) {
		const r = obj(o.results);
		return { columns: ['matches', 'successful', 'failed', 'dryRun'], rows: [[r.matches, r.successful, r.failed, o.dryRun ?? false]] };
	}
	if (o.class && o.properties && o.id) return objectsGrid([restRow(o)], ['id'], ['vector']);
	return jsonGrid(json);
}

export const weaviateDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint) {
		const key = connection.auth === 'password' ? (endpoint.password ?? '').trim() : '';
		const extra = parseHeaders(param(connection, 'headers'));
		const api = new VectorHttp(connection, endpoint, { defaultPort: 8080, clouds: /\.weaviate\.(network|cloud)$/i, headers: (): Record<string, string> => ({ ...extra, ...(key ? { authorization: `Bearer ${key}` } : {}) }) }, 'Weaviate');
		try {
			const meta = await api.json('GET', 'v1/meta');
			const version = str(meta.version);
			if (!version) throw new Error('This does not look like Weaviate (GET /v1/meta gave no version). Check host and port (REST, usually 8080).');
			await api.json('GET', 'v1/schema');
			return vectorSession(weaviateImpl(connection, api, version, Object.keys(obj(meta.modules))));
		} catch (err) {
			api.close();
			throw err;
		}
	},
};

function weaviateImpl(connection: Connection, api: VectorHttp, version: string, modules: string[]): VectorImpl {
	async function classes(): Promise<ClassDef[]> {
		return arr((await api.json('GET', 'v1/schema')).classes).map(c => classOf(obj(c)));
	}
	const classDef = async (name: string): Promise<ClassDef> => classOf(await api.json('GET', `v1/schema/${enc(name)}`));

	async function graphql(query: string, console: boolean = false): Promise<Json> {
		const reply = await api.raw('POST', 'v1/graphql', { query }, { console });
		if (reply.status < 200 || reply.status >= 300) throw new Error(errorOf(reply.json, reply.text, reply.status));
		const o = obj(reply.json);
		const errors = arr(o.errors)
			.map(e => str(obj(e).message))
			.filter(Boolean);
		if (errors.length && !console) throw new Error(`Weaviate: ${errors.join(' ')}`);
		return o;
	}

	const tenantArg = (tenant?: string): string => (tenant ? `tenant: ${JSON.stringify(tenant)}` : '');
	const countOf = async (cls: string, tenant?: string, where?: Json): Promise<number> => {
		const args = [tenantArg(tenant), where ? `where: ${graphqlArg(where)}` : ''].filter(Boolean).join(', ');
		const reply = await graphql(`{ Aggregate { ${cls}${args ? `(${args})` : ''} { meta { count } } } }`);
		return num(obj(obj(arr(obj(obj(reply.data).Aggregate)[cls])[0]).meta).count);
	};

	async function schemas(): Promise<SchemaInfo[]> {
		const list = await classes();
		const plain: TableInfo[] = await Promise.all(list.filter(c => !c.multiTenant).map(async c => ({ name: c.name, kind: 'table' as const, rowEstimate: await countOf(c.name).catch(() => 0), sizeBytes: 0 })));
		const tenantSchemas = await Promise.all(
			list
				.filter(c => c.multiTenant)
				.map(async c => {
					const tenants = arr(await api.json<unknown[]>('GET', `v1/schema/${enc(c.name)}/tenants`).catch(() => [] as unknown[]))
						.map(obj)
						.slice(0, TENANTS_MAX);
					const tables: TableInfo[] = await Promise.all(
						tenants.map(async t => {
							const status = str(t.activityStatus);
							const active = status === 'HOT' || status === 'ACTIVE' || status === '';
							return { name: str(t.name), kind: 'table' as const, rowEstimate: active ? await countOf(c.name, str(t.name)).catch(() => 0) : 0, sizeBytes: 0, ...(active ? {} : { note: status.toLowerCase() }) };
						}),
					);
					return { name: `${c.name}${WEAVIATE_TENANTS}`, tables: tables.sort((a, b) => a.name.localeCompare(b.name)) };
				}),
		);
		return [{ name: SCHEMA, tables: plain.sort((a, b) => a.name.localeCompare(b.name)) }, ...tenantSchemas.sort((a, b) => a.name.localeCompare(b.name))];
	}

	/** The properties' value kinds for the where filter. */
	const kindsOf = (c: ClassDef): Record<string, WeaviateKind> => Object.fromEntries(c.properties.map(p => [str(p.name), weaviateKind(typeOf(p))]));

	async function shape(schema: string, table: string): Promise<CollectionShape> {
		const { className, tenant } = weaviateTable(schema, table);
		const c = await classDef(className);
		let readOnly = false;
		if (tenant) {
			const t = arr(await api.json<unknown[]>('GET', `v1/schema/${enc(className)}/tenants`))
				.map(obj)
				.find(x => str(x.name) === tenant);
			const status = str(t?.activityStatus);
			readOnly = !!t && status !== '' && status !== 'HOT' && status !== 'ACTIVE';
		}
		// The vector's length: from one object (the schema does not say).
		const sample = readOnly ? {} : obj(arr((await api.json('GET', 'v1/objects', undefined, { query: { class: className, limit: '1', include: 'vector', ...(tenant ? { tenant } : {}) } }).catch(() => ({}) as Json)).objects)[0]);
		const columns: ColumnInfo[] = [{ name: 'id', type: 'uuid', nullable: false, hasDefault: true, generated: false }];
		for (const p of c.properties) {
			const type = typeOf(p);
			if (isReference(type)) continue;
			columns.push({ name: str(p.name), type, nullable: true, hasDefault: true, generated: false });
		}
		if (c.named.length) for (const v of c.named) columns.push({ name: `vector.${v.name}`, type: vectorType(arr(obj(sample.vectors)[v.name]).length || undefined, v.distance), nullable: true, hasDefault: true, generated: false });
		else columns.push({ name: 'vector', type: vectorType(arr(sample.vector).length || undefined, c.distance), nullable: true, hasDefault: true, generated: false });
		return { columns, key: 'id', readOnly };
	}

	async function page(schema: string, table: string, filter: TableFilter, limit: number, offset: number): Promise<{ grid: Grid; more: boolean }> {
		const { className, tenant } = weaviateTable(schema, table);
		if (offset + limit + 1 > RESULT_WINDOW) throw new Error(`Weaviate pages up to ${RESULT_WINDOW.toLocaleString('en')} objects (QUERY_MAXIMUM_RESULTS). Narrow the filter.`);
		const c = await classDef(className);
		const where = weaviateWhere(filter.where, kindsOf(c));
		const sort = parseVectorSort(filter.orderBy);
		const fields = c.properties.map(selection).filter(Boolean);
		const vectors = c.named.length ? `vectors { ${c.named.map(v => v.name).join(' ')} }` : 'vector';
		const args = [
			`limit: ${limit + 1}`,
			`offset: ${offset}`,
			tenantArg(tenant),
			where ? `where: ${graphqlArg(where)}` : '',
			sort.length ? `sort: ${graphqlArg(sort.map(s => ({ path: [s.field === 'id' ? '_id' : s.field], order: s.dir })))}` : '',
		].filter(Boolean);
		const reply = await graphql(`{ Get { ${className}(${args.join(', ')}) { ${fields.join(' ')} _additional { id ${vectors} } } } }`);
		const rows = arr(obj(obj(reply.data).Get)[className]).map(o => getRow(obj(o)));
		return { grid: objectsGrid(rows, ['id'], vectorCols(rows)), more: rows.length > limit };
	}

	async function count(schema: string, table: string, filter: TableFilter): Promise<number> {
		const { className, tenant } = weaviateTable(schema, table);
		const where = weaviateWhere(filter.where, kindsOf(await classDef(className)));
		return countOf(className, tenant, where);
	}

	async function changes(schema: string, table: string, shape: CollectionShape, edits: TableChanges): Promise<{ preview: string[]; run: () => Promise<void> }> {
		const { className, tenant } = weaviateTable(schema, table);
		const types = new Map(shape.columns.map(c => [c.name, c.type]));
		const q = tenant ? `?tenant=${enc(tenant)}` : '';
		const steps: { method: string; path: string; body?: unknown }[] = [];
		const split = (values: [string, string | null][]): { properties: Json; vector?: unknown; vectors?: Json } => {
			const properties: Json = {};
			const vectors: Json = {};
			let vector: unknown;
			for (const [c, v] of values) {
				if (c === 'id' || c === 'distance' || c === 'certainty' || c === 'score') continue;
				if (c === 'vector') vector = cellValue(v, types.get(c) ?? 'vector', c);
				else if (c.startsWith('vector.')) vectors[c.slice(7)] = cellValue(v, types.get(c) ?? 'vector', c);
				else properties[c] = cellValue(v, types.get(c) ?? 'text', c);
			}
			return { properties, ...(vector !== undefined ? { vector } : {}), ...(Object.keys(vectors).length ? { vectors } : {}) };
		};
		for (const d of edits.deletes) steps.push({ method: 'DELETE', path: `v1/objects/${enc(className)}/${enc(keyOf(d.key, 'id'))}${q}` });
		for (const u of edits.updates) {
			const values = Object.entries(u.values);
			if (values.some(([c]) => c === 'id')) throw new Error("An object's id can't be changed. Add a new object instead.");
			steps.push({ method: 'PATCH', path: `v1/objects/${enc(className)}/${enc(keyOf(u.key, 'id'))}${q}`, body: { class: className, ...(tenant ? { tenant } : {}), ...split(values) } });
		}
		for (const i of edits.inserts) {
			const values = Object.entries(i.values).filter(([, v]) => v !== null && v !== undefined && v !== '');
			const id = values.find(([c]) => c === 'id')?.[1];
			steps.push({ method: 'POST', path: 'v1/objects', body: { class: className, ...(id ? { id } : {}), ...(tenant ? { tenant } : {}), ...split(values) } });
		}
		return {
			preview: steps.map(s => previewRequest(s.method, s.path, s.body)),
			run: async () => {
				for (const s of steps) await api.json(s.method, s.path, s.body);
			},
		};
	}

	async function consoleRun(text: string, maxRows: number): Promise<Grid> {
		const r = parseVectorStatement(text);
		if (r.kind === 'graphql') {
			if (!r.query.trim()) throw new Error('Nothing to run');
			return weaviateGrid(await graphql(r.query, true));
		}
		const path = r.segments[0] === 'v1' || r.path.startsWith('.well-known') ? r.path : `v1/${r.path}`;
		let body = encodeBody(path, r.bodyText);
		const s = shortSegments('weaviate', r.segments);
		// Object lists without a limit get the console's row limit instead of 25.
		let finalPath = path;
		if (r.method === 'GET' && s[0] === 'objects' && s.length === 1 && !/[?&]limit=/.test(path)) finalPath += `${path.includes('?') ? '&' : '?'}limit=${Math.min(maxRows, RESULT_WINDOW)}`;
		if (body === undefined && (r.method === 'POST' || r.method === 'PUT' || r.method === 'PATCH') && r.bodyText === undefined) body = undefined;
		const reply = await api.raw(r.method, finalPath, body, { console: true });
		if (reply.status < 200 || reply.status >= 300) {
			if (r.method === 'HEAD') return { columns: ['status'], rows: [[reply.status]] };
			throw new Error(errorOf(reply.json, reply.text, reply.status));
		}
		if (reply.json === undefined)
			return reply.text
				? {
						columns: ['response'],
						rows: reply.text
							.split('\n')
							.filter(Boolean)
							.map(l => [l]),
					}
				: { columns: ['status'], rows: [[reply.status]] };
		return weaviateGrid(reply.json);
	}

	async function overview(): Promise<Grid> {
		const list = await classes();
		const nodes = arr((await api.json('GET', 'v1/nodes', undefined, { query: { output: 'verbose' } }).catch(() => ({}) as Json)).nodes).map(obj);
		const shards = nodes.flatMap(n => arr(n.shards).map((x): Json => ({ ...obj(x), node: str(n.name), nodeStatus: str(n.status) })));
		const unhealthy = nodes.filter(n => str(n.status) && str(n.status) !== 'HEALTHY').map(n => `node ${str(n.name)} ${str(n.status).toLowerCase()}`);
		return {
			columns: ['collection', 'status', 'points', 'indexed', 'segments', 'vectors', 'problem'],
			rows: await Promise.all(
				list.map(async c => {
					const own = shards.filter(s => str(s.class) === c.name);
					const objects = own.reduce((n, s) => n + num(s.objectCount), 0);
					const queue = own.reduce((n, s) => n + num(s.vectorQueueLength), 0);
					const states = [...new Set(own.map(s => str(s.vectorIndexingStatus)).filter(Boolean))];
					const readOnly = states.includes('READONLY');
					const status = readOnly ? 'readonly' : queue > 0 || states.includes('INDEXING') ? 'indexing' : 'ready';
					const vectors = c.named.length ? c.named.map(v => `${v.name}: ${v.index} ${v.distance}`).join(', ') : `${c.index} ${c.distance}`;
					const problem = [readOnly ? 'a shard is read-only (disk full?)' : '', ...unhealthy].filter(Boolean).join(', ');
					// Shard counts lag behind (and tenants report none until loaded): counted instead.
					const tenants = c.multiTenant
						? arr(await api.json<unknown[]>('GET', `v1/schema/${enc(c.name)}/tenants`).catch(() => [] as unknown[]))
								.map(t => str(obj(t).name))
								.slice(0, 50)
						: [];
					const total = c.multiTenant ? (await Promise.all(tenants.map(t => countOf(c.name, t).catch(() => 0)))).reduce((a, b) => a + b, 0) : await countOf(c.name).catch(() => objects);
					return [c.multiTenant ? `${c.name} (${own.length} tenants)` : c.name, status, total, Math.max(0, total - queue), own.length, vectors, problem];
				}),
			),
		};
	}

	async function details(schema: string, table: string): Promise<{ ddl: string; indexes: TableIndex[] }> {
		const { className, tenant } = weaviateTable(schema, table);
		const c = await classDef(className);
		const shards = arr(await api.json<unknown[]>('GET', `v1/schema/${enc(className)}/shards${tenant ? `?tenant=${enc(tenant)}` : ''}`).catch(() => [] as unknown[])).map(obj);
		const info = [`# Weaviate ${version}${modules.length ? `, modules ${modules.join(', ')}` : ''}`, ...shards.map(s => `# shard ${str(s.name)}: ${str(s.status).toLowerCase()}, vector queue ${num(s.vectorQueueSize)}`)];
		const indexes: TableIndex[] = [
			...(c.named.length
				? c.named.map(v => ({ name: `${v.index} (${v.name})`, columns: [`vector.${v.name}`], unique: false, primary: false, definition: `${v.index}, ${v.distance}` }))
				: [{ name: c.index, columns: ['vector'], unique: false, primary: false, definition: `${c.index}, ${c.distance}` }]),
			...c.properties.flatMap(p => {
				const kinds = [p.indexFilterable !== false ? 'filterable' : '', p.indexSearchable === true ? `searchable (${str(p.tokenization) || 'word'})` : '', p.indexRangeFilters === true ? 'range' : ''].filter(Boolean);
				return kinds.length && !isReference(typeOf(p)) ? [{ name: str(p.name), columns: [str(p.name)], unique: false, primary: false, definition: `inverted: ${kinds.join(', ')}` }] : [];
			}),
		];
		return { ddl: [...info, '', previewRequest('POST', 'v1/schema', c.raw)].join('\n'), indexes };
	}

	return {
		engine: 'weaviate',
		product: 'Weaviate',
		version: `Weaviate ${version}`,
		readOnly: !!connection.readOnly,
		async ping() {
			await api.json('GET', 'v1/meta');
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
	const message =
		arr(o.error)
			.map(e => str(obj(e).message))
			.join(' ') ||
		arr(o.errors)
			.map(e => str(obj(e).message))
			.join(' ') ||
		str(o.message) ||
		text.trim().slice(0, 300);
	if (status === 401) return 'Weaviate refused the login (401). Check the API key.';
	if (status === 403) return `Weaviate: permission denied${message ? ` (${message})` : ''}`;
	return `Weaviate: ${message || `HTTP ${status}`}`;
}
