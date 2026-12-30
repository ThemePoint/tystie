import type { CellValue, Connection, TableChanges, TableShape } from '../../shared/ipc';
import { encodeBody } from '../../shared/searchRequests';
import type { SearchAdminRequest, SearchAdminResponse, SearchAttention, SearchMetric, SearchResourceGroup, SearchTable } from '../../shared/searchAdmin';
import type { HttpReply } from './httpApi';
import {
	arr,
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
import { noWhere, pushNot, type Cond, type Literal, type Where } from './restSql';
import { CONNECT_TIMEOUT_MS, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Typesense (0.25 and later) over its REST API. Collections are tables (schema "collections"), aliases
 * their views; documents are rows named by `id`. SQL conditions become `filter_by`, match('…') a
 * search over the collection's text fields. Synonyms and curation (overrides) are read and written
 * per collection in the settings view, the schema there too (fields added and dropped).
 */

const LABEL = 'Typesense';
const SCHEMA = 'collections';
/** Typesense pages at most this many hits per request. */
const PAGE = 250;

/** A filter value: numbers and booleans bare, text in backticks (Typesense's quotes). */
function value(v: Literal): string {
	if (typeof v === 'number' || typeof v === 'boolean') return String(v);
	const text = String(v ?? '');
	return /^[\w.@-]+$/.test(text) && !/^(true|false)$/i.test(text) ? text : `\`${text.replace(/`/g, '')}\``;
}

/** Conditions as `filter_by`; NOT is pushed into the comparisons, since filter_by has no general NOT. */
export function typesenseFilter(input: Cond): string {
	const cond = pushNot(input);
	switch (cond.op) {
		case 'and':
		case 'or':
			return cond.parts.map(p => `(${typesenseFilter(p)})`).join(cond.op === 'and' ? ' && ' : ' || ');
		case 'not':
			throw new Error('Typesense filters have no NOT for this condition');
		case 'cmp': {
			const op = { '=': ':=', '<>': ':!=', '<': ':<', '<=': ':<=', '>': ':>', '>=': ':>=' }[cond.cmp];
			return `${cond.field}${op}${value(cond.value)}`;
		}
		case 'in': {
			const list = cond.values.filter(v => v !== null).map(value);
			return `${cond.field}:${cond.negate ? '!=' : '='}[${list.join(', ')}]`;
		}
		case 'between':
			return cond.negate ? `(${cond.field}:<${value(cond.low)} || ${cond.field}:>${value(cond.high)})` : `${cond.field}:[${value(cond.low)}..${value(cond.high)}]`;
		case 'null':
			throw new Error('Typesense does not index missing values: IS NULL can not be filtered. Mark the field optional and filter by a value instead.');
		case 'like': {
			if (/^[^%_]+%$/.test(cond.pattern) && !cond.negate) return `${cond.field}:${value(cond.pattern.slice(0, -1))}*`;
			if (!/[%_]/.test(cond.pattern)) return `${cond.field}:${cond.negate ? '!=' : '='}${value(cond.pattern)}`;
			throw new Error(`Typesense filters can't match the pattern ${cond.pattern}. Use 'text%' (a prefix) or match('…') to search.`);
		}
	}
}

const filterOf = (where: Where): string | undefined => (where.cond ? typesenseFilter(where.cond) : (where.native ?? undefined));

interface Collection {
	name: string;
	num_documents?: number;
	fields?: { name: string; type: string; optional?: boolean; facet?: boolean; index?: boolean; sort?: boolean }[];
	default_sorting_field?: string;
	enable_nested_fields?: boolean;
	token_separators?: string[];
	symbols_to_index?: string[];
	created_at?: number;
}

/** A schema field's type as the data view reads it. */
const fieldType = (t: string): string => (/^(int32|int64|float)$/.test(t) ? 'number' : t === 'bool' ? 'boolean' : t.endsWith('[]') ? 'array' : t === 'object' ? 'object' : t === 'string' ? 'string' : t);

export const typesenseDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const key = (endpoint.password ?? '').trim();
		const api = restApi(connection, endpoint, 8108, (): Record<string, string> => ({ 'x-typesense-api-key': key }));
		type Method = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
		const call = (path: string, method: Method = 'GET', body?: unknown, options: { console?: boolean; timeoutMs?: number; contentType?: string } = {}): Promise<HttpReply> =>
			api.request(path, { method, ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}), ...options });
		const json = <T = Json>(path: string, method: Method = 'GET', body?: unknown): Promise<T> => must<T>(call(path, method, body), LABEL);

		let version = '';
		try {
			const debug = await call('debug', 'GET', undefined, { timeoutMs: CONNECT_TIMEOUT_MS });
			if (debug.status === 401) throw new Error('Login failed: the API key was refused. The admin key (or a key allowed to read collections) is needed.');
			if (debug.status >= 200 && debug.status < 300) version = str(obj(debug.json).version);
			else {
				// Scoped keys may not read /debug: /health and /collections tell it is Typesense anyway.
				const health = await call('health', 'GET', undefined, { timeoutMs: CONNECT_TIMEOUT_MS });
				if (health.status !== 200 || !('ok' in obj(health.json))) throw new Error(replyError(health.status === 200 ? debug : health, LABEL));
				await json('collections');
			}
		} catch (err) {
			api.close();
			throw err;
		}
		const matches = namePattern(connection);

		const collections = new Map<string, { c: Collection; at: number }>();
		const aliases = new Map<string, string>();
		async function collectionOf(name: string): Promise<Collection> {
			const hit = collections.get(name);
			if (hit && Date.now() - hit.at < 10_000) return hit.c;
			const c = await json<Collection>(`collections/${enc(name)}`);
			collections.set(name, { c, at: Date.now() });
			return c;
		}

		async function shape(table: string): Promise<RestShape> {
			const c = await collectionOf(table);
			// Wildcard fields (`.*`) and the sub-fields of nested objects are not columns of their own.
			const fields: RestField[] = (c.fields ?? []).filter(f => !f.name.includes('*') && !(c.enable_nested_fields && f.name.includes('.'))).map(f => ({ name: f.name, type: fieldType(f.type) }));
			if (!fields.some(f => f.name === 'id')) fields.unshift({ name: 'id', type: 'string' });
			return { fields, key: ['id'], view: aliases.has(table) || c.name !== table };
		}

		/** The text fields a search goes through. */
		async function queryBy(table: string): Promise<string> {
			const c = await collectionOf(table);
			const text = (c.fields ?? []).filter(f => (f.type === 'string' || f.type === 'string[]' || f.type === 'string*') && f.index !== false && !f.name.includes('*')).map(f => f.name);
			if (!text.length) throw new Error(`${table} has no text fields to search. Filter by a field instead.`);
			return text.join(',');
		}

		/** Up to `limit` hits from `offset` on, in pages of 250 (Typesense's most per request). */
		async function search(table: string, where: Where, extra: Record<string, string>, limit: number, offset: number): Promise<{ hits: Json[]; found: number }> {
			const filter = filterOf(where);
			const base: Record<string, string> = { q: where.match ?? '*', ...(where.match ? { query_by: await queryBy(table) } : {}), ...(filter ? { filter_by: filter } : {}), ...extra };
			const hits: Json[] = [];
			let found = 0;
			let at = offset;
			while (hits.length < limit) {
				const size = Math.min(PAGE, limit - hits.length);
				const params = new URLSearchParams({ ...base, offset: String(at), limit: String(size) });
				const reply = await json<Json>(`collections/${enc(table)}/documents/search?${params}`);
				const page = arr(reply.hits).map(h => obj(obj(h).document));
				found = num(reply.found);
				hits.push(...page);
				at += page.length;
				if (page.length < size) break;
			}
			return { hits, found };
		}

		async function select(spec: SelectSpec): Promise<Grid> {
			const sort = spec.orderBy.map(o => `${o.field}:${o.desc ? 'desc' : 'asc'}`).join(',');
			const extra: Record<string, string> = { ...(sort ? { sort_by: sort } : {}), ...(spec.columns ? { include_fields: [...new Set(['id', ...spec.columns])].join(',') } : {}) };
			const { hits } = await search(spec.table, spec.where, extra, spec.limit + 1, spec.offset);
			return { ...docsGrid(hits.slice(0, spec.limit), ['id']), truncated: hits.length > spec.limit };
		}

		async function count(table: string, where: Where): Promise<number> {
			if (noWhere(where)) return num((await collectionOf(table)).num_documents);
			const filter = filterOf(where);
			const params = new URLSearchParams({ q: where.match ?? '*', per_page: '0', ...(where.match ? { query_by: await queryBy(table) } : {}), ...(filter ? { filter_by: filter } : {}) });
			return num((await json<Json>(`collections/${enc(table)}/documents/search?${params}`)).found);
		}

		async function deleteWhere(table: string, where: Where): Promise<number> {
			if (noWhere(where)) {
				// `id:*` matches every document (Typesense 27+); older servers take truncate=true.
				const all = await call(`collections/${enc(table)}/documents?filter_by=${enc('id:*')}`, 'DELETE');
				if (all.status >= 200 && all.status < 300) return num(obj(all.json).num_deleted);
				return num((await json<Json>(`collections/${enc(table)}/documents?truncate=true`, 'DELETE')).num_deleted);
			}
			if (!where.match) return num((await json<Json>(`collections/${enc(table)}/documents?filter_by=${enc(filterOf(where) ?? '')}`, 'DELETE')).num_deleted);
			// A search: its hits by id, in rounds.
			let deleted = 0;
			for (let round = 0; round < 1000; round++) {
				const { hits } = await search(table, where, { include_fields: 'id' }, PAGE, 0);
				if (!hits.length) break;
				deleted += num((await json<Json>(`collections/${enc(table)}/documents?filter_by=${enc(`id:[${hits.map(h => value(str(h.id))).join(',')}]`)}`, 'DELETE')).num_deleted);
			}
			return deleted;
		}

		/** JSONL answers (import, export) as their lines' objects. */
		const lines = (text: string): unknown[] =>
			text
				.split('\n')
				.filter(l => l.trim())
				.map(l => safeJson(l) ?? { line: l });

		function searchGrid(o: Json, maxRows: number): Grid {
			const hits = arr(o.hits).map(obj);
			const found = num(o.found);
			const facets = arr(o.facet_counts).flatMap(f => arr(obj(f).counts).map(c => ({ field: str(obj(f).field_name), value: obj(c).value, count: num(obj(c).count) })));
			if (!hits.length && facets.length) return facetGrid(facets, `${found.toLocaleString('en')} matching documents`);
			if (!hits.length && o.found !== undefined) return { columns: ['found'], rows: [[found]] };
			const docs = hits.map(h => ({ ...obj(h.document), ...(h.text_match !== undefined ? { _text_match: h.text_match } : {}), ...(h.curated ? { _curated: true } : {}) }));
			const notices = [`${hits.length.toLocaleString('en')} of ${found.toLocaleString('en')} hits in ${num(o.search_time_ms)} ms`];
			if (facets.length) notices.push('The answer has facets too. Send per_page=0 to see them as the table.');
			return { ...docsGrid(docs, ['id']), truncated: hits.length >= maxRows && found > hits.length, notices };
		}

		async function request(method: string, path: string, body: string | undefined, maxRows: number): Promise<Grid> {
			let clean = path.replace(/^\/+/, '');
			const [head, query = ''] = clean.split('?', 2);
			const segments = head.split('/');
			// Searches without a page size get the console's row limit (at most 250, Typesense's own limit).
			if (segments.at(-1) === 'search' && method === 'GET') {
				const params = new URLSearchParams(query);
				if (!params.has('per_page') && !params.has('limit')) params.set('per_page', String(Math.min(PAGE, maxRows)));
				if (!params.has('q')) params.set('q', '*');
				clean = `${head}?${params}`;
			}
			// Imports take JSON lines: a JSON array in the console is sent as such.
			let data: string | undefined;
			if (segments.at(-1) === 'import' && body?.trim()) {
				const parsed = safeJson(body.trim());
				data = Array.isArray(parsed) ? parsed.map(d => JSON.stringify(d)).join('\n') : body.trim();
			} else data = encodeBody(clean, body);
			const reply = await call(clean, method as Method, data, { console: true, ...(segments.at(-1) === 'import' ? { contentType: 'text/plain' } : {}) });
			if (method === 'HEAD') return { columns: ['status'], rows: [[reply.status]] };
			if (reply.status < 200 || reply.status >= 300) throw new Error(replyError({ ...reply, json: reply.json ?? safeJson(reply.text) }, LABEL));
			if (method !== 'GET') collections.clear();
			const parsed = reply.json ?? safeJson(reply.text);
			if (parsed === undefined && reply.text.includes('\n')) {
				const items = lines(reply.text);
				if (segments.at(-1) === 'import') {
					const failed = items.filter(i => obj(i).success === false);
					return { ...listGrid(items), affected: items.length - failed.length, ...(failed.length ? { notices: [`${failed.length} of ${items.length} documents failed: ${str(obj(failed[0]).error)}`] } : {}) };
				}
				return docsGrid(items, ['id']);
			}
			if (parsed === undefined && segments.at(-1) === 'export') return docsGrid(lines(reply.text), ['id']);
			const o = obj(parsed);
			if (Array.isArray(o.hits)) return searchGrid(o, maxRows);
			if (Array.isArray(o.results) && segments[0] === 'multi_search') {
				const grids = arr(o.results).map(r => (obj(r).error ? { columns: ['error'], rows: [[obj(r).error]] } : searchGrid(obj(r), maxRows)));
				const columns = ['search', ...new Set(grids.flatMap(g => g.columns))];
				return { columns, rows: grids.flatMap((g, i) => g.rows.map(r => columns.map(c => (c === 'search' ? i + 1 : r[g.columns.indexOf(c)])))) };
			}
			if (segments[0] === 'collections' && segments.length === 1 && Array.isArray(parsed))
				return listGrid(parsed.map(c => ({ name: obj(c).name, num_documents: obj(c).num_documents, fields: arr(obj(c).fields).length, default_sorting_field: obj(c).default_sorting_field || null, created_at: obj(c).created_at })));
			if (Array.isArray(o.aliases)) return listGrid(o.aliases);
			if (Array.isArray(o.synonyms)) return listGrid(o.synonyms);
			if (Array.isArray(o.overrides)) return listGrid(o.overrides);
			// Keys: the value is a secret, its prefix is enough.
			if (Array.isArray(o.keys)) return listGrid(o.keys.map(k => ({ ...obj(k), value: obj(k).value ? `${str(obj(k).value).slice(0, 6)}…` : obj(k).value_prefix })));
			if (typeof o.num_deleted === 'number') return { columns: ['num_deleted'], rows: [[o.num_deleted]], affected: o.num_deleted };
			if (segments[0] === 'collections' && segments.length === 2 && Array.isArray(o.fields)) return listGrid(o.fields);
			return jsonGrid(parsed);
		}

		async function edits(table: string, _shape: TableShape, changes: TableChanges) {
			const c = await collectionOf(table);
			const types = new Map((c.fields ?? []).map(f => [f.name, fieldType(f.type)]));
			const idOf = (k: Record<string, CellValue>): string => {
				const id = k?.id;
				if (id === null || id === undefined || id === '') throw new Error('A document is not identified by its id');
				return id;
			};
			const typed = (values: Record<string, CellValue>, insert: boolean): Json => {
				const doc: Json = {};
				for (const [column, text] of Object.entries(values ?? {})) {
					if (column === 'id' && !insert) throw new Error("A document's id can't be changed. Add a new document instead.");
					if (column === 'id') {
						if (text) doc.id = text;
						continue;
					}
					if (column.startsWith('_')) continue;
					doc[column] = typedValue(text, types.get(column) ?? 'unknown', column);
				}
				return doc;
			};
			const updates = (changes.updates ?? []).filter(u => Object.keys(u.values ?? {}).length).map(u => ({ id: idOf(u.key), ...typed(u.values, false) }));
			const inserts = (changes.inserts ?? []).map(i => typed(Object.fromEntries(Object.entries(i.values ?? {}).filter(([, v]) => v !== null && v !== '')), true));
			const deletes = (changes.deletes ?? []).map(d => idOf(d.key));
			const path = `collections/${enc(table)}/documents`;
			const preview = [
				...(deletes.length ? [`DELETE ${path}?filter_by=id:[${deletes.map(value).join(',')}]`] : []),
				...updates.map(u => `PATCH ${path}/${enc(u.id)}\n${pretty({ ...u, id: undefined })}`),
				...inserts.map(i => `POST ${path}\n${pretty(i)}`),
			];
			async function importLines(docs: Json[], action: 'update' | 'create'): Promise<void> {
				const reply = await call(`${path}/import?action=${action}`, 'POST', docs.map(d => JSON.stringify(d)).join('\n'), { contentType: 'text/plain' });
				if (reply.status < 200 || reply.status >= 300) throw new Error(replyError(reply, LABEL));
				const failed = lines(reply.text)
					.map(obj)
					.map((r, i) => ({ r, i }))
					.filter(x => x.r.success === false);
				if (failed.length) throw new Error(`${failed.length} of ${docs.length} documents were not saved (Typesense has no transactions, the others are). First: ${str(failed[0].r.error)}`);
			}
			return {
				preview,
				async apply() {
					if (deletes.length) await json(`${path}?filter_by=${enc(`id:[${deletes.map(value).join(',')}]`)}`, 'DELETE');
					if (updates.length) await importLines(updates, 'update');
					if (inserts.length) await importLines(inserts, 'create');
					collections.delete(table);
				},
			};
		}

		// ---- admin

		async function overview(): Promise<SearchAdminResponse> {
			const [health, metrics, stats, list, aliasList, keys] = await Promise.all([
				call('health').then(r => obj(r.json)),
				json<Json>('metrics.json').catch(() => null),
				json<Json>('stats.json').catch(() => null),
				json<Collection[]>('collections'),
				json<Json>('aliases').catch(() => ({ aliases: [] }) as Json),
				json<Json>('keys').catch((err: Error) => err),
			]);
			const memUsed = num(metrics?.system_memory_used_bytes);
			const memTotal = num(metrics?.system_memory_total_bytes);
			const diskUsed = num(metrics?.system_disk_used_bytes);
			const diskTotal = num(metrics?.system_disk_total_bytes);
			const shown = list.filter(c => matches(c.name));
			const out: SearchMetric[] = [
				{ id: 'health', value: health.ok === true ? 'ok' : str(health.resource_error) || 'not ok', unit: 'text' },
				{ id: 'collections', value: shown.length, unit: 'count' },
				{ id: 'documents', value: shown.reduce((sum, c) => sum + num(c.num_documents), 0), unit: 'count' },
				...(metrics ? [{ id: 'typesenseMemory', value: num(metrics.typesense_memory_active_bytes), unit: 'bytes' as const }] : []),
				...(memTotal ? [{ id: 'systemMemory', value: memUsed, unit: 'bytes' as const, max: memTotal }] : []),
				...(diskTotal ? [{ id: 'disk', value: diskUsed, unit: 'bytes' as const, max: diskTotal }] : []),
				...(stats
					? [
							{ id: 'searchesPerSecond', value: Number(stats.search_requests_per_second ?? 0), unit: 'text' as const },
							{ id: 'searchLatency', value: `${Number(stats.search_latency_ms ?? 0).toFixed(1)} ms`, unit: 'text' as const },
							{ id: 'pendingWrites', value: num(stats.pending_write_batches), unit: 'count' as const },
						]
					: []),
			];
			const attention: SearchAttention[] = [];
			if (health.ok !== true) attention.push({ kind: 'unhealthy', tone: 'danger', n: 1, detail: str(health.resource_error) || 'health: not ok' });
			if (memTotal && memUsed / memTotal > 0.9) attention.push({ kind: 'heapFull', tone: 'warn', n: memUsed / memTotal });
			if (stats && num(stats.pending_write_batches) > 0) attention.push({ kind: 'queuedTasks', tone: 'quiet', n: num(stats.pending_write_batches) });
			const tables: SearchTable[] = [
				{
					id: 'collections',
					columns: ['name', 'documents', 'fields', 'defaultSort', 'created'],
					numeric: ['documents', 'fields'],
					rows: shown.map(c => [c.name, num(c.num_documents), (c.fields ?? []).length, c.default_sorting_field || null, c.created_at ? new Date(c.created_at * 1000).toISOString().slice(0, 10) : null]),
				},
				{ id: 'aliases', columns: ['name', 'collection'], numeric: [], rows: arr(aliasList.aliases).map(a => [str(obj(a).name), str(obj(a).collection_name)]) },
				keys instanceof Error
					? { id: 'keys', columns: [], numeric: [], rows: [], error: keys.message }
					: {
							id: 'keys',
							columns: ['description', 'key', 'actions', 'collections', 'expires'],
							numeric: [],
							rows: arr(keys.keys)
								.map(obj)
								.map(k => [
									str(k.description) || String(k.id ?? ''),
									`${str(k.value_prefix)}…`,
									arr(k.actions).join(', '),
									arr(k.collections).join(', '),
									num(k.expires_at) && num(k.expires_at) < 64_000_000_000 ? new Date(num(k.expires_at) * 1000).toISOString().slice(0, 10) : null,
								]),
						},
			];
			return { op: 'overview', overview: { metrics: out, attention, tables } };
		}

		/** A synonym or override as its JSON (without the id, which is the item's name). */
		const body = (item: Json): string => pretty(Object.fromEntries(Object.entries(item).filter(([k]) => k !== 'id')));
		async function group(id: 'synonyms' | 'overrides', table: string): Promise<SearchResourceGroup> {
			const writable = !connection.readOnly;
			const template = id === 'synonyms' ? pretty({ synonyms: ['sneaker', 'trainer', 'running shoe'] }) : pretty({ rule: { query: 'jacket', match: 'exact' }, includes: [{ id: 'document-id', position: 1 }], excludes: [] });
			const reply = await call(`collections/${enc(table)}/${id}`);
			if (reply.status === 404) return { id, items: [], writable: false, creatable: false, deletable: false, error: 'Not available on this server (Typesense 30 keeps them in synonym and curation sets).' };
			if (reply.status < 200 || reply.status >= 300) return { id, items: [], writable: false, creatable: false, deletable: false, error: replyError(reply, LABEL) };
			const items = arr(obj(reply.json)[id]).map(obj);
			return {
				id,
				writable,
				creatable: writable,
				deletable: writable,
				template,
				items: items.map(i => ({
					id: str(i.id),
					json: body(i),
					summary: id === 'synonyms' ? `${i.root ? `${str(i.root)} → ` : ''}${arr(i.synonyms).join(', ')}` : `${str(obj(i.rule).query) || str(obj(i.rule).filter_by)} (${str(obj(i.rule).match) || 'filter'})`,
				})),
			};
		}

		async function resources(table: string): Promise<SearchResourceGroup[]> {
			const target = aliases.get(table);
			if (target) {
				return [{ id: 'alias', writable: !connection.readOnly, creatable: false, deletable: false, items: [{ id: table, json: pretty({ collection_name: target }), summary: target }] }];
			}
			const c = await collectionOf(table);
			const schema = { fields: c.fields, default_sorting_field: c.default_sorting_field, enable_nested_fields: c.enable_nested_fields, token_separators: c.token_separators, symbols_to_index: c.symbols_to_index };
			return [
				{ id: 'schema', writable: !connection.readOnly, creatable: false, deletable: false, items: [{ id: table, json: pretty(schema), summary: `${(c.fields ?? []).length} fields` }] },
				await group('synonyms', table),
				await group('overrides', table),
			];
		}

		/** The schema as edited: new fields added, removed ones dropped, changed ones dropped and added again. */
		async function saveSchema(table: string, text: string): Promise<void> {
			const next = obj(JSON.parse(text));
			const current = await collectionOf(table);
			const before = current.fields ?? [];
			const after = arr(next.fields).map(obj);
			const changed: Json[] = [];
			for (const f of before) if (!after.some(a => a.name === f.name)) changed.push({ name: f.name, drop: true });
			for (const a of after) {
				const old = before.find(f => f.name === a.name);
				if (!old) changed.push(a);
				else if (JSON.stringify(Object.entries(old).sort()) !== JSON.stringify(Object.entries({ ...old, ...a }).sort())) changed.push({ name: a.name, drop: true }, a);
			}
			const others = Object.keys(next).filter(k => k !== 'fields' && next[k] !== undefined && JSON.stringify(next[k]) !== JSON.stringify(current[k as keyof Collection]));
			if (others.length) throw new Error(`Only the fields can be changed after a collection was created, not ${others.join(', ')}`);
			if (!changed.length) return;
			await json(`collections/${enc(table)}`, 'PATCH', { fields: changed });
			collections.delete(table);
		}

		async function admin(request: SearchAdminRequest): Promise<SearchAdminResponse> {
			switch (request.op) {
				case 'overview':
					return overview();
				case 'resources':
					return { op: 'resources', groups: await resources(request.table) };
				case 'saveResource': {
					let parsed: Json;
					try {
						parsed = obj(JSON.parse(request.json));
					} catch (err) {
						throw new Error(`Not valid JSON: ${(err as Error).message}`);
					}
					if (request.group === 'schema') await saveSchema(request.table, request.json);
					else if (request.group === 'alias') await json(`aliases/${enc(request.table)}`, 'PUT', { collection_name: str(parsed.collection_name) });
					else if (request.group === 'synonyms' || request.group === 'overrides') {
						const id = request.id ?? str(parsed.id);
						if (!id) throw new Error('A new entry needs an id: add "id" to the JSON');
						const rest = { ...parsed };
						delete rest.id;
						await json(`collections/${enc(request.table)}/${request.group}/${enc(id)}`, 'PUT', rest);
					} else throw new Error('This can not be changed here');
					return { op: 'done' };
				}
				case 'deleteResource':
					if (request.group !== 'synonyms' && request.group !== 'overrides') throw new Error('This can not be deleted here');
					await json(`collections/${enc(request.table)}/${request.group}/${enc(request.id)}`, 'DELETE');
					return { op: 'done' };
			}
		}

		const backend: RestBackend = {
			serverVersion: `${LABEL}${version ? ` ${version}` : ''}`,
			async tables() {
				const [list, aliasList] = await Promise.all([json<Collection[]>('collections'), json<Json>('aliases').catch(() => ({ aliases: [] }) as Json)]);
				aliases.clear();
				const tables: RestTable[] = list.filter(c => matches(c.name)).map(c => ({ schema: SCHEMA, name: c.name, kind: 'table', rows: num(c.num_documents), bytes: 0 }));
				for (const a of arr(aliasList.aliases).map(obj)) {
					const name = str(a.name);
					const target = str(a.collection_name);
					aliases.set(name, target);
					if (matches(name)) tables.push({ schema: SCHEMA, name, kind: 'view', rows: num(list.find(c => c.name === target)?.num_documents), bytes: 0, note: `→ ${target}` });
				}
				return { schemas: [SCHEMA], tables };
			},
			shape,
			select,
			count,
			deleteWhere,
			async drop(table: string) {
				if (aliases.has(table)) await json(`aliases/${enc(table)}`, 'DELETE');
				else await json(`collections/${enc(table)}`, 'DELETE');
				collections.delete(table);
			},
			request,
			edits,
			async details(table: string) {
				const target = aliases.get(table);
				if (target) return `PUT aliases/${table}\n${pretty({ collection_name: target })}`;
				const c = await collectionOf(table);
				const definition: Json = { ...c };
				delete definition.num_documents;
				delete definition.created_at;
				const out = [`POST collections\n${pretty(definition)}`];
				for (const id of ['synonyms', 'overrides'] as const) {
					const reply = await call(`collections/${enc(table)}/${id}`);
					for (const item of arr(obj(reply.json)[id]).map(obj)) out.push(`PUT collections/${table}/${id}/${str(item.id)}\n${body(item)}`);
				}
				return out.join('\n\n');
			},
			admin,
			async ping() {
				const reply = await call('health', 'GET', undefined, { timeoutMs: CONNECT_TIMEOUT_MS });
				if (reply.status >= 500 || reply.status === 401) throw new Error(replyError(reply, LABEL));
			},
			cancel: () => api.cancel(),
			close: () => api.close(),
		};
		return restSession(connection, backend);
	},
};
