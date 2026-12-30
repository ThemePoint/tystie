import type { ActivitySession, CellValue, Connection, TableChanges, TableShape } from '../../shared/ipc';
import { encodeBody } from '../../shared/searchRequests';
import type { SearchAdminRequest, SearchAdminResponse, SearchAttention, SearchMetric, SearchResourceGroup, SearchTable } from '../../shared/searchAdmin';
import type { HttpReply } from './httpApi';
import {
	arr,
	docsGrid,
	enc,
	facetGrid,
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
	waitFor,
	type Grid,
	type Json,
	type RestBackend,
	type RestField,
	type RestShape,
	type RestTable,
	type SelectSpec,
} from './restCommon';
import { noWhere, type Cond, type Literal, type Where } from './restSql';
import { CONNECT_TIMEOUT_MS, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Meilisearch 1.x over its REST API. Indexes are tables (schema "indexes"), their documents rows with
 * the primary key first. Filters and sorts need the attributes to be filterable / sortable (the
 * server says so otherwise). Writes are tasks: tystie waits for them and reports how they ended.
 * The activity tab lists queued, running and recently failed tasks (cancel stops one).
 */

const LABEL = 'Meilisearch';
const SCHEMA = 'indexes';
/** How long a write waits for its task before it is reported as still running. */
const TASK_WAIT_MS = 60_000;

interface Task {
	uid: number;
	indexUid: string | null;
	status: 'enqueued' | 'processing' | 'succeeded' | 'failed' | 'canceled';
	type: string;
	details?: Json;
	error?: { message?: string; code?: string } | null;
	enqueuedAt?: string;
	startedAt?: string | null;
	finishedAt?: string | null;
}

/** A filter value: numbers and booleans bare, text in double quotes. */
function value(v: Literal): string {
	if (typeof v === 'number' || typeof v === 'boolean') return String(v);
	return `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Conditions as a Meilisearch filter expression. */
export function meiliFilter(cond: Cond): string {
	switch (cond.op) {
		case 'and':
		case 'or':
			return cond.parts.map(p => `(${meiliFilter(p)})`).join(cond.op === 'and' ? ' AND ' : ' OR ');
		case 'not':
			return `NOT (${meiliFilter(cond.part)})`;
		case 'cmp':
			return `${cond.field} ${cond.cmp === '<>' ? '!=' : cond.cmp} ${value(cond.value)}`;
		case 'in':
			return `${cond.field} ${cond.negate ? 'NOT IN' : 'IN'} [${cond.values
				.filter(v => v !== null)
				.map(value)
				.join(', ')}]`;
		case 'between': {
			const range = `${cond.field} ${value(cond.low)} TO ${value(cond.high)}`;
			return cond.negate ? `NOT (${range})` : range;
		}
		case 'null':
			// SQL's NULL: missing or null.
			return cond.negate ? `(${cond.field} EXISTS AND ${cond.field} IS NOT NULL)` : `(${cond.field} NOT EXISTS OR ${cond.field} IS NULL)`;
		case 'like': {
			const p = cond.pattern;
			const plain = (s: string): boolean => !/[%_]/.test(s);
			let expr: string;
			if (/^[^%_]*%$/.test(p)) expr = `${cond.field} STARTS WITH ${value(p.slice(0, -1))}`;
			else if (/^%[^%_]*%$/.test(p)) expr = `${cond.field} CONTAINS ${value(p.slice(1, -1))}`;
			else if (plain(p)) expr = `${cond.field} = ${value(p)}`;
			else throw new Error(`Meilisearch filters can't match the pattern ${p}. Use 'text%' (STARTS WITH) or '%text%' (CONTAINS), or match('…') to search.`);
			return cond.negate ? `NOT (${expr})` : expr;
		}
	}
}

const filterOf = (where: Where): string | undefined => (where.cond ? meiliFilter(where.cond) : (where.native ?? undefined));

/** `pk = 'a'` or `pk in ('a', 'b')` alone: documents by id (the primary key is rarely filterable). */
export function idsOf(where: Where, pk: string | undefined): string[] | null {
	const c = where.cond;
	if (!pk || !c || where.match) return null;
	if (c.op === 'cmp' && c.cmp === '=' && c.field === pk && c.value !== null) return [String(c.value)];
	if (c.op === 'in' && !c.negate && c.field === pk && c.values.length <= 100) return c.values.filter(v => v !== null).map(String);
	return null;
}

/** `filterableAttributes` → `filterable-attributes`, the path of one setting. */
const kebab = (name: string): string => name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`);

export const meilisearchDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const key = connection.auth === 'password' ? (endpoint.password ?? '').trim() : '';
		const api = restApi(connection, endpoint, 7700, (): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {}));
		type Method = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
		const call = (path: string, method: Method = 'GET', body?: unknown, options: { console?: boolean; timeoutMs?: number } = {}): Promise<HttpReply> =>
			api.request(path, { method, ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}), ...options });
		const json = <T = Json>(path: string, method: Method = 'GET', body?: unknown): Promise<T> => must<T>(call(path, method, body), LABEL);

		let version: string;
		try {
			const reply = await call('version', 'GET', undefined, { timeoutMs: CONNECT_TIMEOUT_MS });
			if (reply.status === 401 || reply.status === 403)
				throw new Error(key ? 'Login failed: the API key was refused. Use the master key or an admin key.' : 'This Meilisearch needs an API key: choose the login API token and enter the master key or an admin key.');
			if (reply.status === 404) throw new Error('This does not look like Meilisearch (GET /version answered 404)');
			if (reply.status < 200 || reply.status >= 300) throw new Error(replyError(reply, LABEL));
			version = str(obj(reply.json).pkgVersion);
			if (!version) throw new Error('This does not look like Meilisearch (GET /version gave no version)');
		} catch (err) {
			api.close();
			throw err;
		}
		const [major, minor] = version.split('.').map(Number);
		/** documents/fetch with a filter and POST documents/delete with a filter came with 1.2. */
		const v12 = major > 1 || (major === 1 && minor >= 2);
		const matches = namePattern(connection);

		async function task(uid: number, wait: number = TASK_WAIT_MS): Promise<Task> {
			return waitFor(
				() => json<Task>(`tasks/${uid}`),
				t => t.status !== 'enqueued' && t.status !== 'processing',
				wait,
			);
		}
		/** Waits for the task of a write; throws its error when it failed. */
		async function settle(reply: Json, what: string): Promise<Task> {
			const uid = reply.taskUid ?? reply.uid;
			if (typeof uid !== 'number') return { uid: -1, indexUid: null, status: 'succeeded', type: what };
			const t = await task(uid);
			if (t.status === 'failed') throw new Error(`${what} failed (task ${uid}): ${t.error?.message ?? 'unknown error'}`);
			if (t.status === 'canceled') throw new Error(`${what} was canceled (task ${uid})`);
			if (t.status !== 'succeeded') throw new Error(`${what} is still running as task ${uid}. Its result shows on the activity tab.`);
			return t;
		}

		const fieldCache = new Map<string, { shape: RestShape; at: number }>();
		let maxTotalHits: number | null = null;

		async function shape(table: string): Promise<RestShape> {
			const hit = fieldCache.get(table);
			if (hit && Date.now() - hit.at < 10_000) return hit.shape;
			const [index, stats, sample] = await Promise.all([
				json<Json>(`indexes/${enc(table)}`),
				json<Json>(`indexes/${enc(table)}/stats`).catch(() => ({}) as Json),
				json<Json>(`indexes/${enc(table)}/documents?limit=20`).catch(() => ({}) as Json),
			]);
			const pk = str(index.primaryKey);
			const inferred = inferFields(arr(sample.results));
			const fields: RestField[] = [...inferred];
			for (const name of Object.keys(obj(stats.fieldDistribution))) if (!fields.some(f => f.name === name)) fields.push({ name, type: 'unknown' });
			const result: RestShape = { fields, key: pk ? [pk] : [], view: false };
			fieldCache.set(table, { shape: result, at: Date.now() });
			return result;
		}

		async function totalHitsCap(): Promise<number> {
			return (maxTotalHits ??= 1000);
		}

		/** One page: the documents endpoint where nothing is searched or sorted, else a search. */
		async function select(spec: SelectSpec): Promise<Grid> {
			const { key } = await shape(spec.table);
			const filter = filterOf(spec.where);
			const fields = spec.columns ? [...new Set([...key, ...spec.columns])] : undefined;
			const notices: string[] = [];
			let docs: unknown[];
			const ids = idsOf(spec.where, key[0]);
			if (ids) {
				const found = await Promise.all(ids.map(id => call(`indexes/${enc(spec.table)}/documents/${enc(id)}${fields ? `?fields=${enc(fields.join(','))}` : ''}`).then(r => (r.status === 200 ? r.json : null))));
				docs = found.filter(Boolean).slice(spec.offset);
			} else if (!spec.where.match && !spec.orderBy.length) {
				if (filter && !v12) throw new Error("Filtering documents without a search needs Meilisearch 1.2 or later. Add match('') to filter through a search.");
				const reply = v12
					? await json<Json>(`indexes/${enc(spec.table)}/documents/fetch`, 'POST', { offset: spec.offset, limit: spec.limit + 1, ...(fields ? { fields } : {}), ...(filter ? { filter } : {}) })
					: await json<Json>(`indexes/${enc(spec.table)}/documents?offset=${spec.offset}&limit=${spec.limit + 1}${fields ? `&fields=${enc(fields.join(','))}` : ''}`);
				docs = arr(reply.results);
			} else {
				const cap = await totalHitsCap();
				if (spec.offset + spec.limit > cap) notices.push(`A search returns at most ${cap.toLocaleString('en')} hits (the index setting pagination.maxTotalHits).`);
				const reply = await json<Json>(`indexes/${enc(spec.table)}/search`, 'POST', {
					q: spec.where.match ?? '',
					offset: spec.offset,
					limit: spec.limit + 1,
					...(filter ? { filter } : {}),
					...(spec.orderBy.length ? { sort: spec.orderBy.map(o => `${o.field}:${o.desc ? 'desc' : 'asc'}`) } : {}),
					...(fields ? { attributesToRetrieve: fields } : {}),
				});
				docs = arr(reply.hits);
			}
			const grid = docsGrid(docs.slice(0, spec.limit), key);
			return { ...grid, truncated: docs.length > spec.limit, ...(notices.length ? { notices } : {}) };
		}

		async function count(table: string, where: Where): Promise<number> {
			if (noWhere(where)) return num((await json<Json>(`indexes/${enc(table)}/stats`)).numberOfDocuments);
			const pk = (await shape(table)).key[0];
			const ids = idsOf(where, pk);
			if (ids) return (await Promise.all(ids.map(id => call(`indexes/${enc(table)}/documents/${enc(id)}?fields=${enc(pk)}`)))).filter(r => r.status === 200).length;
			const filter = filterOf(where);
			if (!where.match && v12) return num((await json<Json>(`indexes/${enc(table)}/documents/fetch`, 'POST', { limit: 0, filter })).total);
			const reply = await json<Json>(`indexes/${enc(table)}/search`, 'POST', { q: where.match ?? '', hitsPerPage: 0, page: 1, ...(filter ? { filter } : {}) });
			return num(reply.totalHits ?? reply.estimatedTotalHits);
		}

		async function deleteWhere(table: string, where: Where): Promise<number> {
			if (noWhere(where)) return num((await settle(await json<Json>(`indexes/${enc(table)}/documents`, 'DELETE'), 'Deleting the documents')).details?.deletedDocuments);
			const ids = idsOf(where, (await shape(table)).key[0]);
			if (ids) return num((await settle(await json<Json>(`indexes/${enc(table)}/documents/delete-batch`, 'POST', ids), 'Deleting the documents')).details?.deletedDocuments);
			const filter = filterOf(where);
			if (!where.match) {
				if (!v12) throw new Error('Deleting by filter needs Meilisearch 1.2 or later');
				return num((await settle(await json<Json>(`indexes/${enc(table)}/documents/delete`, 'POST', { filter }), 'Deleting the documents')).details?.deletedDocuments);
			}
			// A search: its hits by id, page by page.
			const { key } = await shape(table);
			if (!key.length) throw new Error('The index has no primary key yet');
			let deleted = 0;
			for (let round = 0; round < 1000; round++) {
				const hits = arr((await json<Json>(`indexes/${enc(table)}/search`, 'POST', { q: where.match, limit: 1000, attributesToRetrieve: key, ...(filter ? { filter } : {}) })).hits);
				if (!hits.length) break;
				deleted += num(
					(
						await settle(
							await json<Json>(
								`indexes/${enc(table)}/documents/delete-batch`,
								'POST',
								hits.map(h => obj(h)[key[0]]),
							),
							'Deleting the documents',
						)
					).details?.deletedDocuments,
				);
			}
			return deleted;
		}

		/** A search answer as rows: hits, else its facets, else its count. */
		function searchGrid(o: Json, key: string[], maxRows: number): Grid {
			const hits = arr(o.hits);
			const total = o.totalHits ?? o.estimatedTotalHits;
			const facets = Object.entries(obj(o.facetDistribution)).flatMap(([field, values]) => Object.entries(obj(values)).map(([v, n]) => ({ field, value: v, count: num(n) })));
			if (!hits.length && facets.length) return facetGrid(facets, typeof total === 'number' ? `${total.toLocaleString('en')}${o.totalHits === undefined ? ' (estimated)' : ''} matching documents` : undefined);
			if (!hits.length && typeof total === 'number') return { columns: ['totalHits'], rows: [[total]] };
			const grid = docsGrid(hits, key);
			const notices = [`${hits.length.toLocaleString('en')} of ${typeof total === 'number' ? `${total.toLocaleString('en')}${o.totalHits === undefined ? ' (estimated)' : ''}` : '?'} hits in ${num(o.processingTimeMs)} ms`];
			if (facets.length) notices.push('The answer has facets too. Send "limit": 0 to see them as the table.');
			return { ...grid, truncated: hits.length >= maxRows && typeof total === 'number' && total > hits.length, notices };
		}

		async function request(method: string, path: string, body: string | undefined, maxRows: number): Promise<Grid> {
			const clean = path.replace(/^\/+/, '');
			let data = encodeBody(clean, body);
			const segments = clean.split('?')[0].split('/');
			// Searches without a limit get the console's row limit instead of 20 hits.
			if (method === 'POST' && segments.at(-1) === 'search' && data) {
				const parsed = obj(JSON.parse(data));
				if (!('limit' in parsed) && !('hitsPerPage' in parsed)) data = JSON.stringify({ ...parsed, limit: maxRows });
			} else if (method === 'POST' && segments.at(-1) === 'search' && !data) data = JSON.stringify({ limit: maxRows });
			const reply = await api.request(clean, { method: method as Method, ...(data !== undefined ? { body: data } : {}), console: true });
			if (method === 'HEAD') return { columns: ['status'], rows: [[reply.status]] };
			if (reply.status < 200 || reply.status >= 300) throw new Error(replyError(reply, LABEL));
			if (method !== 'GET') fieldCache.clear();
			const o = reply.json ?? safeJson(reply.text);
			const answer = obj(o);
			// A write: its task, waited for a while.
			if (typeof answer.taskUid === 'number') {
				const t = await task(answer.taskUid, 30_000);
				if (t.status === 'failed') throw new Error(`Task ${t.uid} (${t.type}) failed: ${t.error?.message ?? 'unknown error'}`);
				const affected = num(t.details?.deletedDocuments) + num(t.details?.indexedDocuments);
				return {
					...listGrid([{ taskUid: t.uid, indexUid: t.indexUid, status: t.status, type: t.type, details: t.details ?? null }]),
					...(affected ? { affected } : {}),
					...(t.status !== 'succeeded' ? { notices: [`Task ${t.uid} is ${t.status}. It goes on in the background (activity tab).`] } : {}),
				};
			}
			if (Array.isArray(answer.hits)) {
				const index = segments[0] === 'indexes' ? segments[1] : '';
				return searchGrid(answer, index ? ((await shape(index).catch(() => null))?.key ?? []) : [], maxRows);
			}
			if (Array.isArray(answer.results) && segments[0] === 'multi-search') {
				const parts = arr(answer.results).map(obj);
				const grids = parts.map(p => searchGrid(p, [], maxRows));
				const columns = ['indexUid', ...new Set(grids.flatMap(g => g.columns))];
				return { columns, rows: grids.flatMap((g, i) => g.rows.map(r => columns.map(c => (c === 'indexUid' ? parts[i].indexUid : r[g.columns.indexOf(c)])))) };
			}
			if (Array.isArray(answer.results)) {
				const index = segments[0] === 'indexes' && segments[2] === 'documents' ? segments[1] : '';
				const key = index ? ((await shape(index).catch(() => null))?.key ?? []) : [];
				const grid = segments[0] === 'keys' ? listGrid(arr(answer.results).map(k => ({ ...obj(k), key: `${str(obj(k).key).slice(0, 8)}…` }))) : docsGrid(arr(answer.results), key);
				return typeof answer.total === 'number' ? { ...grid, notices: [`${arr(answer.results).length.toLocaleString('en')} of ${answer.total.toLocaleString('en')}`] } : grid;
			}
			// A key's value is a secret: shown cut short, like in the overview.
			if (segments[0] === 'keys' && typeof answer.key === 'string') return listGrid([{ ...answer, key: `${answer.key.slice(0, 8)}…` }]);
			// Settings: one row per setting.
			if (segments.at(-1) === 'settings' && !Array.isArray(o)) return { columns: ['setting', 'value'], rows: Object.entries(answer).map(([k, v]) => [k, v]) };
			if (segments.at(-1) === 'stats' && 'numberOfDocuments' in answer) return listGrid([answer]);
			return jsonGrid(o);
		}

		async function edits(table: string, tableShape: TableShape, changes: TableChanges) {
			const { key, fields } = await shape(table);
			const pk = key[0];
			if (!pk) throw new Error('The index has no primary key yet: add documents with one first');
			const types = new Map(fields.map(f => [f.name, f.type]));
			const idOf = (k: Record<string, CellValue>): string => {
				const id = k?.[pk];
				if (id === null || id === undefined || id === '') throw new Error(`A document is not identified by its ${pk}`);
				return id;
			};
			const typed = (values: Record<string, CellValue>): Json => {
				const doc: Json = {};
				for (const [column, text] of Object.entries(values ?? {})) {
					if (column === pk) throw new Error(`A document's ${pk} can't be changed. Add a new document instead.`);
					doc[column] = typedValue(text, types.get(column) ?? 'unknown', column);
				}
				return doc;
			};
			// The primary key as the documents have it (numbers stay numbers).
			const pkValue = (id: string): unknown => (types.get(pk) === 'number' && /^-?\d+$/.test(id) ? Number(id) : id);
			const updates = (changes.updates ?? []).filter(u => Object.keys(u.values ?? {}).length).map(u => ({ [pk]: pkValue(idOf(u.key)), ...typed(u.values) }));
			const inserts = (changes.inserts ?? []).map(i => {
				const values = Object.fromEntries(Object.entries(i.values ?? {}).filter(([, v]) => v !== null && v !== ''));
				const id = values[pk];
				if (!id) throw new Error(`A new document needs its ${pk}`);
				const rest = { ...values };
				delete rest[pk];
				return { [pk]: pkValue(id), ...typed(rest) };
			});
			const deletes = (changes.deletes ?? []).map(d => pkValue(idOf(d.key)));
			void tableShape;
			const path = `indexes/${enc(table)}/documents`;
			const preview = [...(deletes.length ? [`POST ${path}/delete-batch\n${pretty(deletes)}`] : []), ...(updates.length ? [`PUT ${path}\n${pretty(updates)}`] : []), ...(inserts.length ? [`POST ${path}\n${pretty(inserts)}`] : [])];
			return {
				preview,
				async apply() {
					if (deletes.length) await settle(await json<Json>(`${path}/delete-batch`, 'POST', deletes), 'Deleting');
					if (updates.length) await settle(await json<Json>(path, 'PUT', updates), 'Updating');
					if (inserts.length) await settle(await json<Json>(path, 'POST', inserts), 'Adding');
					fieldCache.delete(table);
				},
			};
		}

		// ---- admin

		function taskSession(t: Task): ActivitySession {
			const running = t.status === 'processing';
			return {
				id: String(t.uid),
				user: '',
				client: '',
				database: t.indexUid ?? '',
				application: t.type,
				state: t.status,
				wait: t.error?.message ?? '',
				startedAt: t.startedAt ?? t.enqueuedAt ?? null,
				// Only a task that runs has a duration that grows; finished ones are history.
				durationMs: running && t.startedAt ? Math.max(0, Date.now() - Date.parse(t.startedAt)) : null,
				query: t.details ? JSON.stringify(t.details) : '',
				blockedBy: [],
			};
		}
		const DAY_MS = 86_400_000;
		async function recentTasks(): Promise<{ active: Task[]; failed: Task[] }> {
			const since = new Date(Date.now() - DAY_MS).toISOString();
			const [active, failed] = await Promise.all([
				json<Json>('tasks?statuses=enqueued,processing&limit=200'),
				json<Json>(`tasks?statuses=failed&limit=50&afterEnqueuedAt=${enc(since)}`).catch(() => json<Json>('tasks?statuses=failed&limit=50')),
			]);
			return { active: arr(active.results) as Task[], failed: arr(failed.results) as Task[] };
		}

		async function overview(): Promise<SearchAdminResponse> {
			const [health, stats, indexes, tasks, keys] = await Promise.all([
				call('health').then(r => str(obj(r.json).status) || (r.status === 200 ? 'available' : `HTTP ${r.status}`)),
				json<Json>('stats'),
				json<Json>('indexes?limit=1000'),
				recentTasks().catch(() => null),
				json<Json>('keys?limit=100').catch((err: Error) => err),
			]);
			const indexStats = obj(stats.indexes);
			const list = arr(indexes.results).map(obj);
			const docs = Object.values(indexStats).reduce((sum: number, s) => sum + num(obj(s).numberOfDocuments), 0);
			const metrics: SearchMetric[] = [
				{ id: 'health', value: health, unit: 'text' },
				{ id: 'indexes', value: list.length, unit: 'count' },
				{ id: 'documents', value: docs, unit: 'count' },
				{ id: 'databaseSize', value: num(stats.databaseSize), unit: 'bytes' },
				...(stats.usedDatabaseSize !== undefined ? [{ id: 'usedDatabaseSize', value: num(stats.usedDatabaseSize), unit: 'bytes' as const, max: num(stats.databaseSize) }] : []),
				...(stats.lastUpdate ? [{ id: 'lastUpdate', value: Date.parse(str(stats.lastUpdate)), unit: 'time' as const }] : []),
				...(tasks ? [{ id: 'queuedTasks', value: tasks.active.length, unit: 'count' as const }] : []),
			];
			const attention: SearchAttention[] = [];
			if (health !== 'available') attention.push({ kind: 'unhealthy', tone: 'danger', n: 1, detail: health });
			if (tasks?.failed.length) attention.push({ kind: 'failedTasks', tone: 'warn', n: tasks.failed.length, detail: tasks.failed[0].error?.message ?? '', sessions: tasks.failed.map(t => String(t.uid)) });
			const stuck = tasks?.active.filter(t => t.status === 'enqueued' && t.enqueuedAt && Date.now() - Date.parse(t.enqueuedAt) > 5 * 60_000) ?? [];
			if (stuck.length) attention.push({ kind: 'queuedTasks', tone: 'warn', n: stuck.length, sessions: stuck.map(t => String(t.uid)) });
			const tables: SearchTable[] = [
				{
					id: 'indexes',
					columns: ['name', 'documents', 'primaryKey', 'indexing', 'fields', 'updated'],
					numeric: ['documents', 'fields'],
					rows: list
						.filter(i => matches(str(i.uid)))
						.map(i => {
							const s = obj(indexStats[str(i.uid)]);
							return [str(i.uid), num(s.numberOfDocuments), str(i.primaryKey) || null, s.isIndexing ? 'yes' : 'no', Object.keys(obj(s.fieldDistribution)).length, str(i.updatedAt).slice(0, 19).replace('T', ' ')];
						}),
				},
				keys instanceof Error
					? { id: 'keys', columns: [], numeric: [], rows: [], error: keys.message }
					: {
							id: 'keys',
							columns: ['name', 'key', 'actions', 'indexes', 'expires'],
							numeric: [],
							// The key itself is a secret: its first characters only.
							rows: arr(keys.results)
								.map(obj)
								.map(k => [str(k.name) || str(k.uid), `${str(k.key).slice(0, 8)}…`, arr(k.actions).join(', '), arr(k.indexes).join(', '), k.expiresAt ? str(k.expiresAt).slice(0, 10) : null]),
						},
			];
			return { op: 'overview', overview: { metrics, attention, tables } };
		}

		const SETTINGS_ORDER = [
			'searchableAttributes',
			'filterableAttributes',
			'sortableAttributes',
			'displayedAttributes',
			'rankingRules',
			'synonyms',
			'stopWords',
			'distinctAttribute',
			'typoTolerance',
			'faceting',
			'pagination',
			'proximityPrecision',
			'separatorTokens',
			'nonSeparatorTokens',
			'dictionary',
			'searchCutoffMs',
			'localizedAttributes',
			'facetSearch',
			'prefixSearch',
			'embedders',
		];

		async function resources(table: string): Promise<SearchResourceGroup[]> {
			const settings = await json<Json>(`indexes/${enc(table)}/settings`);
			const names = Object.keys(settings).sort((a, b) => (SETTINGS_ORDER.indexOf(a) + 1 || 99) - (SETTINGS_ORDER.indexOf(b) + 1 || 99));
			const index = await json<Json>(`indexes/${enc(table)}`);
			return [
				{
					id: 'settings',
					writable: !connection.readOnly,
					creatable: false,
					deletable: !connection.readOnly,
					deleteMeans: 'reset',
					items: names.map(name => ({ id: name, json: pretty(settings[name]), summary: summary(settings[name]) })),
				},
				{ id: 'index', writable: false, creatable: false, deletable: false, items: [{ id: table, json: pretty({ uid: index.uid, primaryKey: index.primaryKey, createdAt: index.createdAt, updatedAt: index.updatedAt }) }] },
			];
		}
		const summary = (v: unknown): string => (Array.isArray(v) ? v.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(', ') : v && typeof v === 'object' ? `${Object.keys(v).length} entries` : String(v ?? ''));

		async function admin(request: SearchAdminRequest): Promise<SearchAdminResponse> {
			switch (request.op) {
				case 'overview':
					return overview();
				case 'resources':
					return { op: 'resources', groups: await resources(request.table) };
				case 'saveResource': {
					if (request.group !== 'settings' || !request.id) throw new Error('This can not be changed here');
					let parsed: unknown;
					try {
						parsed = JSON.parse(request.json);
					} catch (err) {
						throw new Error(`Not valid JSON: ${(err as Error).message}`);
					}
					await settle(await json<Json>(`indexes/${enc(request.table)}/settings`, 'PATCH', { [request.id]: parsed }), `Saving ${request.id}`);
					fieldCache.delete(request.table);
					return { op: 'done' };
				}
				case 'deleteResource':
					if (request.group !== 'settings') throw new Error('This can not be changed here');
					await settle(await json<Json>(`indexes/${enc(request.table)}/settings/${kebab(request.id)}`, 'DELETE'), `Resetting ${request.id}`);
					return { op: 'done' };
			}
		}

		const backend: RestBackend = {
			serverVersion: `${LABEL} ${version}`,
			async tables() {
				const [indexes, stats] = await Promise.all([json<Json>('indexes?limit=1000'), json<Json>('stats').catch(() => ({}) as Json)]);
				const per = obj(stats.indexes);
				const tables: RestTable[] = arr(indexes.results)
					.map(obj)
					.filter(i => matches(str(i.uid)))
					.map(i => {
						const s = obj(per[str(i.uid)]);
						return { schema: SCHEMA, name: str(i.uid), kind: 'table', rows: num(s.numberOfDocuments), bytes: num(s.rawDocumentDbSize), ...(s.isIndexing ? { note: 'indexing' } : {}) };
					});
				return { schemas: [SCHEMA], tables };
			},
			shape,
			select,
			count,
			deleteWhere,
			async drop(table: string) {
				await settle(await json<Json>(`indexes/${enc(table)}`, 'DELETE'), `Deleting the index ${table}`);
				fieldCache.delete(table);
			},
			request,
			edits,
			async details(table: string) {
				const [index, settings] = await Promise.all([json<Json>(`indexes/${enc(table)}`), json<Json>(`indexes/${enc(table)}/settings`)]);
				return `POST indexes\n${pretty({ uid: index.uid, primaryKey: index.primaryKey })}\n\nPATCH indexes/${table}/settings\n${pretty(settings)}`;
			},
			admin,
			activity: {
				async sessions() {
					const { active, failed } = await recentTasks();
					return [...active, ...failed].map(taskSession);
				},
				async stop(id: string) {
					if (!/^\d+$/.test(id)) throw new Error('Invalid task id');
					await json(`tasks/cancel?uids=${id}`, 'POST');
				},
			},
			async ping() {
				const reply = await call('health', 'GET', undefined, { timeoutMs: CONNECT_TIMEOUT_MS });
				if (reply.status >= 500) throw new Error(replyError(reply, LABEL));
			},
			cancel: () => api.cancel(),
			close: () => api.close(),
		};
		return restSession(connection, backend);
	},
};
