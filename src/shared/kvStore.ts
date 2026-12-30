import type { PlatformId } from './platforms';
import type { WriteCheck } from './sqlWrites';

/**
 * The key/value stores without a query language of their own in tystie: Memcached, etcd and Consul KV.
 * One browser for all three (renderer/components/kv): keys listed flat (Memcached, searched by prefix or
 * part of the name) or as a tree by `/` (etcd, Consul), one key's value with its metadata, put, touch
 * and delete, deleting a whole prefix after counting it, and the server's numbers for the overview and
 * the statistics tab. Values travel like table cells: UTF-8 text, or `\x` + hex for binary.
 */

export type KvPlatform = 'memcached' | 'etcd' | 'consul';
export const KV_PLATFORMS: readonly PlatformId[] = ['memcached', 'etcd', 'consul'];
export const isKvPlatform = (id: PlatformId): id is KvPlatform => KV_PLATFORMS.includes(id);
/** etcd and Consul: keys form a tree by `/`. Memcached keys are flat. */
export const kvIsTree = (id: PlatformId): boolean => id === 'etcd' || id === 'consul';

/** The one schema of a key/value connection, and its table for every key; other tables are top-level prefixes (`config/`). */
export const KV_SCHEMA = 'keys';
export const KV_ALL = '*';
/** The prefix a table stands for ('' for all keys). */
/** The key prefix a table stands for: none for all keys, `user:` for Memcached's group `user:*`, the folder for etcd and Consul. */
export const kvPrefixOf = (table: string): string => (table === KV_ALL ? '' : table.endsWith(':*') ? table.slice(0, -1) : table);

/** Keys a list returns at most; more are cut (`capped`). */
export const KV_LIST_MAX = 2000;
/** Keys a Memcached metadump or an etcd range reads at most for one list. */
export const KV_SCAN_MAX = 100_000;
/** Bytes of a value sent to the window at most (Memcached allows 1 MB by default, etcd 1.5 MB). */
export const KV_VALUE_MAX = 2 * 1024 * 1024;
/** Revisions of an etcd key read back at most. */
export const KV_HISTORY_MAX = 10;

export interface KvKeyRow {
	key: string;
	/** Seconds left; null: no expiry. Memcached and etcd keys with a lease. */
	ttl?: number | null;
	size?: number | null;
	/** Memcached: last access, epoch ms. */
	lastAccess?: number | null;
}

/** A folder of the tree: the keys below `prefix` (it ends with `/`). */
export interface KvFolder {
	prefix: string;
	/** Keys below it, when known (etcd counts them, Consul does not). */
	count: number | null;
}

export interface KvList {
	keys: KvKeyRow[];
	folders: KvFolder[];
	/** More keys matched than were read or returned. */
	capped: boolean;
	/** Keys matching; null when unknown. */
	total: number | null;
	/** Memcached before 1.4.31: `stats cachedump` lists only part of each slab class. */
	partial?: boolean;
}

/** One key with its value and what the store keeps about it. */
export interface KvValue {
	key: string;
	/** UTF-8 text, or `\x` + hex when the bytes are not text. */
	value: string;
	bytes: number;
	/** Only the first KV_VALUE_MAX bytes were sent. */
	truncated: boolean;
	ttl?: number | null;
	/** Memcached and Consul: the client flags (a number the client sets, often its serializer). */
	flags?: number;
	/** Memcached gets: the CAS unique. */
	cas?: string;
	/** Memcached: slab class, last access (epoch ms) and whether it was read since it was stored. */
	slabClass?: number;
	lastAccess?: number | null;
	fetched?: boolean;
	/** etcd. */
	createRevision?: string;
	modRevision?: string;
	version?: string;
	/** etcd: the lease the key is attached to (decimal id), with its TTL left and granted. */
	lease?: { id: string; ttl: number; granted: number } | null;
	/** Consul. */
	createIndex?: number;
	modifyIndex?: number;
	lockIndex?: number;
	/** Consul: the session holding the key's lock. */
	session?: string | null;
}

/** An earlier value of an etcd key (newest first). */
export interface KvRevision {
	modRevision: string;
	version: string;
	value: string;
	bytes: number;
}

/** A number of the overview: `id` names it for the texts (kvstore.stats.<id>). */
export interface KvMetric {
	id: string;
	value: number | string;
	/** How the value reads: count, bytes, ratio (0..1), seconds, epoch ms or text. */
	unit: 'count' | 'bytes' | 'ratio' | 'seconds' | 'time' | 'text';
	/** A limit it is measured against (memory used of max). */
	max?: number;
}

/** What needs a look, for the overview's list. */
export interface KvAttention {
	kind: 'evictions' | 'memoryFull' | 'alarm' | 'failingChecks' | 'warningChecks' | 'noLeader' | 'memberDown' | 'partialList';
	tone: 'danger' | 'warn' | 'quiet';
	n: number;
	/** A name or detail to show (the alarm, the services with failing checks). */
	detail?: string;
}

/** A table of the statistics tab: Memcached slabs, etcd members, Consul nodes, services, checks, sessions. */
export interface KvTable {
	id: string;
	columns: string[];
	/** Columns holding numbers (right-aligned). */
	numeric: string[];
	rows: (string | number | null)[][];
	/** Why it is empty, when it could not be read. */
	error?: string;
}

export interface KvOverview {
	metrics: KvMetric[];
	attention: KvAttention[];
	/** Shown in the overview below the numbers (etcd members, Consul services). */
	tables: KvTable[];
}

export interface KvStats {
	tables: KvTable[];
	/** Every raw `stats` line (Memcached) or status field, for the full list. */
	raw: [string, string][];
}

/**
 * Consul: where a key lives beyond the connection's own datacenter. Only the levels the server has more than
 * one of are set (Enterprise: admin partitions and namespaces). Empty for every other store.
 */
export interface KvScope {
	dc?: string;
	partition?: string;
	ns?: string;
}
export const KV_SCOPE_LEVELS = ['dc', 'partition', 'ns'] as const;
/** A scope's schema name: `keys` for none, `keys?dc=dc2&ns=billing` otherwise. */
export function kvScopeName(scope: KvScope): string {
	const q = new URLSearchParams();
	for (const level of KV_SCOPE_LEVELS) if (scope[level]) q.set(level, scope[level]!);
	const text = q.toString();
	return text ? `${KV_SCHEMA}?${text}` : KV_SCHEMA;
}
/** The scope of a schema name (see kvScopeName); undefined for the plain `keys`. */
export function kvScopeOf(schema: string | undefined): KvScope | undefined {
	const cut = schema?.indexOf('?') ?? -1;
	if (!schema || cut < 0) return undefined;
	const q = new URLSearchParams(schema.slice(cut + 1));
	const scope: KvScope = {};
	for (const level of KV_SCOPE_LEVELS) if (q.get(level)) scope[level] = q.get(level)!;
	return scope;
}

/** Every request may carry a scope (Consul only). */
export type KvRequest = KvRequestBase & { scope?: KvScope };
type KvRequestBase =
	/** Keys below `prefix`: one tree level (`tree`) or everything matching `search` (part of the name). */
	| { op: 'list'; prefix: string; search: string; tree: boolean }
	| { op: 'get'; key: string }
	| { op: 'history'; key: string }
	/** `ttl`: seconds (Memcached exptime, an etcd lease), null keeps none. `onlyNew`: fail when the key exists (Memcached add). */
	| { op: 'put'; key: string; value: string; ttl?: number | null; flags?: number; onlyNew?: boolean }
	/** Memcached: a new expiry without changing the value (0: none). */
	| { op: 'touch'; key: string; ttl: number }
	| { op: 'delete'; key: string }
	| { op: 'count'; prefix: string }
	/** Deletes every key below `prefix` (not empty); refused when more keys are there than `expected` (counted before asking). */
	| { op: 'deletePrefix'; prefix: string; expected: number }
	| { op: 'overview' }
	| { op: 'stats' };

export const KV_OPS = ['list', 'get', 'history', 'put', 'touch', 'delete', 'count', 'deletePrefix', 'overview', 'stats'] as const;
export const KV_WRITES: readonly KvRequest['op'][] = ['put', 'touch', 'delete', 'deletePrefix'];

export type KvResponse =
	| { op: 'list'; list: KvList }
	| { op: 'get'; value: KvValue | null }
	| { op: 'history'; revisions: KvRevision[]; compacted: boolean }
	| { op: 'count'; count: number }
	| { op: 'deletePrefix'; deleted: number }
	| { op: 'overview'; overview: KvOverview }
	| { op: 'stats'; stats: KvStats }
	| { op: 'done' };

/** Memcached keys: 1 to 250 bytes, no spaces or control characters. */
export const MEMCACHED_KEY = /^[\x21-\x7e\u0080-￿]{1,250}$/;
export const memcachedKeyValid = (key: string): boolean => MEMCACHED_KEY.test(key) && new TextEncoder().encode(key).length <= 250;

// ---- the Memcached console ----

/** The Memcached console's commands, offered at the start of a line. */
export const MEMCACHED_COMMANDS = 'get gets gat gats set add replace append prepend cas incr decr delete touch stats flush_all version verbosity lru_crawler'.split(' ');

/** Console commands that only read. */
const MEMCACHED_READS = new Set(['get', 'gets', 'gat', 'gats', 'stats', 'version', 'mg', 'mn', 'me', 'lru_crawler']);

/** One console line's command word. */
export const memcachedVerb = (line: string): string => (/^\s*(\S+)/.exec(line)?.[1] ?? '').toLowerCase();

/** Whether a console line only reads (gat and gats change the expiry and count as writes). */
export function isMemcachedRead(line: string): boolean {
	const verb = memcachedVerb(line);
	if (verb === 'gat' || verb === 'gats') return false;
	// `lru_crawler metadump …` reads, `lru_crawler enable / crawl` change the crawler.
	if (verb === 'lru_crawler') return /^\s*lru_crawler\s+metadump\b/i.test(line);
	return MEMCACHED_READS.has(verb);
}

/**
 * What a Memcached console line changes, for the console's safety net (see sqlWrites and writeGuard):
 * `flush_all` empties the whole server (counted with `stats`, curr_items). Single keys are named and
 * not asked for.
 */
export function analyzeMemcachedWrite(line: string): WriteCheck {
	if (memcachedVerb(line) === 'flush_all') return { kind: 'flush', op: 'flush_all', unfiltered: true, dml: false, lang: 'kv', unit: 'key', countSql: 'stats', countRead: 'curr_items' };
	return { kind: 'other', unfiltered: false, dml: false, lang: 'kv' };
}
