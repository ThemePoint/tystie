import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { fromIni, fromNodeProviderChain } from '@aws-sdk/credential-providers';
import type { ActivitySession, CellValue, ColumnInfo, Connection, QueryResult, SchemaInfo, TableChanges, TableDetails, TableInfo, TableShape } from '../../shared/ipc';
import { encodeBody, isNdjsonPath, parseSearchStatement } from '../../shared/searchRequests';
import { isReadStatement } from '../../shared/sqlStatements';
import type { TableFilter } from '../../shared/sqlNames';
import { signV4, type AwsCredentials } from './awsSigV4';
import { flatten, mappedFields, orderByToSort, setPath, typedValue, valueAt, whereToQuery, type Json, type MappedField } from './opensearchDsl';
import { listSecurity, securityDefinition } from './opensearchUsers';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, toCell, type Driver, type DriverSession, type Endpoint, type NativeTables } from './types';
import { nodeTls, tlsOf } from './tls';

/**
 * OpenSearch and Elasticsearch over their REST API (node http/https with a keep-alive agent, no SDK).
 * `GET /` tells which one it is and its version, and the few places that differ follow from that:
 * SQL (`_plugins/_sql` vs `_sql?format=json`), API keys (Elasticsearch only), AWS SigV4 (Amazon
 * OpenSearch Service and Serverless, where `GET /` and the cluster APIs may be missing).
 *
 * Indices are tables (hidden ones, starting with a dot, in a schema "system"), aliases and data
 * streams views. The console runs Dev Tools requests and SQL; responses become rows (hits, _cat
 * lists, aggregations as a table, SQL results). Edits in the data view are one _bulk request.
 */

/** The schema hidden and system indices (`.kibana`, `.ds-…`, `.opendistro…`) are listed in. */
const SYSTEM_SCHEMA = 'system';
/** Indices whose mapping is read at most for the column catalog and the diagram. */
const MAX_CATALOG = 100;
/** Columns kept at most from documents without a mapping (the console). */
const MAX_COLUMNS = 300;
/** Bulk lines at most in one save. */
const MAX_BULK = 1000;
/** from + size of a search is capped by the index (index.max_result_window, 10 000 by default). */
const RESULT_WINDOW = 10_000;

const flag = (value: string | undefined): boolean | undefined => (value === undefined || value === '' ? undefined : /^(1|true|yes|on)$/i.test(value));
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? n : 0;
};
const enc = encodeURIComponent;

interface Flavor {
	product: 'opensearch' | 'elasticsearch';
	version: string;
	major: number;
	/** OpenSearch Serverless (aoss) or Elasticsearch Serverless: no cluster, node or _cat APIs. */
	serverless: boolean;
	cluster: string;
}

interface Reply {
	status: number;
	json: unknown;
	text: string;
	contentType: string;
}

/** The server's error as a sentence: type and reason, with the cause when there is one. */
function errorText(json: unknown, status: number): string {
	const e = obj(obj(json).error);
	if (typeof obj(json).error === 'string') return str(obj(json).error);
	const root = obj(arr(e.root_cause)[0]);
	const reason = str(e.reason) || str(root.reason);
	const cause = str(obj(e.caused_by).reason);
	const details = str(e.details);
	const type = str(e.type) || str(root.type);
	const text = [type && reason ? `${type}: ${reason}` : reason || type, cause && cause !== reason ? `(${cause})` : '', details && details !== reason && !details.includes(reason) ? `– ${details.split('\n')[0]}` : ''].filter(Boolean).join(' ');
	return text || str(obj(json).message) || `HTTP ${status}`;
}

class SearchApi {
	readonly base: URL;
	private readonly agent: http.Agent;
	private readonly headers: () => Promise<Record<string, string>>;
	private readonly sign?: (method: string, url: URL, headers: Record<string, string>, body?: Buffer) => Promise<Record<string, string>>;
	/** Requests of the console, stopped by cancel(). */
	readonly running: Set<http.ClientRequest> = new Set();
	readonly aws: boolean;
	readonly service: 'es' | 'aoss';

	constructor(connection: Connection, endpoint: Endpoint, tls: boolean) {
		const host = (endpoint.host ?? connection.host ?? '127.0.0.1').trim();
		const port = endpoint.port ?? connection.port ?? 9200;
		const prefix = (param(connection, 'pathPrefix') ?? '').replace(/^\/*/, '/').replace(/\/+$/, '');
		this.base = new URL(`${tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${port}${prefix}/`);
		const own = tlsOf(endpoint);
		const caFile = own ? undefined : param(connection, 'tlsCaFile');
		let ca: Buffer | undefined;
		if (caFile) {
			try {
				ca = readFileSync(caFile);
			} catch (err) {
				throw new Error(`Can't read the CA file ${caFile}: ${(err as Error).message}`);
			}
		}
		const verify = !flag(param(connection, 'tlsInsecure'));
		this.agent = tls ? new https.Agent({ keepAlive: true, timeout: 60_000, ...(own ? nodeTls(own, endpoint.servername) : { rejectUnauthorized: verify, ...(ca ? { ca } : {}) }) }) : new http.Agent({ keepAlive: true, timeout: 60_000 });
		this.service = /\.aoss\.amazonaws\.com$/i.test(host) || param(connection, 'service') === 'aoss' ? 'aoss' : 'es';
		this.aws = connection.auth === 'aws-iam';
		const user = endpoint.user ?? connection.user ?? '';
		const secret = endpoint.password ?? '';
		if (connection.auth === 'password') {
			// An empty user means the password field holds an API key (Elasticsearch): encoded already, or `id:key`.
			const value = user ? `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}` : `ApiKey ${/^[^:\s]+:[^:\s]+$/.test(secret.trim()) ? Buffer.from(secret.trim()).toString('base64') : secret.trim()}`;
			this.headers = async () => ({ authorization: value });
		} else this.headers = async () => ({});
		if (this.aws) {
			const region = param(connection, 'region') || /\.([a-z]{2}(?:-gov)?-[a-z]+-\d)\.(?:es|aoss)\.amazonaws\.com$/i.exec(host)?.[1] || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
			if (!region) throw new Error('AWS SigV4 needs the region: enter it in the Region field (e.g. eu-central-1)');
			const profile = param(connection, 'profile');
			const provider = profile ? fromIni({ profile }) : fromNodeProviderChain();
			let cached: { credentials: AwsCredentials; until: number } | undefined;
			const credentials = async (): Promise<AwsCredentials> => {
				if (cached && Date.now() < cached.until) return cached.credentials;
				const c = await provider();
				cached = { credentials: c, until: c.expiration ? c.expiration.getTime() - 60_000 : Date.now() + 10 * 60_000 };
				return c;
			};
			this.sign = async (method, url, headers, body) => signV4({ method, url, headers, body }, region, this.service, await credentials());
		}
	}

	async request(method: string, path: string, body?: string, options: { console?: boolean; timeout?: number } = {}, retried: boolean = false): Promise<Reply> {
		const url = new URL(path.replace(/^\/+/, ''), this.base);
		const data = body === undefined ? undefined : Buffer.from(body);
		const lib = url.protocol === 'https:' ? https : http;
		let headers: Record<string, string> = {
			accept: 'application/json',
			...(data ? { 'content-type': isNdjsonPath(path) ? 'application/x-ndjson' : 'application/json' } : {}),
			...(await this.headers()),
		};
		if (this.sign) headers = await this.sign(method, url, headers, data);
		if (data) headers['content-length'] = String(data.length);
		return new Promise<Reply>((resolve, reject) => {
			const req = lib.request(url, { method, agent: this.agent, timeout: options.timeout ?? (options.console ? 300_000 : 60_000), headers }, res => {
				const chunks: Buffer[] = [];
				res.on('data', (c: Buffer) => chunks.push(c));
				res.on('end', () => {
					this.running.delete(req);
					const text = Buffer.concat(chunks).toString('utf8');
					let json: unknown = undefined;
					try {
						json = text ? JSON.parse(text) : undefined;
					} catch {
						json = undefined;
					}
					resolve({ status: res.statusCode ?? 0, json, text, contentType: str(res.headers['content-type']) });
				});
				res.on('error', err => {
					this.running.delete(req);
					reject(err);
				});
			});
			if (options.console) this.running.add(req);
			req.on('timeout', () => req.destroy(new Error('The server did not answer in time')));
			req.on('error', (err: NodeJS.ErrnoException) => {
				this.running.delete(req);
				// A kept-alive socket the server closed while idle: the request never reached it, so it goes once more.
				if (req.reusedSocket && err.code === 'ECONNRESET' && !retried) return resolve(this.request(method, path, body, options, true));
				reject(friendlyError(err, url.protocol === 'https:'));
			});
			req.end(data);
		});
	}

	/** A request that must succeed: its JSON, or the server's error as a message. */
	async json<T = Json>(method: string, path: string, body?: unknown): Promise<T> {
		const reply = await this.request(method, path, body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
		if (reply.status >= 200 && reply.status < 300) return reply.json as T;
		throw new Error(statusError(reply, this.aws));
	}

	close(): void {
		for (const req of this.running) req.destroy();
		this.agent.destroy();
	}
}

function statusError(reply: Reply, aws: boolean): string {
	const text = reply.json !== undefined ? errorText(reply.json, reply.status) : reply.text.trim().slice(0, 300) || `HTTP ${reply.status}`;
	if (reply.status === 401) return aws ? `Not signed in to AWS: ${text}` : 'Login failed: check user and password (or the API key)';
	if (reply.status === 403) return `Permission denied: ${text}`;
	return text;
}

function friendlyError(err: NodeJS.ErrnoException, tls: boolean): Error {
	const code = err.code ?? '';
	if (/SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|CERT_UNTRUSTED/.test(code)) return new Error("The server's TLS certificate is not trusted (self-signed?). Choose its CA file in the SSL/TLS tab, or the mode require to skip the check.");
	if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return new Error(`The TLS certificate is for another host name (${err.message}). Use the mode verify-ca in the SSL/TLS tab to check only the CA.`);
	if (tls && /wrong version number|EPROTO|packet length too long/i.test(`${code} ${err.message}`)) return new Error('The server speaks plain HTTP on this port. Choose the mode disable in the SSL/TLS tab');
	if (!tls && (code === 'ECONNRESET' || /socket hang up/i.test(err.message))) return new Error('The server closed the connection. It may expect HTTPS, so choose an SSL/TLS mode other than disable.');
	if (/^HPE_/.test(code)) return new Error('No HTTP answer: is this the REST port (usually 9200), not the transport port (9300)?');
	return err;
}

/** Without tls=… in the URL: plain HTTP if the server answers it (asked without credentials), else HTTPS. */
async function speaksHttp(host: string, port: number): Promise<boolean> {
	return new Promise<boolean>(resolve => {
		const req = http.request({ host, port, path: '/', method: 'HEAD', timeout: 4000 }, res => {
			res.resume();
			resolve(true);
		});
		req.on('timeout', () => req.destroy(new Error('timeout')));
		req.on('error', (err: NodeJS.ErrnoException) => resolve(err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.code === 'EHOSTUNREACH'));
		req.end();
	});
}

async function detect(api: SearchApi): Promise<Flavor> {
	if (api.aws && api.service === 'aoss') return { product: 'opensearch', version: 'Serverless', major: 2, serverless: true, cluster: 'serverless' };
	const reply = await api.request('GET', '');
	if (reply.status < 200 || reply.status >= 300) throw new Error(statusError(reply, api.aws));
	const root = obj(reply.json);
	const version = obj(root.version);
	const number = str(version.number);
	if (!number) throw new Error('This does not look like OpenSearch or Elasticsearch (GET / gave no version)');
	const product = str(version.distribution) === 'opensearch' ? 'opensearch' : 'elasticsearch';
	return { product, version: number, major: Number(number.split('.')[0]) || 0, serverless: str(version.build_flavor) === 'serverless', cluster: str(root.cluster_name) || 'cluster' };
}

// ---------------------------------------------------------------- responses as rows

interface Grid {
	columns: string[];
	rows: unknown[][];
	truncated?: boolean;
	affected?: number;
	notices?: string[];
}

/** Hits as rows: _index, _id, _score (when scored), the flattened _source fields, then the whole _source. */
function hitsGrid(hits: unknown[], fields?: MappedField[]): Grid {
	const docs = hits.map(obj);
	const scored = docs.some(h => typeof h._score === 'number');
	const columns = ['_index', '_id', ...(scored ? ['_score'] : [])];
	const extra: string[] = [];
	const values = docs.map(h => {
		const flat = new Map<string, unknown>();
		if (fields) for (const f of fields) flat.set(f.path, valueAt(h._source, f.path));
		else flatten(h._source, '', flat);
		for (const [k, v] of Object.entries(obj(h.fields))) flat.set(`fields.${k}`, Array.isArray(v) && v.length === 1 ? v[0] : v);
		if (h.highlight) flat.set('_highlight', h.highlight);
		for (const key of flat.keys()) if (!extra.includes(key) && extra.length < MAX_COLUMNS && key) extra.push(key);
		return flat;
	});
	const mapped = fields ? fields.map(f => f.path) : [];
	const all = [...columns, ...mapped, ...extra.filter(k => !mapped.includes(k)), '_source'];
	return {
		columns: all,
		rows: docs.map((h, i) =>
			all.map(c => {
				if (c === '_index' || c === '_id' || c === '_score') return h[c];
				if (c === '_source') return h._source;
				return values[i].get(c);
			}),
		),
	};
}

/** Aggregations as a table: one row per bucket (sub-buckets multiply them), metrics as columns. */
function aggregationGrid(aggs: Json): Grid {
	const rows: Map<string, unknown>[] = [];
	const metricsOf = (node: Json, into: Map<string, unknown>, prefix: string): [string, Json][] => {
		const buckets: [string, Json][] = [];
		for (const [name, raw] of Object.entries(node)) {
			const agg = obj(raw);
			if (['key', 'key_as_string', 'doc_count', 'from', 'to', 'from_as_string', 'to_as_string', 'meta'].includes(name) || !raw || typeof raw !== 'object') continue;
			const label = prefix ? `${prefix}.${name}` : name;
			if ('buckets' in agg) buckets.push([label, agg]);
			else if ('value' in agg) into.set(label, agg.value_as_string ?? agg.value);
			else if ('doc_count' in agg && Object.keys(agg).some(k => obj(agg[k]).buckets || 'value' in obj(agg[k]))) {
				// Single-bucket aggregations (filter, nested, global): their count, then what is inside.
				into.set(`${label}.doc_count`, agg.doc_count);
				buckets.push(...metricsOf(agg, into, label));
			} else if ('values' in agg && agg.values && typeof agg.values === 'object') {
				for (const [k, v] of Object.entries(obj(agg.values))) into.set(`${label}.${k}`, v);
			} else if ('hits' in agg)
				into.set(
					label,
					arr(obj(agg.hits).hits).map(h => obj(h)._source),
				);
			else for (const [k, v] of Object.entries(agg)) into.set(`${label}.${k}`, v);
		}
		return buckets;
	};
	const expand = (node: Json, base: Map<string, unknown>): void => {
		const own = new Map(base);
		const buckets = metricsOf(node, own, '');
		if (!buckets.length) return void rows.push(own);
		for (const [name, agg] of buckets) {
			const list = Array.isArray(agg.buckets) ? agg.buckets.map(obj) : Object.entries(obj(agg.buckets)).map(([key, b]): Json => ({ key, ...obj(b) }));
			if (!list.length) rows.push(new Map(own));
			for (const b of list) {
				const row = new Map(own);
				row.set(name, b.key_as_string ?? b.key ?? [b.from_as_string ?? b.from, b.to_as_string ?? b.to].filter(x => x !== undefined).join(' – '));
				row.set(`${name}.doc_count`, b.doc_count);
				expand(b, row);
			}
		}
	};
	expand(aggs, new Map());
	const columns: string[] = [];
	for (const row of rows) for (const k of row.keys()) if (!columns.includes(k)) columns.push(k);
	return { columns, rows: rows.map(r => columns.map(c => r.get(c))) };
}

/** A list of objects (_cat, _bulk items, …) as rows, columns in first-seen order. */
function listGrid(items: unknown[]): Grid {
	const flat = items.map(item => {
		const m = new Map<string, unknown>();
		if (item && typeof item === 'object' && !Array.isArray(item)) for (const [k, v] of Object.entries(item as Json)) m.set(k, v);
		else m.set('value', item);
		return m;
	});
	const columns: string[] = [];
	for (const m of flat) for (const k of m.keys()) if (!columns.includes(k) && columns.length < MAX_COLUMNS) columns.push(k);
	return { columns, rows: flat.map(m => columns.map(c => m.get(c))) };
}

/** Whatever a request answered, as a grid. */
function replyGrid(json: unknown, path: string, maxRows: number): Grid {
	if (Array.isArray(json)) return listGrid(json);
	const o = obj(json);
	// SQL: OpenSearch (jdbc format) and Elasticsearch.
	if (Array.isArray(o.schema) && Array.isArray(o.datarows)) return { columns: o.schema.map(c => str(obj(c).alias) || str(obj(c).name)), rows: o.datarows.map(arr) };
	if (Array.isArray(o.columns) && Array.isArray(o.rows)) return { columns: o.columns.map(c => str(obj(c).name)), rows: o.rows.map(arr) };
	// ES|QL.
	if (Array.isArray(o.columns) && Array.isArray(o.values)) return { columns: o.columns.map(c => str(obj(c).name)), rows: o.values.map(arr) };
	if (o.hits && typeof o.hits === 'object') {
		const hits = arr(obj(o.hits).hits);
		const total = obj(obj(o.hits).total);
		const totalValue = typeof obj(o.hits).total === 'number' ? Number(obj(o.hits).total) : num(total.value);
		const aggs = o.aggregations && typeof o.aggregations === 'object' ? (o.aggregations as Json) : undefined;
		if (aggs && hits.length === 0) return { ...aggregationGrid(aggs), notices: totalValue ? [`${totalValue.toLocaleString('en')}${total.relation === 'gte' ? '+' : ''} matching documents`] : [] };
		const grid = hitsGrid(hits);
		const notices = [`${hits.length.toLocaleString('en')} of ${totalValue.toLocaleString('en')}${total.relation === 'gte' ? '+' : ''} hits`];
		if (aggs) notices.push('The response has aggregations too. Send "size": 0 to see them as the table.');
		if (o.timed_out) notices.push('The search timed out: the hits are partial.');
		const failed = num(obj(o._shards).failed);
		if (failed) notices.push(`${failed} shard${failed === 1 ? '' : 's'} failed: ${errorText({ error: obj(arr(obj(o._shards).failures)[0]).reason }, 500)}`);
		return { ...grid, truncated: hits.length < totalValue && hits.length >= maxRows, notices };
	}
	if (Array.isArray(o.responses)) {
		// _msearch: the hits of every search, each with its number.
		const parts = o.responses.map((r, i) => ({ i, grid: obj(r).error ? { columns: ['error'], rows: [[errorText(r, 500)]] } : hitsGrid(arr(obj(obj(r).hits).hits)) }));
		const columns = ['search', ...new Set(parts.flatMap(p => p.grid.columns))];
		return { columns, rows: parts.flatMap(p => p.grid.rows.map(row => columns.map(c => (c === 'search' ? p.i + 1 : row[p.grid.columns.indexOf(c)])))) };
	}
	if (Array.isArray(o.items) && 'errors' in o) {
		// _bulk: one row per action.
		const rows = o.items.map(item => {
			const [action, r] = Object.entries(obj(item))[0] ?? ['', {}];
			const x = obj(r);
			return { action, _index: x._index, _id: x._id, status: x.status, result: x.result, error: x.error ? errorText({ error: x.error }, num(x.status)) : null };
		});
		return { ...listGrid(rows), affected: rows.filter(r => !r.error).length };
	}
	if ('_source' in o && '_id' in o) return hitsGrid([o]);
	if (typeof o.count === 'number' && Object.keys(o).every(k => k === 'count' || k === '_shards' || k === 'terminated_early')) return { columns: ['count'], rows: [[o.count]] };
	if (/(^|\/)_mapping(\/|\?|$)/.test(path) && Object.values(o).every(v => obj(v).mappings)) {
		const rows: unknown[][] = [];
		for (const [index, v] of Object.entries(o)) {
			const properties = obj(obj(v).mappings).properties;
			for (const f of mappedFields(properties)) rows.push([index, f.path, f.type, f.keyword ?? null]);
		}
		return { columns: ['index', 'field', 'type', 'keyword'], rows };
	}
	const values = Object.values(o);
	// One object per key (_settings, _alias, nodes): a row each.
	if (values.length > 0 && values.every(v => v && typeof v === 'object' && !Array.isArray(v))) {
		const grid = listGrid(values);
		return { columns: ['name', ...grid.columns], rows: Object.keys(o).map((k, i) => [k, ...grid.rows[i]]) };
	}
	const affected = ['created', 'updated', 'deleted'].includes(str(o.result)) ? 1 : typeof o.deleted === 'number' || typeof o.updated === 'number' ? num(o.deleted) + num(o.updated) + num(o.created) : undefined;
	return { ...listGrid([o]), affected };
}

const asResult = (grid: Grid, started: number, maxRows: number): QueryResult => ({
	columns: grid.columns,
	rows: grid.rows.slice(0, maxRows).map(r => r.map(toCell)),
	truncated: !!grid.truncated || grid.rows.length > maxRows,
	durationMs: Date.now() - started,
	...(grid.affected !== undefined ? { affected: grid.affected } : {}),
	...(grid.notices?.length ? { notices: grid.notices } : {}),
});

// ---------------------------------------------------------------- the driver

interface Index {
	fields: MappedField[];
	/** The mapping and settings as read (for the structure view). */
	mapping: Json;
	at: number;
}

export const opensearchDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = (endpoint.host ?? connection.host ?? '127.0.0.1').trim();
		const port = endpoint.port ?? connection.port ?? 9200;
		const own = tlsOf(endpoint);
		const explicit = own ? own.mode !== 'disable' : flag(param(connection, 'tls'));
		const tls = explicit ?? (connection.auth === 'aws-iam' || port === 443 || /amazonaws\.com$|elastic-cloud\.com$|\.cloud\.es\.io$/i.test(host) || !(await speaksHttp(host, port)));
		const api = new SearchApi(connection, endpoint, tls);
		let flavor: Flavor;
		try {
			flavor = await detect(api);
		} catch (err) {
			api.close();
			throw err;
		}
		const os = flavor.product === 'opensearch';
		const readOnly = !!connection.readOnly;
		const pattern = connection.database?.trim() || '*';
		const label = os ? 'OpenSearch' : 'Elasticsearch';

		const cache = new Map<string, Index>();
		async function indexOf(name: string): Promise<Index> {
			const hit = cache.get(name);
			if (hit && Date.now() - hit.at < 30_000) return hit;
			const mapping = await api.json<Json>('GET', `${enc(name)}/_mapping?expand_wildcards=all`);
			// An alias or data stream answers with its indices: their fields together, the first one wins.
			const fields: MappedField[] = [];
			for (const m of Object.values(mapping)) for (const f of mappedFields(obj(obj(m).mappings).properties)) if (!fields.some(x => x.path === f.path)) fields.push(f);
			const index = { fields, mapping, at: Date.now() };
			cache.set(name, index);
			return index;
		}

		/** A search body for the data view: its filter, sort and page. */
		async function searchBody(name: string, filter: TableFilter, size: number, from: number): Promise<{ body: Json; fields: MappedField[]; scored: boolean }> {
			if (from + size > RESULT_WINDOW) throw new Error(`${label} pages up to ${RESULT_WINDOW.toLocaleString('en')} documents (index.max_result_window). Narrow the filter or sort the other way.`);
			const { fields } = await indexOf(name);
			const { query, scored } = whereToQuery(filter.where, fields);
			const sort = orderByToSort(filter.orderBy, fields);
			return { body: { query, from, size, track_total_hits: false, ...(sort ? { sort } : scored ? {} : { sort: ['_doc'] }) }, fields, scored };
		}

		const viewNames = new Set<string>();

		async function listSchemas(): Promise<SchemaInfo[]> {
			const p = enc(pattern);
			const [indices, aliases, streams, counts] = await Promise.all([
				api.json<unknown[]>('GET', `_cat/indices/${p}?format=json&h=index,status,docs.count,store.size&bytes=b&expand_wildcards=all`),
				api.json<unknown[]>('GET', `_cat/aliases/${p}?format=json&h=alias,index,filter&expand_wildcards=all`).catch(() => [] as unknown[]),
				api.json<Json>('GET', `_data_stream/${p}`).catch(() => ({}) as Json),
				// Top-level documents per index (_cat counts nested ones as documents of their own).
				api
					.json<Json>('POST', `${p}/_search?expand_wildcards=open,hidden&ignore_unavailable=true&allow_no_indices=true`, { size: 0, track_total_hits: false, aggs: { i: { terms: { field: '_index', size: 10_000 } } } })
					.then(r => new Map(arr(obj(obj(r.aggregations).i).buckets).map(b => [str(obj(b).key), num(obj(b).doc_count)])))
					.catch(() => null),
			]);
			const sizes = new Map<string, { rows: number; bytes: number }>();
			const main: TableInfo[] = [];
			const system: TableInfo[] = [];
			for (const raw of indices) {
				const x = obj(raw);
				const name = str(x.index);
				if (!name) continue;
				const rows = counts?.get(name) ?? num(x['docs.count']);
				const bytes = num(x['store.size']);
				sizes.set(name, { rows, bytes });
				(name.startsWith('.') ? system : main).push({ name, kind: 'table', rowEstimate: rows, sizeBytes: bytes, ...(str(x.status) === 'close' ? { note: 'closed' } : {}) });
			}
			viewNames.clear();
			const aliasMap = new Map<string, { indices: string[]; filtered: boolean }>();
			for (const raw of aliases) {
				const x = obj(raw);
				const a = aliasMap.get(str(x.alias)) ?? { indices: [], filtered: false };
				a.indices.push(str(x.index));
				a.filtered ||= str(x.filter) !== '-' && str(x.filter) !== '';
				aliasMap.set(str(x.alias), a);
			}
			for (const [name, a] of aliasMap) {
				const total = a.indices.reduce((sum, i) => ({ rows: sum.rows + (sizes.get(i)?.rows ?? 0), bytes: sum.bytes + (sizes.get(i)?.bytes ?? 0) }), { rows: 0, bytes: 0 });
				viewNames.add(name);
				(name.startsWith('.') ? system : main).push({ name, kind: 'view', rowEstimate: a.filtered ? 0 : total.rows, sizeBytes: 0, note: a.filtered ? 'filtered alias' : 'alias' });
			}
			for (const raw of arr(streams.data_streams)) {
				const x = obj(raw);
				const name = str(x.name);
				const backing = arr(x.indices).map(i => str(obj(i).index_name));
				const total = backing.reduce((sum, i) => ({ rows: sum.rows + (sizes.get(i)?.rows ?? 0), bytes: sum.bytes + (sizes.get(i)?.bytes ?? 0) }), { rows: 0, bytes: 0 });
				viewNames.add(name);
				(name.startsWith('.') || x.hidden === true ? system : main).push({ name, kind: 'view', rowEstimate: total.rows, sizeBytes: total.bytes, note: 'data stream' });
			}
			const sort = (list: TableInfo[]): TableInfo[] => list.sort((a, b) => a.name.localeCompare(b.name));
			return [{ name: flavor.cluster, tables: sort(main) }, ...(system.length ? [{ name: SYSTEM_SCHEMA, tables: sort(system) }] : [])];
		}

		/** One page of documents of an index (the data view), with the mapping's fields as columns. */
		async function rows(_schema: string, name: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
			const started = Date.now();
			const { body, fields } = await searchBody(name, filter, limit + 1, offset);
			const reply = await api.json<Json>('POST', `${enc(name)}/_search?expand_wildcards=all`, body);
			const hits = arr(obj(reply.hits).hits);
			const grid = hitsGrid(hits.slice(0, limit), fields);
			// _id first: the data view's key.
			const order = ['_id', ...grid.columns.filter(c => c !== '_id')];
			return { columns: order, rows: grid.rows.map(r => order.map(c => toCell(r[grid.columns.indexOf(c)]))), truncated: hits.length > limit, durationMs: Date.now() - started };
		}

		async function count(_schema: string, name: string, filter: TableFilter): Promise<number> {
			const { fields } = await indexOf(name);
			const { query } = whereToQuery(filter.where, fields);
			return num((await api.json<Json>('POST', `${enc(name)}/_count?expand_wildcards=all`, { query })).count);
		}

		/**
		 * Elasticsearch SQL quotes names in double quotes only: tystie writes backticks (OpenSearch reads
		 * double quotes as part of the name), so they are turned into double quotes there, outside strings.
		 */
		function backticksToDoubleQuotes(sql: string): string {
			let out = '';
			for (let i = 0; i < sql.length; i++) {
				const ch = sql[i];
				if (ch === "'" || ch === '"') {
					let j = i + 1;
					while (j < sql.length && !(sql[j] === ch && sql[j + 1] !== ch)) j += sql[j] === ch ? 2 : 1;
					out += sql.slice(i, j + 1);
					i = j;
				} else if (ch === '`') {
					let j = i + 1;
					let name = '';
					while (j < sql.length && !(sql[j] === '`' && sql[j + 1] !== '`')) {
						name += sql[j];
						j += sql[j] === '`' ? 2 : 1;
					}
					out += `"${name.replace(/"/g, '""')}"`;
					i = j;
				} else out += ch;
			}
			return out;
		}

		/** SQL through the SQL plugin (OpenSearch) or Elasticsearch SQL, following the cursor up to maxRows. */
		async function sql(text: string, maxRows: number, started: number): Promise<QueryResult> {
			const endpoint = os ? '_plugins/_sql' : '_sql?format=json';
			const first = await api.request('POST', endpoint, JSON.stringify(os ? { query: text } : { query: backticksToDoubleQuotes(text), fetch_size: Math.min(maxRows + 1, 10_000), field_multi_value_leniency: true }), { console: true });
			if (first.status === 400 && /no handler found|Incorrect HTTP method/i.test(first.text)) throw new Error(`SQL is not available on this cluster (the SQL plugin is missing). Use requests like GET index/_search instead.`);
			if (first.status < 200 || first.status >= 300) throw new Error(statusError(first, api.aws));
			const grid = replyGrid(first.json, endpoint, maxRows);
			let cursor = str(obj(first.json).cursor);
			while (cursor && grid.rows.length <= maxRows) {
				const next = await api.json<Json>('POST', endpoint, { cursor });
				grid.rows.push(...(os ? arr(next.datarows) : arr(next.rows)).map(arr));
				cursor = str(next.cursor);
			}
			if (cursor) await api.request('POST', os ? '_plugins/_sql/close' : '_sql/close', JSON.stringify({ cursor })).catch(() => undefined);
			const total = num(obj(first.json).total);
			return asResult({ ...grid, truncated: !!cursor || total > grid.rows.length }, started, maxRows);
		}

		async function query(text: string, maxRows: number = MAX_QUERY_ROWS): Promise<QueryResult> {
			const started = Date.now();
			if (readOnly && !isReadStatement(text, connection.engine)) throw new Error('This connection is read-only. Only requests that read are allowed (GET, and POST to _search, _count, _sql, …).');
			const request = parseSearchStatement(text);
			if (request.kind === 'sql') {
				if (!request.sql) throw new Error('Nothing to run');
				return sql(request.sql, maxRows, started);
			}
			let path = request.path;
			const segments = path.split('?')[0].split('/');
			// _cat answers text unless asked for JSON: rows need JSON.
			if (segments.includes('_cat') && !/[?&](format|help)=?/.test(path)) path += `${path.includes('?') ? '&' : '?'}format=json`;
			let body = encodeBody(path, request.body);
			// Searches without a size get the console's row limit instead of 10 hits.
			if (/(^|\/)_search(\?|$)/.test(path.split('#')[0]) && !/[?&](size|scroll)=/.test(path) && (request.method === 'GET' || request.method === 'POST')) {
				const parsed = body ? obj(JSON.parse(body)) : {};
				if (!('size' in parsed) && !('scroll' in parsed) && !('pit' in parsed && 'search_after' in parsed)) {
					const from = num(parsed.from);
					body = JSON.stringify({ ...parsed, size: Math.max(0, Math.min(maxRows, RESULT_WINDOW - from)) });
				}
			}
			const reply = await api.request(request.method, path, body, { console: true });
			if (reply.status < 200 || reply.status >= 300) {
				// HEAD: the status is the answer (404 = does not exist).
				if (request.method === 'HEAD') return asResult({ columns: ['status'], rows: [[reply.status]] }, started, maxRows);
				throw new Error(statusError(reply, api.aws));
			}
			// Mappings may have changed.
			if (request.method !== 'GET') cache.clear();
			if (request.method === 'HEAD') return asResult({ columns: ['status'], rows: [[reply.status]] }, started, maxRows);
			if (reply.json === undefined) {
				const lines = reply.text.split('\n').filter(l => l.trim());
				return asResult({ columns: ['response'], rows: lines.map(l => [l]) }, started, maxRows);
			}
			return asResult(replyGrid(reply.json, path, maxRows), started, maxRows);
		}

		/** The data view's columns: _id (the key), _index, the mapping's fields, then the whole _source. */
		async function tableInfo(_schema: string, name: string): Promise<Omit<TableShape, 'readOnly'>> {
			const { fields } = await indexOf(name);
			const view = viewNames.has(name);
			const columns: ColumnInfo[] = [
				{ name: '_id', type: '_id', nullable: false, hasDefault: true, generated: false },
				{ name: '_index', type: '_index', nullable: false, hasDefault: true, generated: true },
				...fields.map(f => ({ name: f.path, type: f.type, nullable: true, hasDefault: false, generated: false })),
				{ name: '_source', type: 'object', nullable: false, hasDefault: true, generated: false },
			];
			return { kind: view ? 'view' : 'table', columns, primaryKey: ['_id'] };
		}

		/** The edits as bulk actions: partial updates per field, `_source` replaces the document. */
		async function bulkFor(name: string, changes: TableChanges): Promise<{ action: Json; doc?: Json; preview: string }[]> {
			const { fields } = await indexOf(name);
			const types = new Map(fields.map(f => [f.path, f.type]));
			const idOf = (key: Record<string, CellValue>): string => {
				const id = key?._id;
				if (id === null || id === undefined || id === '') throw new Error('A document is not identified by its _id');
				return id;
			};
			const sourceOf = (text: CellValue): Json => {
				const parsed = typedValue(text, 'object', '_source');
				if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('_source must be a JSON object');
				return parsed as Json;
			};
			const docOf = (values: [string, CellValue][]): Json => {
				const doc: Json = {};
				for (const [column, text] of values) {
					if (column === '_index') throw new Error("_index can't be changed");
					setPath(doc, column, typedValue(text, types.get(column) ?? 'unknown', column));
				}
				return doc;
			};
			const out: { action: Json; doc?: Json; preview: string }[] = [];
			const path = enc(name);
			for (const d of changes.deletes ?? []) {
				const id = idOf(d.key);
				out.push({ action: { delete: { _index: name, _id: id } }, preview: `DELETE ${path}/_doc/${enc(id)}` });
			}
			for (const u of changes.updates ?? []) {
				const id = idOf(u.key);
				const entries = Object.entries(u.values ?? {});
				if (!entries.length) continue;
				if (entries.some(([c]) => c === '_id')) throw new Error("A document's _id can't be changed. Add a new document instead.");
				const source = entries.find(([c]) => c === '_source');
				if (source) {
					if (entries.length > 1) throw new Error('Change either _source or single fields of a document, not both at once');
					const doc = sourceOf(source[1]);
					out.push({ action: { index: { _index: name, _id: id } }, doc, preview: `PUT ${path}/_doc/${enc(id)}\n${JSON.stringify(doc, null, 2)}` });
					continue;
				}
				const doc = docOf(entries);
				out.push({ action: { update: { _index: name, _id: id } }, doc: { doc }, preview: `POST ${path}/_update/${enc(id)}\n${JSON.stringify({ doc }, null, 2)}` });
			}
			for (const i of changes.inserts ?? []) {
				const entries = Object.entries(i.values ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== '');
				const id = entries.find(([c]) => c === '_id')?.[1] ?? undefined;
				const source = entries.find(([c]) => c === '_source');
				const doc = { ...(source ? sourceOf(source[1]) : {}), ...docOf(entries.filter(([c]) => c !== '_id' && c !== '_source' && c !== '_index')) };
				out.push({
					action: { create: { _index: name, ...(id ? { _id: id } : {}) } },
					doc,
					preview: `${id ? `PUT ${path}/_create/${enc(id)}` : `POST ${path}/_doc`}\n${JSON.stringify(doc, null, 2)}`,
				});
			}
			if (out.length > MAX_BULK) throw new Error(`At most ${MAX_BULK} changes can be saved at once. Save in parts.`);
			return out;
		}

		const native: NativeTables = {
			rows,
			count,
			async preview(_schema: string, name: string, _shape: TableShape, changes: TableChanges): Promise<string[]> {
				return (await bulkFor(name, changes)).map(b => b.preview);
			},
			...(readOnly
				? {}
				: {
						async apply(_schema: string, name: string, shape: TableShape, changes: TableChanges): Promise<void> {
							if (shape.kind === 'view') throw new Error('Aliases and data streams are read-only here. Edit the index itself.');
							const actions = await bulkFor(name, changes);
							if (!actions.length) return;
							const body = actions.flatMap(a => [JSON.stringify(a.action), ...(a.doc ? [JSON.stringify(a.doc)] : [])]).join('\n') + '\n';
							const result = await api.json<Json>('POST', '_bulk?refresh=wait_for', body);
							if (result.errors) {
								const items = arr(result.items).map(item => obj(Object.values(obj(item))[0]));
								const failed = items.map((x, i) => ({ x, i })).filter(({ x }) => x.error);
								const first = failed[0];
								const why = errorText({ error: first.x.error }, num(first.x.status));
								throw new Error(
									failed.length === items.length
										? `Nothing was saved: ${actions[first.i].preview.split('\n')[0]}: ${why}`
										: `${failed.length} of ${items.length} changes failed, the others are saved (${label} has no transactions). First: ${actions[first.i].preview.split('\n')[0]}: ${why}`,
								);
							}
						},
					}),
		};

		const session: DriverSession = {
			serverVersion: `${label} ${flavor.version}${flavor.serverless ? '' : ` · ${flavor.cluster}`}`,
			native,

			async ping() {
				const reply = await api.request('GET', flavor.serverless ? '_cat/indices?format=json&h=index&index=*-no-such' : '_cluster/health?timeout=5s', undefined, { timeout: CONNECT_TIMEOUT_MS });
				if (reply.status >= 500 || reply.status === 401) throw new Error(statusError(reply, api.aws));
			},
			listSchemas,
			// The security plugin's users and roles (OpenSearch only: Elasticsearch's security API is another one).
			listObjects: async () => (os && !flavor.serverless ? listSecurity(path => api.request('GET', path)) : []),
			objectDefinition: async (kind, name) => (os && !flavor.serverless ? securityDefinition(path => api.request('GET', path), kind, name) : null),
			query,
			async cancel() {
				for (const req of api.running) req.destroy(new Error('Cancelled'));
				api.running.clear();
			},
			tableInfo,

			async diagram(schema: string) {
				const names =
					(await listSchemas())
						.find(s => s.name === schema)
						?.tables.filter(t => t.kind === 'table')
						.slice(0, 60) ?? [];
				const tables = await Promise.all(
					names.map(async t => ({
						name: t.name,
						kind: 'table' as const,
						columns: [{ name: '_id', type: '_id', nullable: false, pk: true }, ...(await indexOf(t.name)).fields.map(f => ({ name: f.path, type: f.type, nullable: true, pk: false }))],
					})),
				);
				return { tables, relations: [] };
			},

			async tableDetails(_schema: string, name: string): Promise<TableDetails> {
				const settings = await api.json<Json>('GET', `${enc(name)}/_settings?expand_wildcards=all`).catch(() => ({}) as Json);
				const aliases = await api.json<Json>('GET', `${enc(name)}/_alias?expand_wildcards=all`).catch(() => ({}) as Json);
				const { mapping } = await indexOf(name);
				// What it takes to create each index again, Dev Tools style.
				const internal = new Set(['uuid', 'version', 'creation_date', 'provided_name', 'routing', 'resize', 'history', 'replication', 'blocks', 'frozen', 'verified_before_close']);
				const ddl = Object.keys(mapping)
					.map(index => {
						const own = obj(obj(obj(settings[index]).settings).index);
						const kept = Object.fromEntries(Object.entries(own).filter(([k]) => !internal.has(k)));
						const ownAliases = obj(obj(aliases[index]).aliases);
						const definition = { settings: { index: kept }, mappings: obj(obj(mapping[index]).mappings), ...(Object.keys(ownAliases).length ? { aliases: ownAliases } : {}) };
						return `PUT ${index}\n${JSON.stringify(definition, null, 2)}`;
					})
					.join('\n\n');
				return { foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl };
			},

			async columnCatalog() {
				const schemas = await listSchemas();
				const out: Record<string, Record<string, [string, string, 0 | 1][]>> = {};
				for (const s of schemas) {
					out[s.name] = {};
					for (const t of s.tables.slice(0, MAX_CATALOG)) out[s.name][t.name] = (await indexOf(t.name).catch(() => undefined))?.fields.map(f => [f.path, f.type, 1]) ?? [];
				}
				return out;
			},

			...(flavor.serverless
				? {}
				: {
						// Running tasks (searches, bulk, reindex, …) in place of sessions; stopping one cancels it.
						activity: {
							async sessions(): Promise<ActivitySession[]> {
								const reply = await api.json<Json>('GET', '_tasks?detailed=true&group_by=none');
								return arr(reply.tasks)
									.map(obj)
									.filter(t => !str(t.action).startsWith('cluster:monitor/tasks/lists'))
									.map(t => ({
										id: `${str(t.node)}:${str(t.id)}`,
										user: str(obj(t.headers)['X-Opaque-Id']),
										client: str(t.node),
										database: /indices\[([^\]]*)\]/.exec(str(t.description))?.[1] ?? '',
										application: str(t.action),
										state: t.cancelled ? 'cancelling' : t.cancellable ? 'running' : 'running (not cancellable)',
										wait: str(t.parent_task_id) ? `child of ${str(t.parent_task_id)}` : '',
										startedAt: typeof t.start_time_in_millis === 'number' ? new Date(t.start_time_in_millis).toISOString() : null,
										durationMs: typeof t.running_time_in_nanos === 'number' ? Math.round(t.running_time_in_nanos / 1e6) : null,
										query: str(t.description).slice(0, 20_000),
										blockedBy: [],
									}));
							},
							async stop(id: string) {
								if (!/^[\w.-]+:\d+$/.test(id)) throw new Error('Invalid task id');
								await api.json('POST', `_tasks/${enc(id)}/_cancel`);
							},
						},
					}),

			async close() {
				api.close();
			},
		};
		return session;
	},
};
