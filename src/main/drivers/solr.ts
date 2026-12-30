import type { CellValue, Connection, TableChanges, TableShape } from '../../shared/ipc';
import type { SearchAdminRequest, SearchAdminResponse, SearchAttention, SearchMetric, SearchResourceGroup, SearchTable } from '../../shared/searchAdmin';
import { encodeBody } from '../../shared/searchRequests';
import type { HttpReply } from './httpApi';
import {
	arr,
	basicAuth,
	docsGrid,
	enc,
	facetGrid,
	jsonGrid,
	listGrid,
	must,
	namePattern,
	num,
	obj,
	pretty,
	replyError,
	restApi,
	restSession,
	safeJson,
	str,
	typedValue,
	type Grid,
	type Json,
	type RestBackend,
	type RestField,
	type RestShape,
	type RestTable,
	type SelectSpec,
} from './restCommon';
import { type Cond, type Literal, type Where } from './restSql';
import { CONNECT_TIMEOUT_MS, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Apache Solr (7 and later) over its HTTP API, standalone (cores) or SolrCloud (collections). SQL
 * conditions become filter queries in Lucene syntax, match('…') the main query, anything else is
 * taken as a Lucene query as typed. Edits are atomic updates; where the schema has `_version_`, rows
 * carry it and Solr refuses a document that changed since it was loaded.
 */

const LABEL = 'Solr';

/** Lucene's special characters in a term. */
/** JSON with `_version_` kept as text: it is a 64-bit number, more than a JavaScript number holds. */
const parseExact = (text: string): unknown => safeJson(text.replace(/"_version_":(-?\d{16,})/g, '"_version_":"$1"'));

const escape = (text: string): string => text.replace(/([+\-!(){}[\]^"~*?:\\/&|\s])/g, '\\$1');

function term(v: Literal): string {
	if (v === null) return '""';
	if (typeof v === 'number' || typeof v === 'boolean') return String(v);
	return `"${String(v).replace(/(["\\])/g, '\\$1')}"`;
}
const bound = (v: Literal): string => (typeof v === 'number' ? String(v) : term(v));

/** Conditions as a Lucene query. */
export function luceneQuery(cond: Cond): string {
	switch (cond.op) {
		case 'and':
		case 'or':
			return cond.parts.map(p => `(${luceneQuery(p)})`).join(cond.op === 'and' ? ' AND ' : ' OR ');
		case 'not':
			return `(*:* -(${luceneQuery(cond.part)}))`;
		case 'cmp': {
			const f = escape(cond.field);
			const v = bound(cond.value);
			switch (cond.cmp) {
				case '=':
					return `${f}:${term(cond.value)}`;
				case '<>':
					return `(*:* -${f}:${term(cond.value)})`;
				case '<':
					return `${f}:{* TO ${v}}`;
				case '<=':
					return `${f}:[* TO ${v}]`;
				case '>':
					return `${f}:{${v} TO *}`;
				case '>=':
					return `${f}:[${v} TO *]`;
			}
			break;
		}
		case 'in': {
			const list = `${escape(cond.field)}:(${cond.values
				.filter(v => v !== null)
				.map(term)
				.join(' OR ')})`;
			return cond.negate ? `(*:* -${list})` : list;
		}
		case 'between': {
			const range = `${escape(cond.field)}:[${bound(cond.low)} TO ${bound(cond.high)}]`;
			return cond.negate ? `(*:* -${range})` : range;
		}
		case 'null':
			return cond.negate ? `${escape(cond.field)}:[* TO *]` : `(*:* -${escape(cond.field)}:[* TO *])`;
		case 'like': {
			// % and _ as Lucene wildcards; the rest of the pattern escaped.
			const pattern = cond.pattern
				.split(/([%_])/)
				.map(part => (part === '%' ? '*' : part === '_' ? '?' : escape(part)))
				.join('');
			const q = `${escape(cond.field)}:${pattern || '*'}`;
			return cond.negate ? `(*:* -${q})` : q;
		}
	}
	return '*:*';
}

interface SchemaField {
	name: string;
	type: string;
	indexed?: boolean;
	stored?: boolean;
	multiValued?: boolean;
	docValues?: boolean;
	required?: boolean;
}

export const solrDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const api = restApi(connection, endpoint, 8983, (): Record<string, string> => basicAuth(connection, endpoint), '/solr');
		type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
		const call = (path: string, method: Method = 'GET', body?: unknown, options: { console?: boolean; timeoutMs?: number; contentType?: string } = {}): Promise<HttpReply> =>
			api.request(path, { method, ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}), ...options });
		const json = <T = Json>(path: string, method: Method = 'GET', body?: unknown): Promise<T> => must<T>(call(path, method, body), LABEL);
		const withWt = (path: string): string => (/[?&]wt=/.test(path) ? path : `${path}${path.includes('?') ? '&' : '?'}wt=json`);

		let info: Json;
		try {
			const reply = await call('admin/info/system?wt=json', 'GET', undefined, { timeoutMs: CONNECT_TIMEOUT_MS });
			if (reply.status === 401) throw new Error(connection.auth === 'password' ? 'Login failed: name or password is wrong' : 'This Solr needs a login (basic auth). Choose name and password.');
			if (reply.status === 404) throw new Error('No Solr answers at this address. Check the path prefix (usually /solr).');
			if (reply.status < 200 || reply.status >= 300) throw new Error(replyError(reply, LABEL));
			info = obj(reply.json);
			if (!info.lucene) throw new Error('This does not look like Solr (admin/info/system has no lucene section)');
		} catch (err) {
			api.close();
			throw err;
		}
		const version = str(obj(info.lucene)['solr-spec-version']);
		const cloud = str(info.mode) === 'solrcloud';
		const SCHEMA = cloud ? 'collections' : 'cores';
		const matches = namePattern(connection);

		const schemaCache = new Map<string, { fields: SchemaField[]; key: string; at: number }>();
		async function schemaOf(table: string): Promise<{ fields: SchemaField[]; key: string }> {
			const hit = schemaCache.get(table);
			if (hit && Date.now() - hit.at < 10_000) return hit;
			const [fields, key] = await Promise.all([json<Json>(`${enc(table)}/schema/fields?wt=json`), json<Json>(`${enc(table)}/schema/uniquekey?wt=json`).catch(() => ({ uniqueKey: 'id' }) as Json)]);
			const entry = { fields: arr(fields.fields).map(f => obj(f) as unknown as SchemaField), key: str(key.uniqueKey) || 'id', at: Date.now() };
			schemaCache.set(table, entry);
			return entry;
		}
		const NUMERIC = /^(p|t)?(int|long|float|double)s?$|^(pint|plong|pfloat|pdouble)s?$/;
		const typeOf = (f: SchemaField): string => (f.multiValued ? 'array' : NUMERIC.test(f.type) ? 'number' : /^booleans?$/.test(f.type) ? 'boolean' : f.type);

		async function shape(table: string): Promise<RestShape> {
			const { fields, key } = await schemaOf(table);
			// Copy targets like _text_ are indexed only: no column.
			const shown = fields.filter(f => f.stored !== false || f.docValues);
			const out: RestField[] = shown.map(f => ({ name: f.name, type: typeOf(f), ...(f.name === '_version_' || f.name === '_root_' || f.name === '_nest_path_' ? { generated: true } : {}) }));
			const versioned = shown.some(f => f.name === '_version_');
			return { fields: out, key: versioned ? [key, '_version_'] : [key], view: false };
		}

		const filterOf = (where: Where): string[] => [...(where.cond ? [luceneQuery(where.cond)] : []), ...(where.native ? [where.native] : [])];

		/** The main query: the search text, else everything. */
		const where = (w: Where): string => (w.match ? w.match : '*:*');
		/** The fields a search goes through: the text and string fields (edismax qf). */
		async function searchFields(table: string): Promise<string> {
			const { fields } = await schemaOf(table);
			const text = fields.filter(f => f.indexed !== false && (/^text|^string/.test(f.type) || f.name === '_text_') && !f.name.startsWith('_')).map(f => f.name);
			return text.join(' ') || '_text_';
		}
		/** Search parameters for match('…'): edismax over the text fields, whatever the core's df is. */
		async function matchParams(table: string, w: Where, params: URLSearchParams): Promise<void> {
			if (!w.match) return;
			params.set('defType', 'edismax');
			params.set('qf', await searchFields(table));
		}

		/** A select as form data (long filters fit; Solr reads POSTed parameters like a query string). */
		async function selectParams(table: string, params: URLSearchParams): Promise<Json> {
			const reply = await call(`${enc(table)}/select`, 'POST', params.toString(), { contentType: 'application/x-www-form-urlencoded' });
			if (reply.status < 200 || reply.status >= 300) throw new Error(replyError(reply, LABEL));
			return obj(parseExact(reply.text));
		}

		async function selectRows(spec: SelectSpec): Promise<Grid> {
			const { key } = await schemaOf(spec.table);
			const params = new URLSearchParams({ q: where(spec.where), start: String(spec.offset), rows: String(spec.limit + 1), wt: 'json' });
			await matchParams(spec.table, spec.where, params);
			for (const fq of filterOf(spec.where)) params.append('fq', fq);
			if (spec.orderBy.length) params.set('sort', spec.orderBy.map(o => `${o.field} ${o.desc ? 'desc' : 'asc'}`).join(','));
			if (spec.columns) params.set('fl', [...new Set([key, '_version_', ...spec.columns])].join(','));
			const reply = await selectParams(spec.table, params);
			const docs = arr(obj(reply.response).docs);
			return { ...docsGrid(docs.slice(0, spec.limit), [key]), truncated: docs.length > spec.limit };
		}

		async function count(table: string, w: Where): Promise<number> {
			const params = new URLSearchParams({ q: where(w), rows: '0', wt: 'json' });
			await matchParams(table, w, params);
			for (const fq of filterOf(w)) params.append('fq', fq);
			return num(obj((await selectParams(table, params)).response).numFound);
		}

		/** Deletes what the query matches and commits. */
		async function deleteQuery(table: string, query: string): Promise<void> {
			await json(`${enc(table)}/update?commit=true&wt=json`, 'POST', { delete: { query } });
		}
		async function deleteWhere(table: string, w: Where): Promise<number> {
			const n = await count(table, w);
			const parts = [...(w.match ? [`{!edismax qf=${JSON.stringify(await searchFields(table))} v=${JSON.stringify(w.match)}}`] : []), ...filterOf(w).map(f => `(${f})`)];
			await deleteQuery(table, parts.length ? parts.join(' AND ') : '*:*');
			return n;
		}

		// ---- console

		function selectGrid(o: Json, key: string, maxRows: number): Grid {
			const response = obj(o.response);
			const docs = arr(response.docs);
			const found = num(response.numFound);
			const facetFields = Object.entries(obj(obj(o.facet_counts).facet_fields)).flatMap(([field, list]) => {
				const pairs = arr(list);
				const out: { field: string; value: unknown; count: number }[] = [];
				for (let i = 0; i + 1 < pairs.length; i += 2) out.push({ field, value: pairs[i], count: num(pairs[i + 1]) });
				return out;
			});
			// JSON facets: buckets per facet, nested ones as JSON.
			const jsonFacets = Object.entries(obj(o.facets))
				.filter(([k]) => k !== 'count')
				.flatMap(([field, f]) =>
					Array.isArray(obj(f).buckets) ? arr(obj(f).buckets).map(b => ({ field, value: obj(b).val, count: num(obj(b).count) })) : [{ field, value: typeof f === 'object' ? JSON.stringify(f) : f, count: num(obj(o.facets).count) }],
				);
			const facets = [...facetFields, ...jsonFacets];
			const qtime = num(obj(o.responseHeader).QTime);
			if (!docs.length && facets.length) return facetGrid(facets, `${found.toLocaleString('en')} matching documents`);
			if (!docs.length && o.response) return { columns: ['numFound'], rows: [[found]], notices: [`${qtime} ms`] };
			const notices = [`${docs.length.toLocaleString('en')} of ${found.toLocaleString('en')} documents in ${qtime} ms`];
			if (facets.length) notices.push('The answer has facets too. Send rows=0 (or "limit": 0) to see them as the table.');
			const highlighting = obj(o.highlighting);
			const rows = Object.keys(highlighting).length ? docs.map(d => ({ ...obj(d), _highlight: highlighting[str(obj(d)[key])] })) : docs;
			return { ...docsGrid(rows, [key]), truncated: docs.length >= maxRows && found > docs.length, notices };
		}

		async function request(method: string, path: string, input: string | undefined, maxRows: number): Promise<Grid> {
			let body = input;
			let full = path;
			// Lucene queries have spaces (price:[* TO 100]): a GET line goes on after them.
			if ((method === 'GET' || method === 'DELETE') && body && !/^\s*[[{<]/.test(body) && !body.includes('\n')) {
				full = `${path} ${body.trim()}`;
				body = undefined;
			}
			let clean = full
				.replace(/^\/+/, '')
				.replace(/^solr\//, '')
				.replace(/ /g, '%20');
			const [head, query = ''] = clean.split('?', 2);
			const segments = head.split('/');
			const handler = segments.at(-1) ?? '';
			const reading = handler === 'select' || handler === 'query' || handler === 'export';
			// Queries without a row count get the console's row limit.
			if (reading && method === 'GET') {
				const params = new URLSearchParams(query);
				if (!params.has('rows')) params.set('rows', String(maxRows));
				if (!params.has('q')) params.set('q', '*:*');
				clean = `${head}?${params}`;
			}
			let data = encodeBody(clean, body);
			if (reading && method === 'POST' && data && /^\s*\{/.test(data)) {
				const parsed = obj(safeJson(data));
				if (!('limit' in parsed) && !('rows' in obj(parsed.params))) data = JSON.stringify({ ...parsed, limit: maxRows });
			}
			const xml = data !== undefined && /^\s*</.test(data);
			const reply = await call(withWt(clean), method as Method, data, { console: true, ...(xml ? { contentType: 'text/xml' } : {}) });
			if (method === 'HEAD') return { columns: ['status'], rows: [[reply.status]] };
			const parsed = parseExact(reply.text) ?? reply.json;
			if (reply.status < 200 || reply.status >= 300) throw new Error(replyError({ ...reply, json: parsed }, LABEL));
			if (method !== 'GET') schemaCache.clear();
			const o = obj(parsed);
			const table = segments.length >= 2 && segments[0] !== 'admin' ? segments[0] : '';
			if (o.response && typeof o.response === 'object') return selectGrid(o, table ? ((await schemaOf(table).catch(() => null))?.key ?? 'id') : 'id', maxRows);
			if (Array.isArray(o.fields)) return listGrid(o.fields);
			if (Array.isArray(o.fieldTypes)) return listGrid(o.fieldTypes.map(t => ({ ...obj(t), analyzer: obj(t).analyzer ? JSON.stringify(obj(t).analyzer) : undefined })));
			if (Array.isArray(o.copyFields)) return listGrid(o.copyFields);
			if (o.status && typeof o.status === 'object' && segments[0] === 'admin') return listGrid(Object.entries(obj(o.status)).map(([name, s]) => ({ name, ...obj(obj(s).index), instanceDir: obj(s).instanceDir, startTime: obj(s).startTime })));
			if (obj(o.cluster).collections) return listGrid(Object.entries(obj(obj(o.cluster).collections)).map(([name, c]) => ({ name, shards: Object.keys(obj(obj(c).shards)).length, health: obj(c).health, configName: obj(c).configName })));
			if (Array.isArray(o.collections)) return listGrid(o.collections);
			// An update: Solr answers with its header only.
			if (/^update/.test(handler) || segments.includes('update')) return { columns: ['status', 'QTime'], rows: [[num(obj(o.responseHeader).status), num(obj(o.responseHeader).QTime)]], ...(o.error ? { notices: [str(obj(o.error).msg)] } : {}) };
			const rest = { ...o };
			delete rest.responseHeader;
			return jsonGrid(Object.keys(rest).length ? rest : parsed);
		}

		// ---- edits

		async function edits(table: string, _shape: TableShape, changes: TableChanges) {
			const { fields, key } = await schemaOf(table);
			const types = new Map(fields.map(f => [f.name, typeOf(f)]));
			const versioned = fields.some(f => f.name === '_version_');
			const idOf = (k: Record<string, CellValue>): Json => {
				const id = k?.[key];
				if (id === null || id === undefined || id === '') throw new Error(`A document is not identified by its ${key}`);
				// The loaded version: Solr refuses the update when the document changed since (409).
				return { [key]: id, ...(versioned && k._version_ ? { _version_: k._version_ } : {}) };
			};
			const typed = (column: string, text: CellValue): unknown => (text === null ? null : typedValue(text, types.get(column) ?? 'unknown', column));
			const updates = (changes.updates ?? [])
				.filter(u => Object.keys(u.values ?? {}).length)
				.map(u => {
					const doc: Json = idOf(u.key);
					for (const [column, text] of Object.entries(u.values)) {
						if (column === key || column === '_version_') throw new Error(`${column} can't be changed. Add a new document instead.`);
						doc[column] = { set: typed(column, text) };
					}
					return doc;
				});
			const inserts = (changes.inserts ?? []).map(i => {
				const doc: Json = {};
				for (const [column, text] of Object.entries(i.values ?? {})) if (text !== null && text !== '' && column !== '_version_') doc[column] = typed(column, text);
				if (!doc[key]) throw new Error(`A new document needs its ${key}`);
				// _version_ -1: only when no such document exists yet.
				return versioned ? { ...doc, _version_: -1 } : doc;
			});
			const deletes = (changes.deletes ?? []).map(d => idOf(d.key));
			const commands: Json[] = [...(deletes.length ? [{ delete: deletes.map(d => (d._version_ ? d : d[key])) }] : []), ...(updates.length ? [updates] : []), ...(inserts.length ? [inserts] : [])] as Json[];
			const path = `${table}/update?commit=true`;
			const preview = commands.map(c => `POST ${path}\n${pretty(c)}`);
			return {
				preview,
				async apply() {
					for (const c of commands) {
						const reply = await call(`${enc(table)}/update?commit=true&wt=json`, 'POST', c);
						if (reply.status === 409) throw new Error('A document was changed since it was loaded (or exists already). Reload the rows and try again. Earlier steps of this save are committed.');
						if (reply.status < 200 || reply.status >= 300) throw new Error(replyError(reply, LABEL));
					}
				},
			};
		}

		// ---- admin

		async function coreStatus(): Promise<Json> {
			return obj((await json<Json>('admin/cores?action=STATUS&wt=json')).status);
		}
		async function clusterStatus(): Promise<{ collections: Json; liveNodes: string[]; aliases: Json }> {
			const cluster = obj((await json<Json>('admin/collections?action=CLUSTERSTATUS&wt=json')).cluster);
			return { collections: obj(cluster.collections), liveNodes: arr(cluster.live_nodes).map(str), aliases: obj(cluster.aliases) };
		}

		/** Replicas that are not active, and nodes they live on that are not live. */
		function replicaHealth(collections: Json, liveNodes: string[]): { down: string[]; recovering: string[]; nodes: Set<string>; rows: (string | number | null)[][] } {
			const down: string[] = [];
			const recovering: string[] = [];
			const nodes = new Set<string>();
			const rows: (string | number | null)[][] = [];
			for (const [name, c] of Object.entries(collections))
				for (const [shard, s] of Object.entries(obj(obj(c).shards)))
					for (const [replica, r] of Object.entries(obj(obj(s).replicas))) {
						const rep = obj(r);
						const node = str(rep.node_name);
						const live = liveNodes.includes(node);
						const state = live ? str(rep.state) : 'down';
						if (!live) nodes.add(node);
						if (state === 'recovering') recovering.push(`${name}/${shard}/${replica}`);
						else if (state !== 'active') down.push(`${name}/${shard}/${replica}`);
						rows.push([name, shard, replica, node, state, rep.leader === 'true' || rep.leader === true ? 'yes' : '', str(rep.type)]);
					}
			return { down, recovering, nodes, rows };
		}

		async function overview(): Promise<SearchAdminResponse> {
			const [system, cores, cluster] = await Promise.all([json<Json>('admin/info/system?wt=json'), cloud ? Promise.resolve(null) : coreStatus(), cloud ? clusterStatus() : Promise.resolve(null)]);
			const jvm = obj(system.jvm);
			const raw = obj(obj(jvm.memory).raw);
			const heapUsed = num(raw.used);
			const heapMax = num(raw.max);
			const sys = obj(system.system);
			const metrics: SearchMetric[] = [
				{ id: 'version', value: version, unit: 'text' },
				{ id: 'mode', value: cloud ? 'SolrCloud' : 'standalone', unit: 'text' },
				...(heapMax ? [{ id: 'heap', value: heapUsed, unit: 'bytes' as const, max: heapMax }] : []),
				...(obj(jvm.jmx).upTimeMS !== undefined ? [{ id: 'uptime', value: Math.round(num(obj(jvm.jmx).upTimeMS) / 1000), unit: 'seconds' as const }] : []),
				...(sys.systemLoadAverage !== undefined ? [{ id: 'load', value: Number(sys.systemLoadAverage).toFixed(2), unit: 'text' as const }] : []),
				...(str(jvm.version) ? [{ id: 'jvm', value: `${str(jvm.name).replace(/^OpenJDK /, '')} ${str(jvm.version).split(' ')[0]}`, unit: 'text' as const }] : []),
			];
			const attention: SearchAttention[] = [];
			if (heapMax && heapUsed / heapMax > 0.9) attention.push({ kind: 'heapFull', tone: 'warn', n: heapUsed / heapMax });
			const tables: SearchTable[] = [];
			if (cores) {
				const list = Object.entries(cores).filter(([name]) => matches(name));
				metrics.push({ id: 'cores', value: list.length, unit: 'count' }, { id: 'documents', value: list.reduce((s, [, c]) => s + num(obj(obj(c).index).numDocs), 0), unit: 'count' });
				tables.push({
					id: 'cores',
					columns: ['name', 'documents', 'deleted', 'size', 'segments', 'current', 'lastModified'],
					numeric: ['documents', 'deleted', 'size', 'segments'],
					rows: list.map(([name, c]) => {
						const i = obj(obj(c).index);
						return [name, num(i.numDocs), num(i.deletedDocs), num(i.sizeInBytes), num(i.segmentCount), i.current === false ? 'no' : 'yes', str(i.lastModified).slice(0, 19).replace('T', ' ') || null];
					}),
				});
			}
			if (cluster) {
				const health = replicaHealth(cluster.collections, cluster.liveNodes);
				metrics.push({ id: 'collections', value: Object.keys(cluster.collections).length, unit: 'count' }, { id: 'liveNodes', value: cluster.liveNodes.length, unit: 'count' });
				if (health.nodes.size) attention.push({ kind: 'downNodes', tone: 'danger', n: health.nodes.size, detail: [...health.nodes].join(', ') });
				if (health.down.length) attention.push({ kind: 'downReplicas', tone: 'danger', n: health.down.length, detail: health.down.slice(0, 3).join(', ') });
				if (health.recovering.length) attention.push({ kind: 'recovering', tone: 'warn', n: health.recovering.length, detail: health.recovering.slice(0, 3).join(', ') });
				tables.push(
					{
						id: 'collections',
						columns: ['name', 'shards', 'replicas', 'health', 'config'],
						numeric: ['shards', 'replicas'],
						rows: Object.entries(cluster.collections)
							.filter(([name]) => matches(name))
							.map(([name, c]) => [
								name,
								Object.keys(obj(obj(c).shards)).length,
								Object.values(obj(obj(c).shards)).reduce((s: number, sh) => s + Object.keys(obj(obj(sh).replicas)).length, 0),
								str(obj(c).health) || null,
								str(obj(c).configName),
							]),
					},
					{ id: 'replicas', columns: ['collection', 'shard', 'replica', 'node', 'state', 'leader', 'type'], numeric: [], rows: health.rows },
					{ id: 'liveNodes', columns: ['node'], numeric: [], rows: cluster.liveNodes.map(n => [n]) },
				);
			}
			return { op: 'overview', overview: { metrics, attention, tables } };
		}

		const FIELD_TEMPLATE = pretty({ name: 'new_field', type: 'string', indexed: true, stored: true, multiValued: false, docValues: true });

		async function resources(table: string): Promise<SearchResourceGroup[]> {
			schemaCache.delete(table);
			const [{ fields, key }, copyFields, params] = await Promise.all([
				schemaOf(table),
				json<Json>(`${enc(table)}/schema/copyfields?wt=json`).catch(() => ({}) as Json),
				json<Json>(`${enc(table)}/config/params?wt=json`).catch(() => ({}) as Json),
			]);
			const writable = !connection.readOnly;
			const groups: SearchResourceGroup[] = [
				{
					id: 'fields',
					writable,
					creatable: writable,
					deletable: writable,
					template: FIELD_TEMPLATE,
					items: fields.map(f => ({
						id: f.name,
						json: pretty(f),
						summary: `${f.type}${f.multiValued ? ', multi' : ''}${f.name === key ? ', unique key' : ''}${f.indexed === false ? ', not indexed' : ''}${f.stored === false ? ', not stored' : ''}`,
					})),
				},
				{
					id: 'copyFields',
					writable: false,
					creatable: false,
					deletable: false,
					items: arr(copyFields.copyFields)
						.map(obj)
						.map(c => ({ id: `${str(c.source)} → ${str(c.dest)}`, json: pretty(c) })),
				},
			];
			const paramSets = obj(obj(params.response).params);
			if (Object.keys(paramSets).length)
				groups.push({
					id: 'params',
					writable: false,
					creatable: false,
					deletable: false,
					items: Object.entries(paramSets).map(([name, p]) => ({
						id: name,
						json: pretty(p),
						summary: Object.keys(obj(p))
							.filter(k => k !== '' && k !== 'v')
							.join(', '),
					})),
				});
			return groups;
		}

		async function schemaCommand(table: string, command: Json): Promise<void> {
			const reply = await call(`${enc(table)}/schema?wt=json`, 'POST', command);
			const o = obj(reply.json);
			const errors = arr(o.errors ?? obj(o.error).details);
			if (reply.status < 200 || reply.status >= 300 || errors.length) {
				const first = obj(errors[0]);
				throw new Error(arr(first.errorMessages).map(str).join(' ') || replyError(reply, LABEL));
			}
			schemaCache.delete(table);
		}

		async function admin(request: SearchAdminRequest): Promise<SearchAdminResponse> {
			switch (request.op) {
				case 'overview':
					return overview();
				case 'resources':
					return { op: 'resources', groups: await resources(request.table) };
				case 'saveResource': {
					if (request.group !== 'fields') throw new Error('This can not be changed here');
					let field: Json;
					try {
						field = obj(JSON.parse(request.json));
					} catch (err) {
						throw new Error(`Not valid JSON: ${(err as Error).message}`);
					}
					if (!str(field.name)) throw new Error('A field needs a "name"');
					if (request.id && request.id !== field.name) throw new Error('A field can not be renamed. Add a new one instead.');
					await schemaCommand(request.table, { [request.id ? 'replace-field' : 'add-field']: field });
					return { op: 'done', ...(request.id ? { message: 'Documents indexed before keep their old indexing until they are indexed again.' } : {}) };
				}
				case 'deleteResource':
					if (request.group !== 'fields') throw new Error('This can not be deleted here');
					await schemaCommand(request.table, { 'delete-field': { name: request.id } });
					return { op: 'done' };
			}
		}

		const backend: RestBackend = {
			serverVersion: `${LABEL} ${version}${cloud ? ' (SolrCloud)' : ''}`,
			async tables() {
				if (!cloud) {
					const cores = await coreStatus();
					const tables: RestTable[] = Object.entries(cores)
						.filter(([name]) => matches(name))
						.map(([name, c]) => ({ schema: SCHEMA, name, kind: 'table', rows: num(obj(obj(c).index).numDocs), bytes: num(obj(obj(c).index).sizeInBytes) }));
					return { schemas: [SCHEMA], tables };
				}
				const { collections, aliases, liveNodes } = await clusterStatus();
				const health = replicaHealth(collections, liveNodes);
				const tables: RestTable[] = Object.keys(collections)
					.filter(matches)
					.map(name => ({ schema: SCHEMA, name, kind: 'table', rows: 0, bytes: 0, ...(health.down.some(d => d.startsWith(`${name}/`)) ? { note: 'replicas down' } : {}) }));
				for (const [name, target] of Object.entries(aliases)) if (matches(name)) tables.push({ schema: SCHEMA, name, kind: 'view', rows: 0, bytes: 0, note: `→ ${str(target)}` });
				return { schemas: [SCHEMA], tables };
			},
			shape,
			select: selectRows,
			count,
			deleteWhere,
			async drop(table: string) {
				if (cloud) await json(`admin/collections?action=DELETE&name=${enc(table)}&wt=json`);
				else await json(`admin/cores?action=UNLOAD&core=${enc(table)}&deleteIndex=true&deleteDataDir=true&deleteInstanceDir=true&wt=json`);
				schemaCache.delete(table);
			},
			request,
			edits,
			async details(table: string) {
				const { fields, key } = await schemaOf(table);
				const status = cloud ? null : obj((await coreStatus())[table]);
				const head = cloud
					? `GET admin/collections?action=CREATE&name=${table}&numShards=1&replicationFactor=1`
					: `GET admin/cores?action=CREATE&name=${table}&instanceDir=${str(status?.instanceDir).replace(/\/$/, '').split('/').at(-1) || table}`;
				const own = fields.filter(f => !f.name.startsWith('_') || f.name === '_text_');
				return [head, `POST ${table}/schema\n${pretty({ 'add-field': own.filter(f => f.name !== key) })}`].join('\n\n');
			},
			admin,
			async ping() {
				const reply = await call('admin/info/system?wt=json', 'GET', undefined, { timeoutMs: CONNECT_TIMEOUT_MS });
				if (reply.status >= 500 || reply.status === 401) throw new Error(replyError(reply, LABEL));
			},
			cancel: () => api.cancel(),
			close: () => api.close(),
		};
		return restSession(connection, backend);
	},
};
