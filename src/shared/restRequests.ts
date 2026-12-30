import type { PlatformId } from './platforms';
import { encodeBody, parseSearchStatement, type SearchRequest } from './searchRequests';

/**
 * The console of the `rest` platforms (Meilisearch, Typesense, Solr, CouchDB; drivers in main/drivers):
 * requests like OpenSearch's Dev Tools (see shared/searchRequests for splitting and bodies) and a small
 * SQL over one table (`select … from t where … order by … limit …`, `delete from t where …`, `drop table t`).
 * Shared, so the editor, the read-only check and the write safety judge exactly what the driver runs.
 */

export type RestEngine = 'meilisearch' | 'typesense' | 'solr' | 'couchdb';
export const REST_ENGINES: readonly PlatformId[] = ['meilisearch', 'typesense', 'solr', 'couchdb'];
export const isRestEngine = (engine: PlatformId): engine is RestEngine => (REST_ENGINES as readonly string[]).includes(engine);

/** Path segments without the query string, and the query parameters. */
export function splitPath(path: string): { segments: string[]; params: URLSearchParams } {
	const [head, query = ''] = path.replace(/^\/+/, '').split('?', 2);
	return {
		segments: head
			.split('#')[0]
			.split('/')
			.filter(Boolean)
			.map(s => {
				try {
					return decodeURIComponent(s);
				} catch {
					return s;
				}
			}),
		params: new URLSearchParams(query),
	};
}

/** POST endpoints that only read (the last segment, or the last two). */
const POST_READS: Record<RestEngine, ReadonlySet<string>> = {
	meilisearch: new Set(['search', 'multi-search', 'fetch', 'facet-search', 'similar']),
	typesense: new Set(['multi_search', 'search']),
	solr: new Set(['select', 'query', 'export', 'sql', 'terms', 'suggest', 'spell', 'browse', 'tvrh', 'mlt', 'get', 'clustering', 'analysis', 'field', 'document', 'debug']),
	couchdb: new Set(['_find', '_explain', '_all_docs', '_design_docs', '_local_docs', '_bulk_get', '_revs_diff', '_missing_revs', '_changes', '_dbs_info', 'queries']),
};
/** Solr admin actions that only read (`admin/cores?action=STATUS`). */
const SOLR_READ_ACTIONS = new Set(['status', 'list', 'clusterstatus', 'overseerstatus', 'requeststatus', 'colstatus', 'listaliases', 'listsnapshots', 'balanceshardunique', 'listbackup']);
/** Solr handlers whose `command` parameter acts (replication, dataimport) unless it asks only. */
const SOLR_READ_COMMANDS = new Set(['details', 'indexversion', 'filelist', 'status', 'show-config', 'abort']);

/**
 * Whether a console statement only reads: GET and HEAD (Solr: unless the handler acts), POST to the
 * search and fetch endpoints, and SQL that selects (judged by `sqlRead`). Everything else counts as a write.
 */
export function isRestRead(text: string, engine: RestEngine, sqlRead: (sql: string) => boolean): boolean {
	const request = parseSearchStatement(text);
	if (request.kind === 'sql') return sqlRead(request.sql);
	const { segments, params } = splitPath(request.path);
	const method = request.method;
	if (engine === 'solr') {
		if (segments.includes('update') || segments.some(s => s.startsWith('update'))) return false;
		const action = params.get('action');
		if (segments.includes('admin') && action && !SOLR_READ_ACTIONS.has(action.toLowerCase())) return false;
		const command = params.get('command');
		if (command && !SOLR_READ_COMMANDS.has(command.toLowerCase())) return false;
		if (params.has('stream.body')) return false;
	}
	if (method === 'GET' || method === 'HEAD') return true;
	if (method !== 'POST') return false;
	const last = segments.at(-1) ?? '';
	const reads = POST_READS[engine];
	if (engine === 'couchdb') {
		// Views: `_design/d/_view/v` and `…/_view/v/queries`, full text searches the same way.
		const at = segments.findIndex(s => s === '_view' || s === '_search' || s === '_nouveau');
		if (at >= 0 && (at === segments.length - 2 || (at === segments.length - 3 && last === 'queries'))) return true;
		if (last === 'queries') return reads.has(segments.at(-2) ?? '');
	}
	if (engine === 'solr' && segments.includes('analysis')) return true;
	if (engine === 'solr' && segments.includes('admin')) return false;
	if (engine === 'solr' && segments.includes('schema')) return false;
	// Meilisearch: `keys` and the like create on POST, `documents/fetch` reads.
	return reads.has(last);
}

/** A write the console asks about first (see shared/sqlWrites WriteCheck, kept structurally compatible). */
export interface RestWriteCheck {
	kind: 'delete' | 'drop' | 'update' | 'insert' | 'other';
	unfiltered: boolean;
	target?: string;
	countSql?: string;
	dml: boolean;
	lang?: 'mongo';
	op?: string;
	unit?: 'document';
}

const OTHER: RestWriteCheck = { kind: 'other', unfiltered: false, dml: false };
const ident = (name: string): string => `\`${name.replace(/`/g, '``')}\``;
/** The mini SQL count the drivers answer with one cell: what a whole table holds. */
export const countAll = (table: string): string => `select count(*) from ${ident(table)}`;

function bodyJson(request: Extract<SearchRequest, { kind: 'rest' }>): unknown {
	try {
		const encoded = encodeBody(request.path, request.body);
		return encoded === undefined ? undefined : JSON.parse(encoded);
	} catch {
		return undefined;
	}
}

/**
 * What a request deletes or drops, with a read that counts it first: dropping an index, collection,
 * core or database, deleting every document, or documents by a filter. Other writes are not asked about.
 */
export function analyzeRestWrite(text: string, engine: RestEngine): RestWriteCheck {
	const request = parseSearchStatement(text);
	if (request.kind !== 'rest') return OTHER;
	const { segments, params } = splitPath(request.path);
	const m = request.method;
	const op = `${m} ${request.path.split('?')[0]}`;
	const deletes = (target: string, unfiltered: boolean, countSql?: string): RestWriteCheck => ({ kind: 'delete', unfiltered, target, dml: true, lang: 'mongo', op, unit: 'document', ...(countSql ? { countSql } : {}) });
	const drop = (target: string, countSql?: string): RestWriteCheck => ({ kind: 'drop', unfiltered: false, target, dml: false, ...(countSql ? { countSql } : {}) });
	switch (engine) {
		case 'meilisearch': {
			if (segments[0] !== 'indexes' || !segments[1]) return OTHER;
			const index = segments[1];
			if (m === 'DELETE' && segments.length === 2) return drop(index, countAll(index));
			if (m === 'DELETE' && segments.length === 3 && segments[2] === 'documents') return deletes(index, true, countAll(index));
			if (m === 'POST' && segments[2] === 'documents' && segments[3] === 'delete') {
				const filter = (bodyJson(request) as { filter?: unknown } | undefined)?.filter;
				if (filter === undefined || filter === null || filter === '' || (Array.isArray(filter) && !filter.length)) return deletes(index, true, countAll(index));
				return deletes(index, false, `POST indexes/${encodeURIComponent(index)}/search\n${JSON.stringify({ q: '', filter, hitsPerPage: 0, page: 1 })}`);
			}
			if (m === 'POST' && segments[2] === 'documents' && segments[3] === 'delete-batch') return { kind: 'delete', unfiltered: false, target: index, dml: true };
			if (m === 'DELETE' && segments[2] === 'documents') return { kind: 'delete', unfiltered: false, target: index, dml: true };
			return segments[2] === 'documents' ? { kind: 'insert', unfiltered: false, dml: true } : OTHER;
		}
		case 'typesense': {
			if (segments[0] === 'aliases' && segments[1] && m === 'DELETE') return drop(segments[1]);
			if (segments[0] !== 'collections' || !segments[1]) return OTHER;
			const collection = segments[1];
			if (m === 'DELETE' && segments.length === 2) return drop(collection, countAll(collection));
			if (m === 'DELETE' && segments.length === 3 && segments[2] === 'documents') {
				const filter = params.get('filter_by') ?? '';
				if (params.get('truncate') === 'true' || !filter.trim()) return deletes(collection, true, countAll(collection));
				return deletes(collection, false, `GET collections/${encodeURIComponent(collection)}/documents/search?q=*&per_page=0&filter_by=${encodeURIComponent(filter)}`);
			}
			if (m === 'DELETE' && segments[2] === 'documents') return { kind: 'delete', unfiltered: false, target: collection, dml: true };
			return segments[2] === 'documents' ? { kind: 'insert', unfiltered: false, dml: true } : OTHER;
		}
		case 'solr': {
			const action = (params.get('action') ?? '').toUpperCase();
			if (segments[0] === 'admin' && segments[1] === 'cores' && action === 'UNLOAD') {
				const core = params.get('core') ?? '';
				return drop(core, core ? countAll(core) : undefined);
			}
			if (segments[0] === 'admin' && segments[1] === 'collections' && action === 'DELETE') {
				const name = params.get('name') ?? '';
				return drop(name, name ? countAll(name) : undefined);
			}
			const at = segments.findIndex(s => s.startsWith('update'));
			if (at < 1) return OTHER;
			const core = segments[at - 1];
			const queries = solrDeleteQueries(request.body ?? params.get('stream.body') ?? '');
			if (queries === null) return { kind: 'insert', unfiltered: false, dml: true };
			if (!queries.length) return { kind: 'delete', unfiltered: false, target: core, dml: true };
			if (queries.some(q => /^\s*\*:\*\s*$/.test(q))) return deletes(core, true, countAll(core));
			const q = queries.length === 1 ? queries[0] : queries.map(x => `(${x})`).join(' OR ');
			return deletes(core, false, `GET ${encodeURIComponent(core)}/select?rows=0&q=${encodeURIComponent(q)}`);
		}
		case 'couchdb': {
			const db = segments[0];
			if (!db || db.startsWith('_')) return OTHER;
			if (m === 'DELETE' && segments.length === 1) return drop(db, countAll(db));
			if (m === 'DELETE' || (m === 'POST' && (segments[1] === '_purge' || segments[1] === '_bulk_docs'))) {
				const docs = (bodyJson(request) as { docs?: { _deleted?: boolean }[] } | undefined)?.docs;
				if (m === 'POST' && segments[1] === '_bulk_docs' && !(Array.isArray(docs) && docs.some(d => d?._deleted))) return { kind: 'insert', unfiltered: false, dml: true };
				return { kind: 'delete', unfiltered: false, target: db, dml: true };
			}
			return segments.length > 1 ? { kind: 'insert', unfiltered: false, dml: true } : OTHER;
		}
	}
}

/** A table name of the small SQL: in backticks or double quotes (doubled to escape), or bare. */
const NAME = '(`(?:[^`]|``)+`|"(?:[^"]|"")+"|[\\w$.-]+)';
export const unquoteName = (name: string): string => (/^`.*`$/s.test(name) ? name.slice(1, -1).replace(/``/g, '`') : /^".*"$/s.test(name) ? name.slice(1, -1).replace(/""/g, '"') : name);

/** `delete from t [where …]` and `drop table t` of the small SQL, counted first with `select count(*)`. */
export function analyzeRestSql(sql: string): RestWriteCheck {
	const text = sql
		.replace(/--[^\n]*/g, ' ')
		.trim()
		.replace(/;\s*$/, '');
	const del = new RegExp(`^delete\\s+from\\s+${NAME}(?:\\s+where\\s+([\\s\\S]+))?$`, 'i').exec(text);
	if (del) {
		const table = unquoteName(del[1]);
		const where = del[2]?.trim();
		return { kind: 'delete', unfiltered: !where, target: table, dml: true, lang: 'mongo', op: 'DELETE', unit: 'document', countSql: where ? `${countAll(table)} where ${where}` : countAll(table) };
	}
	const drop = new RegExp(`^drop\\s+(?:table|index|collection|core|database)\\s+(?:if\\s+exists\\s+)?${NAME}$`, 'i').exec(text);
	if (drop) return { kind: 'drop', unfiltered: false, target: unquoteName(drop[1]), dml: false, countSql: countAll(unquoteName(drop[1])) };
	return /^select\b/i.test(text) ? OTHER : { kind: 'other', unfiltered: false, dml: true };
}

/**
 * The delete-by-query parts of a Solr update body (JSON `{"delete": {"query": …}}`, also as a list, or
 * XML `<delete><query>…</query></delete>`). `[]`: deletes by id only, null: no delete in it.
 */
export function solrDeleteQueries(body: string): string[] | null {
	const text = body.trim();
	if (!text) return null;
	if (text.startsWith('<')) {
		if (!/<delete\b/i.test(text)) return null;
		return [...text.matchAll(/<query>([\s\S]*?)<\/query>/gi)].map(m =>
			m[1]
				.replace(/&lt;/g, '<')
				.replace(/&gt;/g, '>')
				.replace(/&quot;/g, '"')
				.replace(/&amp;/g, '&'),
		);
	}
	let found: string[] | null = null;
	const visit = (value: unknown): void => {
		if (!value || typeof value !== 'object') return;
		if (Array.isArray(value)) return value.forEach(visit);
		for (const [key, v] of Object.entries(value)) {
			if (key !== 'delete') continue;
			found ??= [];
			for (const one of Array.isArray(v) ? v : [v]) if (one && typeof one === 'object' && typeof (one as { query?: unknown }).query === 'string') found.push((one as { query: string }).query);
		}
	};
	const repeated = (text.match(/"delete"\s*:/g) ?? []).length > 1;
	try {
		// Solr takes repeated keys (`{"delete": …, "delete": …}`), which JSON.parse folds into the last: each is read on its own then.
		if (!repeated) visit(JSON.parse(text));
		else for (const m of text.matchAll(/"delete"\s*:\s*(\{[^{}]*\}|"(?:[^"\\]|\\.)*"|\[[^\]]*\])/g)) visit({ delete: JSON.parse(m[1]) });
	} catch {
		return /"delete"/.test(text) ? [] : null;
	}
	return found;
}

/** What the explorer calls a platform's tables and views (i18n keys under explorer.kinds). */
export const REST_TABLE_WORD: Record<RestEngine, string> = { meilisearch: 'index', typesense: 'collection', solr: 'core', couchdb: 'database' };
export const REST_VIEW_WORD: Record<RestEngine, string> = { meilisearch: 'view', typesense: 'alias', solr: 'view', couchdb: 'designView' };

/** A CouchDB view as a table name of the explorer: `db/_design/ddoc/_view/name`. */
export function couchViewName(db: string, ddoc: string, view: string): string {
	return `${db}/_design/${ddoc}/_view/${view}`;
}
export function parseCouchView(name: string): { db: string; ddoc: string; view: string } | null {
	const m = /^(.+)\/_design\/(.+)\/_view\/([^/]+)$/.exec(name);
	return m ? { db: m[1], ddoc: m[2], view: m[3] } : null;
}

/** Console completion: the engines' request paths (`{c}` the index, collection, core or database). */
export const REST_ENDPOINTS: Record<RestEngine, string[]> = {
	meilisearch: [
		'indexes',
		'indexes/{c}',
		'indexes/{c}/search',
		'indexes/{c}/documents',
		'indexes/{c}/documents/fetch',
		'indexes/{c}/documents/delete',
		'indexes/{c}/documents/delete-batch',
		'indexes/{c}/settings',
		'indexes/{c}/stats',
		'indexes/{c}/facet-search',
		'multi-search',
		'tasks',
		'tasks?statuses=failed',
		'batches',
		'stats',
		'health',
		'version',
		'keys',
	],
	typesense: [
		'collections',
		'collections/{c}',
		'collections/{c}/documents/search',
		'collections/{c}/documents',
		'collections/{c}/documents/export',
		'collections/{c}/documents/import',
		'collections/{c}/synonyms',
		'collections/{c}/overrides',
		'multi_search',
		'aliases',
		'keys',
		'health',
		'debug',
		'metrics.json',
		'stats.json',
	],
	solr: [
		'{c}/select',
		'{c}/query',
		'{c}/update?commit=true',
		'{c}/schema/fields',
		'{c}/schema/fieldtypes',
		'{c}/schema/copyfields',
		'{c}/schema/uniquekey',
		'{c}/config/params',
		'{c}/admin/luke',
		'admin/cores?action=STATUS',
		'admin/collections?action=CLUSTERSTATUS',
		'admin/collections?action=LIST',
		'admin/info/system',
	],
	couchdb: [
		'_all_dbs',
		'_active_tasks',
		'_scheduler/jobs',
		'_scheduler/docs',
		'_membership',
		'_up',
		'_node/_local/_stats',
		'_node/_local/_system',
		'{c}',
		'{c}/_all_docs',
		'{c}/_find',
		'{c}/_explain',
		'{c}/_index',
		'{c}/_design_docs',
		'{c}/_changes',
		'{c}/_bulk_docs',
		'{c}/_bulk_get',
		'{c}/_security',
		'{c}/_purge',
		'{c}/_design/{d}/_view/{v}',
	],
};

/** Console completion: the keys their JSON bodies take. */
export const REST_BODY_KEYS: Record<RestEngine, string[]> = {
	meilisearch: [
		'q',
		'filter',
		'sort',
		'facets',
		'limit',
		'offset',
		'hitsPerPage',
		'page',
		'attributesToRetrieve',
		'attributesToHighlight',
		'attributesToCrop',
		'showRankingScore',
		'matchingStrategy',
		'distinct',
		'queries',
		'indexUid',
		'primaryKey',
		'searchableAttributes',
		'filterableAttributes',
		'sortableAttributes',
		'rankingRules',
		'synonyms',
		'stopWords',
		'fields',
		'uid',
	],
	typesense: [
		'q',
		'query_by',
		'filter_by',
		'sort_by',
		'facet_by',
		'per_page',
		'page',
		'include_fields',
		'exclude_fields',
		'searches',
		'collection',
		'name',
		'fields',
		'type',
		'facet',
		'optional',
		'sort',
		'index',
		'default_sorting_field',
		'synonyms',
		'root',
		'rule',
		'includes',
		'excludes',
		'collection_name',
	],
	solr: [
		'query',
		'filter',
		'sort',
		'fields',
		'limit',
		'offset',
		'facet',
		'params',
		'type',
		'field',
		'terms',
		'range',
		'start',
		'end',
		'gap',
		'delete',
		'add',
		'commit',
		'doc',
		'set',
		'inc',
		'add-field',
		'replace-field',
		'delete-field',
		'add-copy-field',
	],
	couchdb: [
		'selector',
		'fields',
		'sort',
		'limit',
		'skip',
		'use_index',
		'execution_stats',
		'bookmark',
		'conflicts',
		'docs',
		'keys',
		'index',
		'ddoc',
		'name',
		'type',
		'views',
		'map',
		'reduce',
		'_id',
		'_rev',
		'_deleted',
		'$eq',
		'$ne',
		'$gt',
		'$gte',
		'$lt',
		'$lte',
		'$in',
		'$nin',
		'$exists',
		'$regex',
		'$and',
		'$or',
		'$not',
		'$elemMatch',
		'admins',
		'members',
	],
};
