import type { PlatformId } from './platforms';
import { parseSearchStatement, splitSearchStatements, type SearchStatement } from './searchRequests';
import type { WriteCheck } from './sqlWrites';
import { chromaFilter, milvusExpression, qdrantFilter, weaviateKind, weaviateWhere, graphqlArg, parseVectorSort, type WeaviateKind } from './vectorFilter';

/**
 * The console of the vector databases (main/drivers/vector): requests as in OpenSearch's Dev Tools, a
 * method and a path on one line and a JSON body below. Paths are the platform's own REST paths, with
 * short forms:
 *
 * - Qdrant: as in its API (`POST collections/products/points/search`).
 * - Weaviate: `v1/` may be left out (`GET schema`). A statement that is no request is GraphQL
 *   (`{ Get { Product(nearVector: …) { name } } }`).
 * - Milvus: the RESTful API v2, `v2/vectordb/` may be left out (`POST entities/search`); without a
 *   `dbName` in the body the console's database is used.
 * - Chroma: `collections/<name>/…` is in the console's database (and the connection's tenant), the
 *   collection by name. Paths starting with `api/` go as written.
 *
 * Shared, so the editor, the read-only check and the write safety classify exactly what the driver runs.
 */

export type VectorEngine = 'qdrant' | 'weaviate' | 'milvus' | 'chroma';

export const isVectorEngine = (engine: PlatformId): engine is VectorEngine => engine === 'qdrant' || engine === 'weaviate' || engine === 'milvus' || engine === 'chroma';

export const splitVectorStatements = (source: string): SearchStatement[] => splitSearchStatements(source);

/** The overview card's request (answered by the drivers themselves, nothing goes to the server): one row per collection. */
export const VECTOR_OVERVIEW = 'GET _tystie/overview';

/** A request of the console: method, path (short forms resolved later by the driver), body. GraphQL (Weaviate) as `graphql`. */
export type VectorRequest = { kind: 'rest'; method: string; path: string; segments: string[]; body: Record<string, unknown> | undefined; bodyText: string | undefined } | { kind: 'graphql'; query: string };

export function parseVectorStatement(text: string): VectorRequest {
	const parsed = parseSearchStatement(text);
	if (parsed.kind === 'sql') return { kind: 'graphql', query: parsed.sql };
	const path = parsed.path.split('#')[0];
	const segments = path.split('?')[0].split('/').filter(Boolean).map(decodeSegment);
	let body: Record<string, unknown> | undefined;
	if (parsed.body?.trim()) {
		try {
			const value = JSON.parse(parsed.body.replace(/"""([\s\S]*?)"""/g, (_m, inner: string) => JSON.stringify(inner))) as unknown;
			body = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
		} catch {
			body = undefined;
		}
	}
	return { kind: 'rest', method: parsed.method, path, segments, body, bodyText: parsed.body };
}

function decodeSegment(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}

/** The path's segments without the platform's optional prefix (`v1`, `v2/vectordb`, `api/v2/tenants/…/databases/…`). */
export function shortSegments(engine: VectorEngine, segments: string[]): string[] {
	if (engine === 'weaviate' && segments[0] === 'v1') return segments.slice(1);
	if (engine === 'milvus' && segments[0] === 'v2' && segments[1] === 'vectordb') return segments.slice(2);
	if (engine === 'chroma' && segments[0] === 'api') {
		const s = segments.slice(2);
		// api/v2/tenants/t/databases/d/collections/… and api/v1/collections/…
		if (s[0] === 'tenants' && s[2] === 'databases') return s.slice(4);
		return s;
	}
	// Chroma: `databases/<db>/collections/…` names the database (the data view, DDL), else the console's.
	if (engine === 'chroma' && segments[0] === 'databases' && segments[2] === 'collections') return segments.slice(2);
	return segments;
}

/** Milvus operations (`collections/describe`) that only read. */
const MILVUS_READS = /^(list|describe|get|get_stats|get_load_state|has|query|search|hybrid_search|advanced_search|list_.*|describe_.*|get_.*)$/;
/** Qdrant: POST endpoints under points that read. */
const QDRANT_READS = new Set(['search', 'scroll', 'count', 'recommend', 'discover', 'query', 'groups', 'batch', 'facet', 'pairs', 'offsets']);

/** Whether a console statement only reads. Errs on the side of "writes". */
export function isVectorRead(text: string, engine: VectorEngine): boolean {
	const r = parseVectorStatement(text);
	if (r.kind === 'graphql') return engine === 'weaviate' && !/^\s*mutation\b/i.test(r.query);
	if (r.method === 'GET' || r.method === 'HEAD') return true;
	const s = shortSegments(engine, r.segments);
	switch (engine) {
		case 'qdrant': {
			if (r.method !== 'POST') return false;
			const at = s.indexOf('points');
			if (at < 0) return false;
			const rest = s.slice(at + 1);
			// POST collections/x/points: the points with these ids.
			if (!rest.length) return true;
			return rest.every(part => QDRANT_READS.has(part) || part === 'matrix');
		}
		case 'weaviate':
			if (r.method === 'POST') return s[0] === 'graphql' || (s[0] === 'objects' && s[1] === 'validate');
			// A batch delete as a dry run only counts.
			return r.method === 'DELETE' && s[0] === 'batch' && s[1] === 'objects' && r.body?.dryRun === true;
		case 'milvus':
			return r.method === 'POST' && s.length >= 2 && MILVUS_READS.test(s[s.length - 1]);
		case 'chroma':
			return r.method === 'POST' && s[0] === 'collections' && s.length === 3 && (s[2] === 'get' || s[2] === 'query');
	}
}

const isEmpty = (v: unknown): boolean => v === undefined || v === null || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0) || (typeof v === 'string' && !v.trim());

const NOTHING: WriteCheck = { kind: 'other', unfiltered: false, dml: false, lang: 'vector' };

const request = (method: string, path: string, body?: unknown): string => `${method} ${path}${body === undefined ? '' : `\n${JSON.stringify(body, null, 2)}`}`;
const seg = (s: string): string => encodeURIComponent(s);

/** What a console request changes, with a read that counts what it affects (see writeGuard). */
export function analyzeVectorWrite(text: string, engine: VectorEngine): WriteCheck {
	const r = parseVectorStatement(text);
	if (r.kind === 'graphql' || isVectorRead(text, engine)) return NOTHING;
	const s = shortSegments(engine, r.segments);
	const body = r.body ?? {};
	const base = { lang: 'vector' as const, dml: false, unit: 'point' as const };
	switch (engine) {
		case 'qdrant': {
			const c = s[1];
			if (s[0] !== 'collections' || !c) return NOTHING;
			const count = (filter?: unknown): string => request('POST', `collections/${seg(c)}/points/count`, { exact: true, ...(isEmpty(filter) ? {} : { filter }) });
			if (r.method === 'DELETE' && s.length === 2) return { ...base, kind: 'drop', unfiltered: false, target: c, op: 'drop', countSql: count() };
			if (r.method === 'POST' && s[2] === 'points' && (s[3] === 'delete' || (s[3] === 'payload' && (s[4] === 'clear' || s[4] === 'delete')) || (s[3] === 'vectors' && s[4] === 'delete'))) {
				const kind = s[3] === 'delete' ? 'delete' : 'update';
				const points = Array.isArray(body.points) ? body.points : undefined;
				const filter = body.filter ?? (points === undefined && body.points && typeof body.points === 'object' ? body.points : undefined);
				if (points) return { ...base, kind, unfiltered: false, target: c, op: s.slice(3).join('/'), countSql: count({ must: [{ has_id: points }] }) };
				return { ...base, kind, unfiltered: isEmpty(filter), target: c, op: s.slice(3).join('/'), countSql: count(filter) };
			}
			if (r.method === 'DELETE' && s[2] === 'snapshots' && s[3]) return { ...base, kind: 'drop', unfiltered: false, target: `${c} snapshot ${s[3]}`, op: 'snapshot' };
			return { ...NOTHING, dml: s[2] === 'points' };
		}
		case 'weaviate': {
			if (r.method === 'DELETE' && s[0] === 'schema' && s[1] && s.length === 2) return { ...base, kind: 'drop', unfiltered: false, target: s[1], op: 'drop', countSql: `{ Aggregate { ${s[1]} { meta { count } } } }` };
			if (r.method === 'DELETE' && s[0] === 'schema' && s[1] && s[2] === 'tenants')
				return { ...base, kind: 'drop', unfiltered: false, target: `${s[1]} tenants ${JSON.stringify(Array.isArray(r.body) ? r.body : (r.bodyText ?? '').trim())}`, op: 'tenants' };
			if (r.method === 'DELETE' && s[0] === 'batch' && s[1] === 'objects') {
				const match = (body.match ?? {}) as Record<string, unknown>;
				const cls = typeof match.class === 'string' ? match.class : '';
				return { ...base, kind: 'delete', unfiltered: isEmpty(match.where), target: cls, op: 'batch delete', countSql: request('DELETE', 'v1/batch/objects', { ...body, dryRun: true, output: 'minimal' }) };
			}
			return { ...NOTHING, dml: s[0] === 'objects' || s[0] === 'batch' };
		}
		case 'milvus': {
			const collection = typeof body.collectionName === 'string' ? body.collectionName : '';
			const db = typeof body.dbName === 'string' ? { dbName: body.dbName } : {};
			const count = (filter?: string): string => request('POST', 'v2/vectordb/entities/query', { ...db, collectionName: collection, filter: filter ?? '', outputFields: ['count(*)'], limit: 0, consistencyLevel: 'Strong' });
			const op = s.join('/');
			if (s[0] === 'collections' && s[1] === 'drop') return { ...base, kind: 'drop', unfiltered: false, target: collection, op: 'drop', countSql: count() };
			if (s[0] === 'databases' && s[1] === 'drop') return { ...base, kind: 'drop', unfiltered: false, target: String(body.dbName ?? ''), op: 'dropDatabase' };
			if (s[0] === 'partitions' && s[1] === 'drop') return { ...base, kind: 'drop', unfiltered: false, target: `${collection} partition ${String(body.partitionName ?? '')}`, op: 'dropPartition' };
			if (s[0] === 'entities' && s[1] === 'delete') {
				const filter = typeof body.filter === 'string' ? body.filter : '';
				const unfiltered = !filter.trim() || /^\s*(true|1\s*==\s*1)\s*$/i.test(filter);
				return { ...base, kind: 'delete', unfiltered, target: collection, op, countSql: count(unfiltered ? '' : filter) };
			}
			return { ...NOTHING, dml: s[0] === 'entities' };
		}
		case 'chroma': {
			const c = s[0] === 'collections' ? s[1] : undefined;
			if (!c) return NOTHING;
			const pre = r.segments[0] === 'databases' && r.segments[2] === 'collections' ? `databases/${seg(r.segments[1])}/` : '';
			if (r.method === 'DELETE' && s.length === 2) return { ...base, kind: 'drop', unfiltered: false, target: c, op: 'drop', countSql: `GET ${pre}collections/${seg(c)}/count` };
			if (r.method === 'POST' && s[2] === 'delete') {
				const ids = Array.isArray(body.ids) ? body.ids : undefined;
				const unfiltered = !ids && isEmpty(body.where) && isEmpty(body.where_document);
				if (unfiltered) return { ...base, kind: 'delete', unfiltered: true, target: c, op: 'delete', countSql: `GET ${pre}collections/${seg(c)}/count` };
				const filter = { ...(ids ? { ids } : {}), ...(isEmpty(body.where) ? {} : { where: body.where }), ...(isEmpty(body.where_document) ? {} : { where_document: body.where_document }) };
				return { ...base, kind: 'delete', unfiltered: false, target: c, op: 'delete', countSql: request('POST', `${pre}collections/${seg(c)}/get`, { ...filter, include: [] }), countRead: 'rows' };
			}
			return { ...NOTHING, dml: s[2] === 'add' || s[2] === 'update' || s[2] === 'upsert' };
		}
	}
}

/** Column types of a collection's grid, for the requests built here (`vector(8, Cosine)`, Weaviate `int`, Milvus `Int64 pk`). */
export type FieldTypes = Record<string, string>;

/**
 * The data view's page as a console request ("open in console", "export everything"): the filter and sort
 * in the platform's own form. `schema`: Weaviate's tenant schema, Milvus' and Chroma's database.
 */
export function vectorBrowseRequest(engine: VectorEngine, schema: string, table: string, filter: { where?: string; orderBy?: string }, limit: number = 100, types: FieldTypes = {}): string {
	const sort = parseVectorSort(filter.orderBy);
	switch (engine) {
		case 'qdrant': {
			const f = qdrantFilter(filter.where);
			return request('POST', `collections/${seg(table)}/points/scroll`, {
				limit,
				with_payload: true,
				with_vector: true,
				...(f ? { filter: f } : {}),
				...(sort[0] ? { order_by: { key: sort[0].field, direction: sort[0].dir } } : {}),
			});
		}
		case 'weaviate': {
			const { className, tenant } = weaviateTable(schema, table);
			const kinds: Record<string, WeaviateKind> = Object.fromEntries(Object.entries(types).map(([k, v]) => [k, weaviateKind(v)]));
			const where = weaviateWhere(filter.where, kinds);
			const fields = Object.keys(types).filter(k => k !== 'id' && !/^_|^vector/.test(k) && !/^(object|cross)/.test(types[k]));
			const args = [
				`limit: ${limit}`,
				...(tenant ? [`tenant: ${JSON.stringify(tenant)}`] : []),
				...(where ? [`where: ${graphqlArg(where)}`] : []),
				...(sort.length ? [`sort: ${graphqlArg(sort.map(s => ({ path: [s.field], order: s.dir })))}`] : []),
			];
			return `{\n  Get {\n    ${className}(${args.join(', ')}) {\n${fields.map(f => `      ${f}\n`).join('')}      _additional { id vector }\n    }\n  }\n}`;
		}
		case 'milvus': {
			const json = new Set(
				Object.entries(types)
					.filter(([, t]) => /^json/i.test(t))
					.map(([k]) => k),
			);
			const expr = milvusExpression(filter.where, json);
			if (sort.length) throw new Error('Milvus queries can not be sorted. Leave the sort field empty.');
			return request('POST', 'v2/vectordb/entities/query', { dbName: schema, collectionName: table, filter: expr, outputFields: ['*'], limit });
		}
		case 'chroma': {
			if (sort.length) throw new Error('Chroma can not sort records. Leave the sort field empty.');
			const f = chromaFilter(filter.where);
			return request('POST', `databases/${seg(schema)}/collections/${seg(table)}/get`, { ...f, limit, include: ['documents', 'metadatas', 'embeddings'] });
		}
	}
}

/** Weaviate: a multi-tenant collection's tenants are the tables of a schema named `Class (tenants)`. */
export const WEAVIATE_TENANTS = ' (tenants)';

export function weaviateTable(schema: string, table: string): { className: string; tenant?: string } {
	if (schema.endsWith(WEAVIATE_TENANTS)) return { className: schema.slice(0, -WEAVIATE_TENANTS.length), tenant: table };
	return { className: table };
}

/** The statement the explorer runs to empty or drop a collection (shown in the dialog before). */
export function vectorDdl(engine: VectorEngine, schema: string, table: string, action: 'truncate' | 'drop'): string {
	switch (engine) {
		case 'qdrant':
			return action === 'drop' ? `DELETE collections/${seg(table)}` : request('POST', `collections/${seg(table)}/points/delete?wait=true`, { filter: {} });
		case 'weaviate': {
			const { className, tenant } = weaviateTable(schema, table);
			if (tenant)
				return action === 'drop'
					? request('DELETE', `v1/schema/${seg(className)}/tenants`, [tenant])
					: request('DELETE', `v1/batch/objects?tenant=${seg(tenant)}`, { match: { class: className, where: { operator: 'Like', path: ['id'], valueText: '*' } } });
			return action === 'drop' ? `DELETE v1/schema/${seg(className)}` : request('DELETE', 'v1/batch/objects', { match: { class: className, where: { operator: 'Like', path: ['id'], valueText: '*' } } });
		}
		case 'milvus':
			return action === 'drop' ? request('POST', 'v2/vectordb/collections/drop', { dbName: schema, collectionName: table }) : request('POST', 'v2/vectordb/entities/delete', { dbName: schema, collectionName: table, filter: 'true' });
		case 'chroma':
			return action === 'drop' ? `DELETE databases/${seg(schema)}/collections/${seg(table)}` : request('POST', `databases/${seg(schema)}/collections/${seg(table)}/delete`, { where: {} });
	}
}

/** Endpoints the editor completes at the start of a request, per platform. */
export const VECTOR_ENDPOINTS: Record<VectorEngine, string[]> = {
	qdrant: [
		'collections',
		'collections/{c}',
		'collections/{c}/points/search',
		'collections/{c}/points/query',
		'collections/{c}/points/scroll',
		'collections/{c}/points/count',
		'collections/{c}/points/recommend',
		'collections/{c}/points/delete',
		'collections/{c}/points/payload',
		'collections/{c}/points',
		'collections/{c}/snapshots',
		'collections/{c}/cluster',
		'collections/{c}/index',
		'aliases',
		'cluster',
		'telemetry',
		'snapshots',
	],
	weaviate: ['v1/schema', 'v1/schema/{c}', 'v1/schema/{c}/tenants', 'v1/schema/{c}/shards', 'v1/objects?class={c}', 'v1/objects/{c}/', 'v1/batch/objects', 'v1/graphql', 'v1/meta', 'v1/nodes?output=verbose', 'v1/cluster/statistics', 'v1/backups'],
	milvus: [
		'v2/vectordb/collections/list',
		'v2/vectordb/collections/describe',
		'v2/vectordb/collections/get_stats',
		'v2/vectordb/collections/get_load_state',
		'v2/vectordb/collections/load',
		'v2/vectordb/collections/release',
		'v2/vectordb/entities/query',
		'v2/vectordb/entities/search',
		'v2/vectordb/entities/hybrid_search',
		'v2/vectordb/entities/get',
		'v2/vectordb/entities/insert',
		'v2/vectordb/entities/upsert',
		'v2/vectordb/entities/delete',
		'v2/vectordb/partitions/list',
		'v2/vectordb/indexes/list',
		'v2/vectordb/indexes/describe',
		'v2/vectordb/databases/list',
		'v2/vectordb/aliases/list',
	],
	chroma: [
		'collections',
		'collections/{c}',
		'collections/{c}/get',
		'collections/{c}/query',
		'collections/{c}/count',
		'collections/{c}/add',
		'collections/{c}/update',
		'collections/{c}/upsert',
		'collections/{c}/delete',
		'api/v2/heartbeat',
		'api/v2/version',
		'api/v2/auth/identity',
	],
};

/** Keys of the request bodies, for the completion. */
export const VECTOR_BODY_KEYS: Record<VectorEngine, string[]> = {
	qdrant: [
		'vector',
		'query',
		'filter',
		'limit',
		'offset',
		'with_payload',
		'with_vector',
		'must',
		'should',
		'must_not',
		'key',
		'match',
		'range',
		'has_id',
		'is_null',
		'score_threshold',
		'using',
		'points',
		'payload',
		'exact',
		'positive',
		'negative',
		'order_by',
		'params',
		'hnsw_ef',
	],
	weaviate: ['query', 'class', 'properties', 'vector', 'match', 'where', 'operator', 'path', 'valueText', 'valueNumber', 'valueInt', 'valueBoolean', 'dryRun', 'output', 'objects'],
	milvus: ['dbName', 'collectionName', 'partitionNames', 'filter', 'outputFields', 'limit', 'offset', 'data', 'annsField', 'searchParams', 'id', 'metricType', 'params'],
	chroma: [
		'ids',
		'embeddings',
		'documents',
		'metadatas',
		'where',
		'where_document',
		'include',
		'limit',
		'offset',
		'query_embeddings',
		'query_texts',
		'n_results',
		'$eq',
		'$ne',
		'$gt',
		'$gte',
		'$lt',
		'$lte',
		'$in',
		'$nin',
		'$and',
		'$or',
		'$contains',
	],
};
