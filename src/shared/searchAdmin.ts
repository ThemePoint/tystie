/**
 * The admin side of the `rest` platforms (Meilisearch, Typesense, Solr, CouchDB; see main/drivers): the
 * connection overview (numbers, findings, tables) and a table's settings as JSON resources to read and
 * change (Meilisearch settings, Typesense schema, synonyms and curation, Solr schema fields, CouchDB
 * design documents and security). Labels are i18n keys under searchPlatforms.
 */

/** A number of the overview: `id` names it for the texts (searchPlatforms.metrics.<id>). */
export interface SearchMetric {
	id: string;
	value: number | string;
	unit: 'count' | 'bytes' | 'ratio' | 'seconds' | 'time' | 'text';
	/** A limit it is measured against (heap used of max). */
	max?: number;
}

/** What needs a look (searchPlatforms.attention.<kind>), leading to the activity tab when it names tasks there. */
export interface SearchAttention {
	kind: 'failedTasks' | 'queuedTasks' | 'unhealthy' | 'downReplicas' | 'downNodes' | 'recovering' | 'heapFull' | 'replicationErrors' | 'conflicts' | 'indexingFailed' | 'partialList';
	tone: 'danger' | 'warn' | 'quiet';
	n: number;
	detail?: string;
	/** Session ids of the activity tab to mark (failed tasks). */
	sessions?: string[];
}

/** A table of the overview (indexes, nodes, keys, replications), see renderer kv/KvTableView. */
export interface SearchTable {
	id: string;
	columns: string[];
	numeric: string[];
	rows: (string | number | null)[][];
	error?: string;
}

export interface SearchOverview {
	metrics: SearchMetric[];
	attention: SearchAttention[];
	tables: SearchTable[];
}

/** One JSON resource of a table (a setting, a synonym, a design document). */
export interface SearchResourceItem {
	id: string;
	/** Formatted JSON. */
	json: string;
	/** A short summary for the list (the synonyms themselves, the target collection). */
	summary?: string;
}

/** Resources of one kind (searchPlatforms.groups.<id>). */
export interface SearchResourceGroup {
	id: string;
	items: SearchResourceItem[];
	/** Items are saved (and deleted, where `deletable`) one by one. */
	writable: boolean;
	creatable: boolean;
	deletable: boolean;
	/** What deleting does (`reset`: back to the default, Meilisearch settings). */
	deleteMeans?: 'delete' | 'reset';
	/** A new item starts with this JSON. */
	template?: string;
	/** Why the group could not be read (an older server, no permission). */
	error?: string;
}

export type SearchAdminRequest =
	| { op: 'overview' }
	| { op: 'resources'; table: string }
	/** `id`: null for a new item (its id is taken from the JSON or the name given). */
	| { op: 'saveResource'; table: string; group: string; id: string | null; json: string }
	| { op: 'deleteResource'; table: string; group: string; id: string };

export const SEARCH_ADMIN_OPS = ['overview', 'resources', 'saveResource', 'deleteResource'] as const;
export const SEARCH_ADMIN_WRITES: readonly SearchAdminRequest['op'][] = ['saveResource', 'deleteResource'];

export type SearchAdminResponse = { op: 'overview'; overview: SearchOverview } | { op: 'resources'; groups: SearchResourceGroup[] } | { op: 'done'; message?: string };
