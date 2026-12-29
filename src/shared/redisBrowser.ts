/**
 * The Redis key browser (renderer/components/data/RedisBrowser): lists keys without their values,
 * reads one key by its type, and changes single elements of it (a hash field, a list item, …).
 */

export const REDIS_TYPES = ['string', 'hash', 'list', 'set', 'zset', 'stream', 'ReJSON-RL'] as const;
export type RedisType = (typeof REDIS_TYPES)[number];

export interface RedisKeyRow {
	key: string;
	type: string;
	/** Seconds left, null = no expiry. */
	ttl: number | null;
	/** With `preview` asked for (the gallery): the start of the value, on one line, and its size (bytes or entries). */
	preview?: string;
	size?: number | null;
}

export interface RedisKeyList {
	keys: RedisKeyRow[];
	/** Keys matching (all of them, when `complete`; else at least this many). */
	total: number;
	complete: boolean;
}

/** One key's content; collections are read in pages (`offset`), hashes and sets the first `limit` by scan. */
export type RedisContent =
	| { kind: 'string'; value: string; bytes: number }
	| { kind: 'json'; value: string }
	| { kind: 'hash'; entries: [field: string, value: string][] }
	| { kind: 'list'; items: string[]; offset: number }
	| { kind: 'set'; members: string[] }
	| { kind: 'zset'; entries: [member: string, score: number][]; offset: number }
	| { kind: 'stream'; entries: { id: string; fields: [string, string][] }[]; groups: { name: string; consumers: number; pending: number; lastDelivered: string }[] }
	| { kind: 'other'; type: string };

export interface RedisKeyValue {
	key: string;
	type: string;
	ttl: number | null;
	/** Elements (collections) or bytes (strings). */
	length: number;
	/** MEMORY USAGE, when the server allows it. */
	memory: number | null;
	encoding: string | null;
	content: RedisContent;
}

/** A change to one key; every one answers with the key as it is afterwards. */
export type RedisEdit =
	| { op: 'setString'; value: string }
	| { op: 'setJson'; value: string }
	| { op: 'hset'; field: string; value: string; previous?: string }
	| { op: 'hdel'; field: string }
	| { op: 'lset'; index: number; value: string }
	| { op: 'push'; end: 'head' | 'tail'; value: string }
	| { op: 'lremAt'; index: number }
	| { op: 'sadd'; member: string; previous?: string }
	| { op: 'srem'; member: string }
	| { op: 'zadd'; member: string; score: number; previous?: string }
	| { op: 'zrem'; member: string }
	| { op: 'xadd'; fields: [string, string][] }
	| { op: 'xdel'; id: string }
	/** A duration (`3600`, `1h 30m`); empty = no expiry. */
	| { op: 'ttl'; text: string }
	| { op: 'rename'; to: string }
	| { op: 'delete' }
	/** A new key with its first content (string / JSON: the value; hash: field + value; list, set: value; zset: member + score; stream: fields). */
	| { op: 'create'; type: RedisType; value: string; field?: string; score?: number; ttl?: string };

export type RedisRequest =
	{ op: 'keys'; db: number; pattern: string; offset: number; limit: number; preview?: boolean } | { op: 'read'; db: number; key: string; offset: number; limit: number } | { op: 'edit'; db: number; key: string; edit: RedisEdit };

export type RedisResponse = RedisKeyList | RedisKeyValue | null;
