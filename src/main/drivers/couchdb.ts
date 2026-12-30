import type { ActivitySession, CellValue, Connection, TableChanges, TableShape } from '../../shared/ipc';
import { couchViewName, parseCouchView } from '../../shared/restRequests';
import type { SearchAdminRequest, SearchAdminResponse, SearchAttention, SearchMetric, SearchResourceGroup, SearchTable } from '../../shared/searchAdmin';
import { encodeBody } from '../../shared/searchRequests';
import type { HttpReply } from './httpApi';
import {
	arr,
	basicAuth,
	docsGrid,
	enc,
	inferFields,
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
import { likeToRegex, noWhere, type Cond, type Literal, type Where } from './restSql';
import { CONNECT_TIMEOUT_MS, param, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Apache CouchDB 2.x and 3.x over its HTTP API. Databases are tables (system databases in their own
 * schema), the views of their design documents views named `db/_design/ddoc/_view/name`. Rows are
 * documents keyed by `_id` and `_rev`: edits send the revision they were loaded with, so a document
 * changed meanwhile is refused (a conflict) instead of overwritten. SQL conditions become a Mango
 * selector, a JSON object is taken as one. View rows are filtered by their key (or by view parameters).
 */

const LABEL = 'CouchDB';
const DATABASES = 'databases';
const VIEWS = 'views';
const SYSTEM = 'system';
/** Documents per _bulk_docs / _find round when deleting by filter. */
const BATCH = 1000;
const META = ['_id', '_rev', '_attachments', '_conflicts', '_deleted', '_revisions', '_revs_info'];

/** Conditions as a Mango selector. */
export function mangoSelector(cond: Cond): Json {
	const lit = (v: Literal): unknown => v;
	switch (cond.op) {
		case 'and':
			return { $and: cond.parts.map(mangoSelector) };
		case 'or':
			return { $or: cond.parts.map(mangoSelector) };
		case 'not':
			return { $nor: [mangoSelector(cond.part)] };
		case 'cmp': {
			const op = { '=': '$eq', '<>': '$ne', '<': '$lt', '<=': '$lte', '>': '$gt', '>=': '$gte' }[cond.cmp];
			return { [cond.field]: { [op]: lit(cond.value) } };
		}
		case 'in':
			return { [cond.field]: { [cond.negate ? '$nin' : '$in']: cond.values } };
		case 'between':
			return cond.negate ? { $or: [{ [cond.field]: { $lt: cond.low } }, { [cond.field]: { $gt: cond.high } }] } : { [cond.field]: { $gte: cond.low, $lte: cond.high } };
		case 'null':
			return cond.negate ? { $and: [{ [cond.field]: { $exists: true } }, { [cond.field]: { $ne: null } }] } : { $or: [{ [cond.field]: { $exists: false } }, { [cond.field]: { $eq: null } }] };
		case 'like': {
			const regex = { $regex: `${cond.ci ? '(?i)' : ''}${likeToRegex(cond.pattern)}` };
			return { [cond.field]: cond.negate ? { $not: regex } : regex };
		}
	}
}

/** Every document but the design documents (Mango leaves those out by itself). */
const ALL = { _id: { $gt: null } };

/** Credentials in replication URLs stay out of sight. */
const maskUrl = (v: unknown): string => {
	const text = typeof v === 'string' ? v : str(obj(v).url);
	return text.replace(/\/\/([^:/@]+):[^@/]*@/, '//$1:…@');
};

interface ViewParams {
	query: Record<string, string>;
	keys?: unknown[];
}

export const couchdbDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const cookieLogin = connection.auth === 'password' && param(connection, 'couchLogin') === 'cookie';
		let cookie = '';
		const api = restApi(connection, endpoint, 5984, (): Record<string, string> => (cookieLogin ? (cookie ? { cookie } : {}) : basicAuth(connection, endpoint)));
		type Method = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD';

		async function login(): Promise<void> {
			const user = endpoint.user ?? connection.user ?? '';
			cookie = '';
			const reply = await api.request('_session', { method: 'POST', body: JSON.stringify({ name: user, password: endpoint.password ?? '' }), timeoutMs: CONNECT_TIMEOUT_MS });
			if (reply.status === 401) throw new Error('Login failed: name or password is wrong');
			if (reply.status < 200 || reply.status >= 300) throw new Error(replyError(reply, LABEL));
			const set = ([] as string[]).concat(reply.headers['set-cookie'] ?? []);
			const session = set.map(c => c.split(';')[0]).find(c => c.startsWith('AuthSession='));
			if (!session) throw new Error('The server did not hand out a session cookie. Use basic auth instead.');
			cookie = session;
		}
		async function call(path: string, method: Method = 'GET', body?: unknown, options: { console?: boolean; timeoutMs?: number } = {}): Promise<HttpReply> {
			const send = (): Promise<HttpReply> => api.request(path, { method, ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}), ...options });
			const reply = await send();
			// A session cookie runs out (10 minutes by default): log in again once.
			if (cookieLogin && reply.status === 401 && path !== '_session') {
				await login();
				return send();
			}
			return reply;
		}
		const json = <T = Json>(path: string, method: Method = 'GET', body?: unknown): Promise<T> => must<T>(call(path, method, body), LABEL);

		let version = '';
		let vendor = '';
		try {
			if (cookieLogin) await login();
			const reply = await call('', 'GET', undefined, { timeoutMs: CONNECT_TIMEOUT_MS });
			const welcome = obj(reply.json);
			if (reply.status === 401) throw new Error('Login failed: name or password is wrong');
			if (reply.status < 200 || reply.status >= 300 || !welcome.couchdb) throw new Error(reply.status === 200 ? 'This does not look like CouchDB (GET / has no "couchdb" welcome)' : replyError(reply, LABEL));
			version = str(welcome.version);
			vendor = str(obj(welcome.vendor).name);
			// The welcome is public: _all_dbs tells whether the login may read.
			const dbs = await call('_all_dbs', 'GET', undefined, { timeoutMs: CONNECT_TIMEOUT_MS });
			if (dbs.status === 401) throw new Error(connection.auth === 'password' ? 'Login failed: name or password is wrong' : 'This CouchDB needs a login (CouchDB 3 always does). Choose name and password.');
			if (dbs.status >= 300 && dbs.status !== 403) throw new Error(replyError(dbs, LABEL));
		} catch (err) {
			api.close();
			throw err;
		}
		const matches = namePattern(connection);
		const dbPath = (db: string): string => enc(db);
		const docPath = (db: string, id: string): string => `${dbPath(db)}/${id.startsWith('_design/') ? `_design/${enc(id.slice(8))}` : enc(id)}`;

		/** Design documents of a database, with their views. */
		async function designDocs(db: string): Promise<Json[]> {
			const reply = await call(`${dbPath(db)}/_design_docs?include_docs=true`);
			if (reply.status === 404 || reply.status === 400) {
				// 2.0 lacks _design_docs: the _all_docs range of the design documents instead.
				const range = await json<Json>(`${dbPath(db)}/_all_docs?include_docs=true&startkey=${enc('"_design/"')}&endkey=${enc('"_design0"')}`);
				return arr(range.rows).map(r => obj(obj(r).doc));
			}
			if (reply.status < 200 || reply.status >= 300) throw new Error(replyError(reply, LABEL));
			return arr(obj(reply.json).rows).map(r => obj(obj(r).doc));
		}

		const viewCache = new Map<string, { reduce: boolean; map: string }>();
		async function viewOf(name: string): Promise<{ db: string; ddoc: string; view: string; reduce: boolean; map: string }> {
			const parsed = parseCouchView(name);
			if (!parsed) throw new Error(`${name} is not a view`);
			let known = viewCache.get(name);
			if (!known) {
				const doc = await json<Json>(docPath(parsed.db, `_design/${parsed.ddoc}`));
				const v = obj(obj(doc.views)[parsed.view]);
				if (!v.map) throw new Error(`The design document ${parsed.ddoc} has no view ${parsed.view}`);
				known = { reduce: !!v.reduce, map: str(v.map) };
				viewCache.set(name, known);
			}
			return { ...parsed, ...known };
		}

		async function shape(table: string): Promise<RestShape> {
			if (parseCouchView(table)) {
				const v = await viewOf(table);
				const fields: RestField[] = [...(v.reduce ? [] : [{ name: 'id', type: 'string' }]), { name: 'key', type: 'mixed' }, { name: 'value', type: 'mixed' }];
				return { fields, key: v.reduce ? ['key'] : ['id', 'key'], view: true, readOnly: true };
			}
			const sample = await json<Json>(`${dbPath(table)}/_find`, 'POST', { selector: ALL, limit: 20 }).catch(() => ({ docs: [] }) as Json);
			const fields: RestField[] = [
				{ name: '_id', type: 'string' },
				{ name: '_rev', type: 'string', generated: true },
				...inferFields(arr(sample.docs), META),
				{ name: '_attachments', type: 'object', generated: true },
				{ name: '_conflicts', type: 'array', generated: true },
			];
			return { fields, key: ['_id', '_rev'], view: false };
		}

		/** A Mango selector from the filter: SQL conditions, a JSON selector, or match('…') over the text fields. */
		async function selectorOf(table: string, where: Where): Promise<Json> {
			const parts: Json[] = [];
			if (where.cond) parts.push(mangoSelector(where.cond));
			if (where.native) {
				const parsed = safeJson(where.native.trim());
				if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Filter with SQL conditions (price < 20 and category = \'Hiking\') or a Mango selector as JSON ({"price": {"$lt": 20}})');
				parts.push(parsed as Json);
			}
			if (where.match) {
				// No full-text index in plain CouchDB: a case-blind regex over the text fields.
				const text = (await shape(table)).fields.filter(f => f.type === 'string' && !f.name.startsWith('_')).map(f => f.name);
				const regex = `(?i)${where.match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;
				parts.push({ $or: (text.length ? text : ['_id']).map(f => ({ [f]: { $regex: regex } })) });
			}
			if (!parts.length) return ALL;
			return parts.length === 1 ? { ...ALL, ...parts[0], ...(parts[0]._id ? { _id: parts[0]._id } : {}) } : { $and: [ALL, ...parts] };
		}

		/** View parameters: a JSON object or query string as typed, else from conditions on `key`. */
		function viewParams(where: Where, reduce: boolean): ViewParams {
			const query: Record<string, string> = {};
			let keys: unknown[] | undefined;
			const put = (name: string, value: unknown): void => {
				query[name] = typeof value === 'string' && /^(group|reduce|descending|include_docs|inclusive_end|stable|update|skip|limit|group_level|update_seq|conflicts|sorted)$/.test(name) ? value : JSON.stringify(value);
			};
			if (where.native) {
				const text = where.native.trim();
				const parsed = safeJson(text);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
					for (const [k, v] of Object.entries(parsed as Json)) {
						if (k === 'keys') keys = arr(v);
						else put(k, v);
					}
				else if (/^[\w]+=/.test(text)) for (const [k, v] of new URLSearchParams(text)) query[k] = v;
				else throw new Error('Filter a view by its key (key = \'open\', key between 1 and 5, key in (…)) or with view parameters as JSON ({"startkey": "a", "group_level": 1}) or a query string (group=true&startkey="a").');
			}
			const c = where.cond;
			if (c) {
				const onKey = (field: string): void => {
					if (field !== 'key') throw new Error(`A view is filtered by its key, not by ${field}`);
				};
				if (c.op === 'cmp' && (c.cmp === '=' || c.cmp === '>=' || c.cmp === '<=' || c.cmp === '>' || c.cmp === '<')) {
					onKey(c.field);
					if (c.cmp === '=') put('key', c.value);
					else if (c.cmp.startsWith('>')) put('startkey', c.value);
					else {
						put('endkey', c.value);
						if (c.cmp === '<') query.inclusive_end = 'false';
					}
				} else if (c.op === 'between' && !c.negate) {
					onKey(c.field);
					put('startkey', c.low);
					put('endkey', c.high);
				} else if (c.op === 'in' && !c.negate) {
					onKey(c.field);
					keys = c.values;
				} else if (c.op === 'and' && c.parts.every(p => p.op === 'cmp' && p.field === 'key' && /[<>]/.test(p.cmp))) {
					for (const p of c.parts) if (p.op === 'cmp') put(p.cmp.startsWith('>') ? 'startkey' : 'endkey', p.value);
				} else throw new Error("A view is filtered by its key: key = 'x', key >= 'a', key between 'a' and 'f' or key in ('a', 'b')");
			}
			if (where.match) throw new Error('A view has no text search. Filter by its key.');
			// A reduce view shows its groups unless asked otherwise.
			if (reduce && query.reduce === undefined && query.group === undefined && query.group_level === undefined) query.group = 'true';
			return { query, ...(keys ? { keys } : {}) };
		}

		async function viewRows(table: string, params: ViewParams): Promise<{ rows: Json[]; total: number }> {
			const v = await viewOf(table);
			const path = `${dbPath(v.db)}/_design/${enc(v.ddoc)}/_view/${enc(v.view)}?${new URLSearchParams(params.query)}`;
			const reply = params.keys ? await json<Json>(path, 'POST', { keys: params.keys }) : await json<Json>(path);
			return { rows: arr(reply.rows).map(obj), total: num(reply.total_rows) };
		}

		async function select(spec: SelectSpec): Promise<Grid> {
			if (parseCouchView(spec.table)) {
				const v = await viewOf(spec.table);
				const params = viewParams(spec.where, v.reduce);
				if (spec.orderBy.some(o => o.field !== 'key')) throw new Error('View rows are sorted by their key only');
				if (spec.orderBy[0]?.desc) {
					params.query.descending = 'true';
					// Descending swaps the range ends.
					const { startkey, endkey } = params.query;
					delete params.query.startkey;
					delete params.query.endkey;
					if (endkey !== undefined) params.query.startkey = endkey;
					if (startkey !== undefined) params.query.endkey = startkey;
				}
				params.query.skip = String(spec.offset);
				params.query.limit = String(spec.limit + 1);
				const { rows } = await viewRows(spec.table, params);
				const grid = docsGrid(
					rows.slice(0, spec.limit).map(r => (v.reduce && params.query.reduce !== 'false' ? { key: r.key, value: r.value } : { id: r.id, key: r.key, value: r.value, ...(r.doc ? { doc: r.doc } : {}) })),
					v.reduce ? ['key'] : ['id', 'key'],
				);
				return { ...grid, truncated: rows.length > spec.limit };
			}
			const selector = await selectorOf(spec.table, spec.where);
			const fields = spec.columns ? [...new Set(['_id', '_rev', ...spec.columns])] : undefined;
			const reply = await json<Json>(`${dbPath(spec.table)}/_find`, 'POST', {
				selector,
				skip: spec.offset,
				limit: spec.limit + 1,
				conflicts: true,
				...(fields ? { fields } : {}),
				...(spec.orderBy.length ? { sort: spec.orderBy.map(o => ({ [o.field]: o.desc ? 'desc' : 'asc' })) } : {}),
			});
			const docs = arr(reply.docs);
			const notices = reply.warning ? [str(reply.warning).split('\n')[0]] : [];
			return { ...docsGrid(docs.slice(0, spec.limit), ['_id', '_rev']), truncated: docs.length > spec.limit, ...(notices.length ? { notices } : {}) };
		}

		/** `_id` and `_rev` of every document the selector matches, page by page. */
		async function* matching(table: string, selector: Json, limit: number = BATCH): AsyncGenerator<{ _id: string; _rev: string }[]> {
			let bookmark: string | undefined;
			for (let round = 0; round < 100_000; round++) {
				const reply = await json<Json>(`${dbPath(table)}/_find`, 'POST', { selector, fields: ['_id', '_rev'], limit, ...(bookmark ? { bookmark } : {}) });
				const docs = arr(reply.docs).map(d => ({ _id: str(obj(d)._id), _rev: str(obj(d)._rev) }));
				if (!docs.length) return;
				yield docs;
				if (docs.length < limit || !reply.bookmark) return;
				bookmark = str(reply.bookmark);
			}
		}

		async function count(table: string, where: Where): Promise<number> {
			if (parseCouchView(table)) {
				const v = await viewOf(table);
				const params = viewParams(where, false);
				params.query.reduce = String(false);
				if (noWhere(where)) {
					params.query.limit = '0';
					return (await viewRows(table, params)).total;
				}
				if (v.reduce) params.query.reduce = 'false';
				return (await viewRows(table, params)).rows.length;
			}
			if (noWhere(where)) {
				const [info, design] = await Promise.all([json<Json>(dbPath(table)), designDocs(table).catch(() => [])]);
				return Math.max(0, num(info.doc_count) - design.length);
			}
			let n = 0;
			for await (const page of matching(table, await selectorOf(table, where), 5000)) n += page.length;
			return n;
		}

		/** Writes documents; throws with the first refusal (a conflict names its cause). */
		async function bulk(table: string, docs: Json[]): Promise<number> {
			if (!docs.length) return 0;
			const reply = await json<unknown[]>(`${dbPath(table)}/_bulk_docs`, 'POST', { docs });
			const failed = arr(reply)
				.map(obj)
				.filter(r => r.error);
			if (failed.length) {
				const first = failed[0];
				const why = first.error === 'conflict' ? 'it was changed since it was loaded. Reload the rows and try again.' : `${str(first.error)}: ${str(first.reason)}`;
				throw new Error(`${failed.length} of ${docs.length} documents were not written (CouchDB has no transactions, the others are). ${str(first.id)}: ${why}`);
			}
			return docs.length;
		}

		async function deleteWhere(table: string, where: Where): Promise<number> {
			if (parseCouchView(table)) throw new Error('A view has no documents of its own to delete. Delete from its database.');
			const selector = await selectorOf(table, where);
			let deleted = 0;
			// Deleted documents no longer match: the first page again until none is left.
			for (let round = 0; round < 100_000; round++) {
				const page = await json<Json>(`${dbPath(table)}/_find`, 'POST', { selector, fields: ['_id', '_rev'], limit: BATCH });
				const docs = arr(page.docs).map(d => ({ _id: str(obj(d)._id), _rev: str(obj(d)._rev), _deleted: true }));
				if (!docs.length) break;
				deleted += await bulk(table, docs);
			}
			return deleted;
		}

		// ---- console

		function rowsGrid(o: Json, maxRows: number): Grid {
			const rows = arr(o.rows).map(obj);
			const withDocs = rows.length > 0 && rows.every(r => r.doc && typeof r.doc === 'object');
			const grid = withDocs
				? docsGrid(
						rows.map(r => r.doc),
						['_id', '_rev'],
					)
				: listGrid(rows.map(r => (r.value !== undefined && r.id === undefined ? { key: r.key, value: r.value } : r)));
			const total = o.total_rows;
			return { ...grid, truncated: rows.length >= maxRows, ...(typeof total === 'number' ? { notices: [`${rows.length.toLocaleString('en')} of ${total.toLocaleString('en')} rows${o.offset ? ` from row ${num(o.offset) + 1}` : ''}`] } : {}) };
		}

		async function request(method: string, path: string, body: string | undefined, maxRows: number): Promise<Grid> {
			let clean = path.replace(/^\/+/, '');
			const [head, query = ''] = clean.split('?', 2);
			const segments = head.split('/');
			const last = segments.at(-1) ?? '';
			const listing = last === '_all_docs' || last === '_design_docs' || segments.at(-2) === '_view' || last === '_changes' || last === '_local_docs';
			// Listings without a limit get the console's row limit.
			if (listing && method === 'GET') {
				const params = new URLSearchParams(query);
				if (!params.has('limit')) params.set('limit', String(maxRows));
				clean = `${head}?${params}`;
			}
			let data = encodeBody(clean, body);
			if (method === 'POST' && last === '_find' && data) {
				const parsed = obj(safeJson(data));
				if (!('limit' in parsed)) data = JSON.stringify({ ...parsed, limit: maxRows });
			}
			const reply = await call(clean, method as Method, data, { console: true });
			if (method === 'HEAD') return { columns: ['status', 'etag'], rows: [[reply.status, str(reply.headers.etag).replace(/"/g, '')]] };
			const parsed = reply.json ?? safeJson(reply.text);
			if (reply.status < 200 || reply.status >= 300) throw new Error(replyError({ ...reply, json: parsed }, LABEL));
			if (method !== 'GET') viewCache.clear();
			const o = obj(parsed);
			if (Array.isArray(o.docs)) {
				const notices = [
					...(o.warning ? [str(o.warning).split('\n')[0]] : []),
					...(o.execution_stats ? [`${num(obj(o.execution_stats).total_docs_examined).toLocaleString('en')} documents examined in ${Math.round(Number(obj(o.execution_stats).execution_time_ms ?? 0))} ms`] : []),
				];
				return { ...docsGrid(o.docs, ['_id', '_rev']), truncated: o.docs.length >= maxRows, ...(notices.length ? { notices } : {}) };
			}
			if (Array.isArray(o.rows)) return rowsGrid(o, maxRows);
			if (Array.isArray(o.results)) {
				// _changes: the newest sequence is the one to go on from.
				const rows = o.results.map(r => ({
					...obj(r),
					changes: arr(obj(r).changes)
						.map(c => str(obj(c).rev))
						.join(', '),
				}));
				return { ...listGrid(rows), ...(o.last_seq ? { notices: [`last_seq ${str(o.last_seq).slice(0, 24)}…${o.pending !== undefined ? `, ${num(o.pending).toLocaleString('en')} pending` : ''}`] } : {}) };
			}
			// _bulk_docs: one answer per document.
			if (Array.isArray(parsed) && last === '_bulk_docs') {
				const failed = parsed.map(obj).filter(r => r.error);
				return { ...listGrid(parsed), affected: parsed.length - failed.length, ...(failed.length ? { notices: [`${failed.length} of ${parsed.length} documents were not written. First: ${str(failed[0].id)} ${str(failed[0].error)}`] } : {}) };
			}
			if (Array.isArray(parsed) && (last === '_active_tasks' || last === '_scheduler')) return listGrid(parsed);
			if (Array.isArray(o.jobs)) return listGrid(o.jobs.map(j => ({ ...obj(j), source: maskUrl(obj(j).source), target: maskUrl(obj(j).target) })));
			if (o._id && segments.length >= 2 && method === 'GET') return docsGrid([o], ['_id', '_rev']);
			if (o.ok === true && (o.id || o.rev)) return { ...listGrid([o]), affected: 1 };
			return jsonGrid(parsed);
		}

		// ---- edits

		async function edits(table: string, _shape: TableShape, changes: TableChanges) {
			if (parseCouchView(table)) throw new Error('View rows can not be edited. Edit the documents in their database.');
			const { fields } = await shape(table);
			const types = new Map(fields.map(f => [f.name, f.type]));
			const keyOf = (k: Record<string, CellValue>): { _id: string; _rev: string } => {
				if (!k?._id || !k?._rev) throw new Error('A document is not identified by its _id and _rev');
				return { _id: k._id, _rev: k._rev };
			};
			const typed = (values: Record<string, CellValue>): Json => {
				const out: Json = {};
				for (const [column, text] of Object.entries(values ?? {})) {
					if (column === '_id' || column === '_rev') throw new Error(`${column} can't be changed. Add a new document instead.`);
					if (column === '_attachments' || column === '_conflicts') throw new Error(`${column} is kept by CouchDB and can't be edited here`);
					out[column] = text === null ? undefined : typedValue(text, types.get(column) ?? 'unknown', column);
				}
				return out;
			};
			const updates = (changes.updates ?? []).filter(u => Object.keys(u.values ?? {}).length).map(u => ({ key: keyOf(u.key), values: typed(u.values) }));
			const inserts = (changes.inserts ?? []).map(i => {
				const values = Object.fromEntries(Object.entries(i.values ?? {}).filter(([, v]) => v !== null && v !== ''));
				const { _id, ...rest } = values;
				delete rest._rev;
				return { ...(_id ? { _id } : {}), ...typed(rest) };
			});
			const deletes = (changes.deletes ?? []).map(d => ({ ...keyOf(d.key), _deleted: true }));
			const path = `${table}/_bulk_docs`;
			const preview = [
				...(deletes.length ? [`POST ${path}\n${pretty({ docs: deletes })}`] : []),
				...(updates.length ? [`POST ${path}\n${pretty({ docs: updates.map(u => ({ ...u.key, ...u.values })) })}`] : []),
				...(inserts.length ? [`POST ${path}\n${pretty({ docs: inserts })}`] : []),
			];
			return {
				preview,
				async apply() {
					if (deletes.length) await bulk(table, deletes);
					if (updates.length) {
						// The documents at the revision they were loaded with: changed meanwhile means a conflict.
						const reply = await json<Json>(`${dbPath(table)}/_bulk_get`, 'POST', { docs: updates.map(u => ({ id: u.key._id, rev: u.key._rev })) }).catch(() => null);
						const current = new Map<string, Json>();
						if (reply)
							for (const r of arr(reply.results).map(obj)) {
								const ok = obj(obj(arr(r.docs)[0]).ok);
								if (ok._id) current.set(str(ok._id), ok);
							}
						const docs: Json[] = [];
						for (const u of updates) {
							const doc = current.get(u.key._id) ?? (await json<Json>(`${docPath(table, u.key._id)}?rev=${enc(u.key._rev)}`));
							const next: Json = { ...doc, ...u.values, _id: u.key._id, _rev: u.key._rev };
							for (const [k, v] of Object.entries(u.values)) if (v === undefined) delete next[k];
							docs.push(next);
						}
						await bulk(table, docs);
					}
					if (inserts.length) await bulk(table, inserts);
				},
			};
		}

		// ---- admin

		async function replications(): Promise<Json[]> {
			const reply = await call('_scheduler/docs?limit=500');
			if (reply.status >= 200 && reply.status < 300) return arr(obj(reply.json).docs).map(obj);
			// 2.0: the state is in the _replicator documents.
			const docs = await json<Json>('_replicator/_all_docs?include_docs=true&limit=500').catch(() => ({ rows: [] }) as Json);
			return arr(docs.rows)
				.map(r => obj(obj(r).doc))
				.filter(d => d._id && !str(d._id).startsWith('_design/'))
				.map(d => ({ doc_id: d._id, source: d.source, target: d.target, state: d._replication_state ?? 'unknown', info: { error: d._replication_state_reason }, last_updated: d._replication_state_time }));
		}

		async function overview(): Promise<SearchAdminResponse> {
			const [dbs, system, membership, tasks, reps, up] = await Promise.all([
				json<string[]>('_all_dbs'),
				json<Json>('_node/_local/_system').catch(() => null),
				json<Json>('_membership').catch(() => null),
				json<unknown[]>('_active_tasks').catch(() => [] as unknown[]),
				replications().catch((err: Error) => err),
				call('_up').then(r => (r.status === 404 ? null : str(obj(r.json).status) || `HTTP ${r.status}`)),
			]);
			const shown = dbs.filter(matches).slice(0, 200);
			const infos = await Promise.all(shown.map(db => json<Json>(dbPath(db)).catch(() => ({ db_name: db }) as Json)));
			const memory = obj(system?.memory);
			const allNodes = arr(membership?.all_nodes).map(str);
			const clusterNodes = arr(membership?.cluster_nodes).map(str);
			const metrics: SearchMetric[] = [
				...(up ? [{ id: 'health', value: up, unit: 'text' as const }] : []),
				{ id: 'version', value: `${version}${vendor && !/apache/i.test(vendor) ? ` (${vendor})` : ''}`, unit: 'text' },
				{ id: 'databases', value: dbs.length, unit: 'count' },
				{ id: 'documents', value: infos.reduce((s, i) => s + num(i.doc_count), 0), unit: 'count' },
				{ id: 'dataSize', value: infos.reduce((s, i) => s + num(obj(i.sizes).file ?? i.disk_size), 0), unit: 'bytes' },
				...(system
					? [
							{ id: 'uptime', value: num(system.uptime), unit: 'seconds' as const },
							{ id: 'memory', value: Object.values(memory).reduce((s: number, v) => s + num(v), 0) - num(memory.atom_used) - num(memory.processes_used), unit: 'bytes' as const },
						]
					: []),
				...(membership ? [{ id: 'nodes', value: allNodes.length, unit: 'count' as const }] : []),
				{ id: 'activeTasks', value: tasks.length, unit: 'count' },
			];
			const attention: SearchAttention[] = [];
			if (up && up !== 'ok') attention.push({ kind: 'unhealthy', tone: 'danger', n: 1, detail: up });
			const down = clusterNodes.filter(n => !allNodes.includes(n));
			if (down.length) attention.push({ kind: 'downNodes', tone: 'danger', n: down.length, detail: down.join(', ') });
			const broken = reps instanceof Error ? [] : reps.filter(r => /crashing|failed|error/.test(str(r.state)));
			if (broken.length) attention.push({ kind: 'replicationErrors', tone: 'warn', n: broken.length, detail: `${str(broken[0].doc_id)}: ${str(obj(broken[0].info).error) || str(broken[0].state)}` });
			const tables: SearchTable[] = [
				{
					id: 'databases',
					columns: ['name', 'documents', 'deleted', 'activeSize', 'fileSize', 'partitioned'],
					numeric: ['documents', 'deleted', 'activeSize', 'fileSize'],
					rows: infos.map(i => [str(i.db_name), num(i.doc_count), num(i.doc_del_count), num(obj(i.sizes).active ?? i.data_size), num(obj(i.sizes).file ?? i.disk_size), obj(i.props).partitioned ? 'yes' : 'no']),
				},
				reps instanceof Error
					? { id: 'replications', columns: [], numeric: [], rows: [], error: reps.message }
					: {
							id: 'replications',
							columns: ['name', 'source', 'target', 'state', 'errors', 'updated'],
							numeric: ['errors'],
							rows: reps.map(r => [str(r.doc_id), maskUrl(r.source), maskUrl(r.target), str(r.state), num(r.error_count), str(r.last_updated).slice(0, 19).replace('T', ' ')]),
						},
				{
					id: 'activeTasks',
					columns: ['type', 'database', 'progress', 'node', 'started'],
					numeric: ['progress'],
					rows: tasks
						.map(obj)
						.map(t => [str(t.type), str(t.database) || str(t.source) || '', t.progress === undefined ? null : num(t.progress), str(t.node), t.started_on ? new Date(num(t.started_on) * 1000).toISOString().slice(11, 19) : null]),
				},
			];
			return { op: 'overview', overview: { metrics, attention, tables } };
		}

		const DESIGN_TEMPLATE = pretty({ _id: '_design/reports', views: { by_status: { map: 'function (doc) {\n  if (doc.status) emit(doc.status, 1);\n}', reduce: '_count' } }, language: 'javascript' });

		async function resources(table: string): Promise<SearchResourceGroup[]> {
			const view = parseCouchView(table);
			const db = view?.db ?? table;
			const writable = !connection.readOnly;
			const design = (await designDocs(db)).filter(d => !view || d._id === `_design/${view.ddoc}`);
			const groups: SearchResourceGroup[] = [
				{
					id: 'designDocs',
					writable,
					creatable: writable && !view,
					deletable: writable,
					template: DESIGN_TEMPLATE,
					items: design.map(d => ({
						id: str(d._id),
						json: pretty(d),
						summary: [...Object.keys(obj(d.views)).map(v => `view ${v}`), ...Object.keys(obj(d.indexes)).map(v => `search ${v}`), ...(d.language === 'query' ? ['Mango index'] : [])].join(', '),
					})),
				},
			];
			if (view) return groups;
			const [security, changes, attachments] = await Promise.all([
				call(`${dbPath(db)}/_security`).then(r => (r.status === 200 ? obj(r.json) : null)),
				json<Json>(`${dbPath(db)}/_changes?descending=true&limit=20&style=all_docs`).catch(() => ({ results: [] }) as Json),
				json<Json>(`${dbPath(db)}/_find`, 'POST', { selector: { _attachments: { $exists: true } }, fields: ['_id', '_attachments'], limit: 100 }).catch(() => ({ docs: [] }) as Json),
			]);
			if (security)
				groups.push({
					id: 'security',
					writable,
					creatable: false,
					deletable: false,
					items: [
						{
							id: '_security',
							json: pretty(security),
							summary: `admins ${arr(obj(security.admins).names).length + arr(obj(security.admins).roles).length}, members ${arr(obj(security.members).names).length + arr(obj(security.members).roles).length}`,
						},
					],
				});
			groups.push({
				id: 'attachments',
				writable: false,
				creatable: false,
				deletable: false,
				items: arr(attachments.docs)
					.map(obj)
					.map(d => ({
						id: str(d._id),
						json: pretty(d._attachments),
						summary: Object.entries(obj(d._attachments))
							.map(([name, a]) => `${name} (${str(obj(a).content_type)}, ${num(obj(a).length).toLocaleString('en')} bytes)`)
							.join(', '),
					})),
			});
			groups.push({
				id: 'changes',
				writable: false,
				creatable: false,
				deletable: false,
				items: arr(changes.results)
					.map(obj)
					.map(c => ({ id: `${str(c.seq).split('-')[0]} ${str(c.id)}`, json: pretty(c), summary: `${c.deleted ? 'deleted' : arr(c.changes).length > 1 ? `${arr(c.changes).length} leaf revisions` : str(obj(arr(c.changes)[0]).rev)}` })),
			});
			return groups;
		}

		async function admin(request: SearchAdminRequest): Promise<SearchAdminResponse> {
			switch (request.op) {
				case 'overview':
					return overview();
				case 'resources':
					return { op: 'resources', groups: await resources(request.table) };
				case 'saveResource': {
					const db = parseCouchView(request.table)?.db ?? request.table;
					let parsed: Json;
					try {
						parsed = obj(JSON.parse(request.json));
					} catch (err) {
						throw new Error(`Not valid JSON: ${(err as Error).message}`);
					}
					if (request.group === 'security') await json(`${dbPath(db)}/_security`, 'PUT', parsed);
					else if (request.group === 'designDocs') {
						const raw = str(parsed._id) || request.id || '';
						const id = raw.startsWith('_design/') ? raw : `_design/${raw}`;
						if (id === '_design/') throw new Error('A design document needs an _id like "_design/reports"');
						if (request.id && request.id !== id) throw new Error('The _id of a design document can not be changed. Add a new one instead.');
						// The _rev in the JSON is the revision it was loaded at: CouchDB refuses it when it changed since.
						const reply = await call(docPath(db, id), 'PUT', { ...parsed, _id: id });
						if (reply.status === 409) throw new Error('The design document was changed since it was loaded (or exists already). Reload it and try again.');
						if (reply.status < 200 || reply.status >= 300) throw new Error(replyError(reply, LABEL));
						for (const key of [...viewCache.keys()]) if (key.startsWith(`${db}/${id}/`)) viewCache.delete(key);
					} else throw new Error('This can not be changed here');
					return { op: 'done' };
				}
				case 'deleteResource': {
					if (request.group !== 'designDocs') throw new Error('This can not be deleted here');
					const db = parseCouchView(request.table)?.db ?? request.table;
					const current = await json<Json>(docPath(db, request.id));
					await json(`${docPath(db, request.id)}?rev=${enc(str(current._rev))}`, 'DELETE');
					viewCache.clear();
					return { op: 'done' };
				}
			}
		}

		function taskSession(t: Json): ActivitySession {
			const started = num(t.started_on) * 1000;
			return {
				id: str(t.pid) || `${str(t.type)}-${str(t.database)}-${started}`,
				user: str(t.user),
				client: str(t.node),
				database: str(t.database) || maskUrl(t.source),
				application: str(t.type),
				state: t.progress !== undefined ? `${num(t.progress)}%` : 'running',
				wait: '',
				startedAt: started ? new Date(started).toISOString() : null,
				durationMs: started ? Math.max(0, Date.now() - started) : null,
				query: t.type === 'replication' ? `${maskUrl(t.source)} → ${maskUrl(t.target)}` : str(t.design_document) || str(t.phase),
				blockedBy: [],
			};
		}

		const backend: RestBackend = {
			serverVersion: `${LABEL} ${version}`,
			async tables() {
				const dbs = (await json<string[]>('_all_dbs')).filter(matches);
				const infos = await Promise.all(dbs.slice(0, 500).map(db => json<Json>(dbPath(db)).catch(() => ({}) as Json)));
				const tables: RestTable[] = dbs.slice(0, 500).map((db, i) => ({ schema: db.startsWith('_') ? SYSTEM : DATABASES, name: db, kind: 'table', rows: num(infos[i].doc_count), bytes: num(obj(infos[i].sizes).file ?? infos[i].disk_size) }));
				// The views of the first 100 user databases (each one is a request).
				const user = dbs.filter(db => !db.startsWith('_')).slice(0, 100);
				const designs = await Promise.all(user.map(db => designDocs(db).catch(() => [] as Json[])));
				user.forEach((db, i) => {
					// Mango indexes are design documents too (language "query"): not views to browse.
					for (const d of designs[i].filter(x => x.language !== 'query')) {
						const ddoc = str(d._id).slice('_design/'.length);
						for (const [view, def] of Object.entries(obj(d.views))) {
							const name = couchViewName(db, ddoc, view);
							viewCache.set(name, { reduce: !!obj(def).reduce, map: str(obj(def).map) });
							tables.push({ schema: VIEWS, name, kind: 'view', rows: 0, bytes: 0, note: obj(def).reduce ? `reduce ${str(obj(def).reduce).slice(0, 12)}` : undefined });
						}
					}
				});
				return { schemas: [DATABASES, VIEWS, SYSTEM], tables };
			},
			shape,
			select,
			count,
			deleteWhere,
			async drop(table: string) {
				if (parseCouchView(table)) throw new Error('A view goes with its design document: delete that in the settings view');
				await json(dbPath(table), 'DELETE');
			},
			request,
			edits,
			async details(table: string) {
				const view = parseCouchView(table);
				if (view) {
					const doc = await json<Json>(docPath(view.db, `_design/${view.ddoc}`));
					return `PUT ${view.db}/_design/${view.ddoc}\n${pretty(doc)}`;
				}
				const [info, design, security] = await Promise.all([json<Json>(dbPath(table)), designDocs(table), call(`${dbPath(table)}/_security`).then(r => (r.status === 200 ? obj(r.json) : null))]);
				const out = [`PUT ${table}${obj(info.props).partitioned ? '?partitioned=true' : ''}`];
				for (const d of design) {
					const rest = { ...d };
					delete rest._rev;
					out.push(`PUT ${table}/${str(d._id)}\n${pretty(rest)}`);
				}
				if (security && Object.keys(security).length) out.push(`PUT ${table}/_security\n${pretty(security)}`);
				return out.join('\n\n');
			},
			admin,
			activity: {
				async sessions() {
					return arr(await json<unknown[]>('_active_tasks'))
						.map(obj)
						.map(taskSession);
				},
				async stop() {
					throw new Error('CouchDB can not stop a single task. A replication stops when its _replicator document is deleted.');
				},
			},
			async ping() {
				const reply = await call('', 'GET', undefined, { timeoutMs: CONNECT_TIMEOUT_MS });
				if (reply.status >= 500) throw new Error(replyError(reply, LABEL));
			},
			cancel: () => api.cancel(),
			close: () => api.close(),
		};
		return restSession(connection, backend);
	},
};
