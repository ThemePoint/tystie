import Redis, { type RedisOptions } from 'ioredis';
import { bullmq, queueShape } from './bullmq';
import { redisBrowser } from './redisBrowser';
import { aclDefinition } from './redisUsers';
import { type QueueAction, type QueueStatus, type SchedulerRequest, type SchedulerResponse, type QueueMetrics, type LimitsRequest, type JobLookup } from '../../shared/bullmq';
import type { ActivitySession, CellValue, Connection, ObjectGroup, QueryResult, SchemaInfo, TableChanges, TableDetails, TableInfo, TableShape } from '../../shared/ipc';
import type { TableFilter } from '../../shared/sqlNames';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, type Driver, type DriverSession, type Endpoint, type NativeTables } from './types';
import { nodeTls, tlsOf } from './tls';

/**
 * Redis. Databases (db0 … db15) are schemas; keys are grouped into tables by their first segment
 * (`user:1`, `user:2` → `user:*`), plus `*` for all keys. A table's rows are its keys with type, TTL
 * and value (collections as JSON); the filter is a glob pattern. The console runs one command per line,
 * written like redis-cli (`HGETALL "user:1"`).
 */

/** Keys scanned at most for grouping and paging; bigger keyspaces are estimated. */
const MAX_SCAN = 100_000;
/** Keys scanned to find the groups of a database. */
const GROUP_SAMPLE = 10_000;
/** Elements of a list, set, hash, … shown in a cell. */
const MAX_ELEMENTS = 1000;
/** All keys of a database, as a table. */
export const ALL_KEYS = '*';
const SEPARATOR = ':';

/**
 * Command words as redis-cli reads them: spaces separate, quotes group, backslash escapes inside double
 * quotes. `\xHH` is a raw byte: a word with bytes above 0x7f is a Buffer (not that character as UTF-8).
 */
export function tokenize(line: string): Arg[] {
	const out: Arg[] = [];
	let i = 0;
	while (i < line.length) {
		while (i < line.length && /\s/.test(line[i])) i++;
		if (i >= line.length) break;
		let word = '';
		/** Raw bytes from `\x` escapes, by their position in `word`. */
		const raw = new Map<number, number>();
		while (i < line.length && !/\s/.test(line[i])) {
			const ch = line[i];
			if (ch === '"' || ch === "'") {
				i++;
				while (i < line.length && line[i] !== ch) {
					if (line[i] === '\\' && ch === '"' && i + 1 < line.length) {
						const n = line[++i];
						if (n === 'x' && /^[0-9a-f]{2}$/i.test(line.slice(i + 1, i + 3))) {
							raw.set(word.length, parseInt(line.slice(i + 1, i + 3), 16));
							word += String.fromCharCode(parseInt(line.slice(i + 1, i + 3), 16));
							i += 2;
						} else word += { n: '\n', r: '\r', t: '\t', a: '\x07', b: '\b' }[n] ?? n;
						i++;
					} else word += line[i++];
				}
				if (i >= line.length) throw new Error(`Unterminated ${ch === '"' ? 'double' : 'single'} quote`);
				i++;
			} else word += line[i++];
		}
		if (![...raw.values()].some(b => b > 0x7f)) out.push(word);
		else {
			// Text around the escapes stays UTF-8; each escape is its byte.
			const parts: Buffer[] = [];
			let text = '';
			for (let k = 0; k < word.length; k++) {
				const byte = raw.get(k);
				if (byte === undefined) text += word[k];
				else {
					parts.push(Buffer.from(text, 'utf8'), Buffer.from([byte]));
					text = '';
				}
			}
			out.push(Buffer.concat([...parts, Buffer.from(text, 'utf8')]));
		}
	}
	return out;
}

/** A key in a command line (previews): quoted when it needs to be. */
const quote = (text: Arg): string =>
	Buffer.isBuffer(text) ? `"${[...text].map(b => `\\x${b.toString(16).padStart(2, '0')}`).join('')}"` : /^[^\s"'\\]+$/.test(text) && text !== '' ? text : `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;

/** A command argument: text, or the bytes of a binary value. */
type Arg = string | Buffer;

/**
 * Strings that are not text (MessagePack, gzip, Java serialization, …) are shown as `\x` + hex, so
 * nothing is lost; writing `\x…` back stores those bytes.
 */
const BINARY = /^\\x(?:[0-9a-f]{2})*$/i;
/** Control characters other than tab, line feed and carriage return: the text is really binary. */
const hasControlChars = (text: string): boolean => {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return true;
	}
	return false;
};
const utf8 = new TextDecoder('utf-8', { fatal: true });
function stringCell(bytes: Buffer | null): CellValue {
	if (bytes === null) return null;
	try {
		const text = utf8.decode(bytes);
		// Control characters other than tabs and line breaks: binary after all.
		if (!hasControlChars(text)) return text;
	} catch {
		// Not UTF-8.
	}
	return `\\x${bytes.toString('hex')}`;
}
const stringArg = (text: string): Arg => (BINARY.test(text) && text.length > 2 ? Buffer.from(text.slice(2), 'hex') : text);

/** Seconds as a short duration (`1d 2h`, `59m 59s`, `45s`): the TTL column. */
export function duration(seconds: number): string {
	const units: [string, number][] = [
		['d', 86_400],
		['h', 3_600],
		['m', 60],
		['s', 1],
	];
	const parts: string[] = [];
	let rest = seconds;
	for (const [unit, size] of units) {
		if (rest >= size || (unit === 's' && parts.length === 0)) {
			parts.push(`${Math.floor(rest / size)}${unit}`);
			rest %= size;
		}
		if (parts.length === 2) break;
	}
	return parts.join(' ');
}

/** A TTL as typed: seconds (`90`) or a duration (`1h 30m`, `2d`, `45s`); empty or -1: no expiry. */
export function parseDuration(text: string): number | null {
	const t = text.trim().toLowerCase();
	if (t === '' || t === '-1') return null;
	if (/^\d+$/.test(t)) return Number(t);
	const m = /^(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?\s*(?:(\d+)\s*s)?$/.exec(t);
	if (!m || !m.slice(1).some(Boolean)) throw new Error(`TTL "${text}" is not a duration (e.g. 3600, 1h 30m, 2d, 45s)`);
	const [d, h, min, s] = m.slice(1).map(x => Number(x ?? 0));
	return d * 86_400 + h * 3_600 + min * 60 + s;
}

/** `*`, `?`, `[` and `\` in a key, escaped for a MATCH pattern. */
export const globEscape = (text: string): string => text.replace(/[*?[\]\\]/g, c => `\\${c}`);

/** The pattern of a key group (`user` → `user:*`); `*` stays all keys. */
const patternOf = (table: string): string => (table === ALL_KEYS ? '*' : table);
const dbNumber = (schema: string): number => {
	const n = Number(/^db(\d+)$/.exec(schema)?.[1]);
	if (!Number.isInteger(n)) throw new Error(`Unknown database ${schema}`);
	return n;
};

type Reply = string | number | null | Buffer | Reply[] | Error;

function text(value: Reply): CellValue {
	if (value === null || value === undefined) return null;
	if (Buffer.isBuffer(value)) return value.toString('utf8');
	if (value instanceof Error) return `(error) ${value.message}`;
	if (Array.isArray(value)) return JSON.stringify(value.map(v => (Array.isArray(v) ? v : text(v))));
	return String(value);
}

/** A reply as a grid: scalars in one cell, flat arrays as rows, field/value pairs (HGETALL, CONFIG GET) as two columns. */
function replyResult(command: string, reply: Reply, started: number, maxRows: number): QueryResult {
	const done = (columns: string[], rows: CellValue[][]): QueryResult => ({ columns, rows: rows.slice(0, maxRows), truncated: rows.length > maxRows, durationMs: Date.now() - started });
	const name = command.toLowerCase();
	if (name === 'info' && typeof reply === 'string') {
		const rows: CellValue[][] = [];
		let section = '';
		for (const line of reply.split(/\r?\n/)) {
			if (line.startsWith('# ')) section = line.slice(2);
			else if (line.includes(':')) rows.push([section, line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1)]);
		}
		return done(['section', 'name', 'value'], rows);
	}
	if (name === 'client' && typeof reply === 'string' && reply.includes('id=')) {
		const clients = reply
			.trim()
			.split('\n')
			.map(line => Object.fromEntries(line.split(' ').map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)])));
		const columns = Object.keys(clients[0] ?? {});
		return done(
			columns,
			clients.map(c => columns.map(k => c[k] ?? null)),
		);
	}
	if (!Array.isArray(reply)) return done(['result'], [[text(reply)]]);
	if (['hgetall', 'config', 'hrandfield', 'xinfo'].includes(name) && reply.length % 2 === 0 && reply.every(v => !Array.isArray(v)))
		return done(
			['field', 'value'],
			Array.from({ length: reply.length / 2 }, (_v, i) => [text(reply[i * 2]), text(reply[i * 2 + 1])]),
		);
	if ((name === 'scan' || name === 'hscan' || name === 'sscan' || name === 'zscan') && reply.length === 2 && Array.isArray(reply[1])) {
		// One page of matches and the cursor to go on from ('0': complete). HSCAN and ZSCAN answer in pairs.
		const [cursor, items] = reply as [Reply, Reply[]];
		const pairs = (a: string, b: string): QueryResult =>
			done(
				[a, b],
				Array.from({ length: Math.floor(items.length / 2) }, (_v, i) => [text(items[i * 2]), text(items[i * 2 + 1])]),
			);
		const page =
			name === 'hscan'
				? pairs('field', 'value')
				: name === 'zscan'
					? pairs('member', 'score')
					: done(
							[name === 'sscan' ? 'member' : 'key'],
							items.map(v => [text(v)]),
						);
		return { ...page, cursor: String(text(cursor)) };
	}
	return done(
		['#', 'value'],
		reply.map((v, i) => [String(i + 1), text(v)]),
	);
}

/** What a key holds, as one cell: text for strings, JSON for the collection types (the first MAX_ELEMENTS elements). */
async function readValue(client: Redis, key: string, type: string): Promise<CellValue> {
	switch (type) {
		case 'string':
			return stringCell(await client.getBuffer(key));
		case 'hash': {
			const fields: Record<string, string> = {};
			let cursor = '0';
			do {
				const [next, pairs] = await client.hscan(key, cursor, 'COUNT', 500);
				for (let i = 0; i < pairs.length; i += 2) fields[pairs[i]] = pairs[i + 1];
				cursor = next;
			} while (cursor !== '0' && Object.keys(fields).length < MAX_ELEMENTS);
			return JSON.stringify(fields);
		}
		case 'list':
			return JSON.stringify(await client.lrange(key, 0, MAX_ELEMENTS - 1));
		case 'set': {
			const [, members] = await client.sscan(key, '0', 'COUNT', MAX_ELEMENTS);
			return JSON.stringify(members.sort());
		}
		case 'zset': {
			const flat = await client.zrange(key, 0, MAX_ELEMENTS - 1, 'WITHSCORES');
			return JSON.stringify(Array.from({ length: flat.length / 2 }, (_v, i) => ({ member: flat[i * 2], score: Number(flat[i * 2 + 1]) })));
		}
		case 'stream': {
			const entries = (await client.xrange(key, '-', '+', 'COUNT', 100)) as [string, string[]][];
			return JSON.stringify(entries.map(([id, f]) => ({ id, ...Object.fromEntries(Array.from({ length: f.length / 2 }, (_v, i) => [f[i * 2], f[i * 2 + 1]])) })));
		}
		case 'ReJSON-RL':
			return text((await client.call('JSON.GET', key)) as Reply);
		default:
			return null;
	}
}

/** Commands for writing a whole value of a type (after DEL), from what the cell holds. */
function writeCommands(key: string, type: string, value: CellValue): Arg[][] {
	if (value === null) throw new Error(`A ${type} key needs a value`);
	const parse = (): unknown => {
		try {
			return JSON.parse(value);
		} catch {
			throw new Error(`The value of ${key} must be JSON for a ${type}`);
		}
	};
	const strings = (v: unknown): string[] => {
		if (!Array.isArray(v)) throw new Error(`The value of ${key} must be a JSON array`);
		return v.map(x => (typeof x === 'string' ? x : JSON.stringify(x)));
	};
	switch (type) {
		case 'string':
			return [['SET', key, stringArg(value)]];
		case 'hash': {
			const v = parse();
			if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`The value of ${key} must be a JSON object`);
			const pairs = Object.entries(v as Record<string, unknown>).flatMap(([f, x]) => [f, typeof x === 'string' ? x : JSON.stringify(x)]);
			return pairs.length ? [['HSET', key, ...pairs]] : [];
		}
		case 'list': {
			const items = strings(parse());
			return items.length ? [['RPUSH', key, ...items]] : [];
		}
		case 'set': {
			const items = strings(parse());
			return items.length ? [['SADD', key, ...items]] : [];
		}
		case 'zset': {
			const v = parse();
			if (!Array.isArray(v)) throw new Error(`The value of ${key} must be a JSON array of { member, score }`);
			const pairs = v.flatMap(x => {
				const e = x as { member?: unknown; score?: unknown };
				if (e?.member === undefined || !Number.isFinite(Number(e.score))) throw new Error(`The value of ${key} must be a JSON array of { member, score }`);
				return [String(Number(e.score)), String(e.member)];
			});
			return pairs.length ? [['ZADD', key, ...pairs]] : [];
		}
		case 'ReJSON-RL':
			parse();
			return [['JSON.SET', key, '$', value]];
		default:
			throw new Error(`Keys of type ${type} can't be edited here; use the console`);
	}
}

const TYPES = ['string', 'hash', 'list', 'set', 'zset', 'ReJSON-RL'];

/** Levels of key groups (`a:*`, `a:b:*`, …). */
const MAX_DEPTH = 4;
/** More sub-groups than this under one group are ids (`user:1:*`, `user:2:*`, …), not groups: none are shown. */
const MAX_CHILDREN = 50;

/** Counts the key's prefixes up to MAX_DEPTH levels (`user`, `user:42` of `user:42:name`) into `prefixes`. Memcached, etcd and Consul group their keys the same way. */
export function countKeyPrefixes(prefixes: Map<string, number>, key: string, separator: string = SEPARATOR): void {
	let cut = key.indexOf(separator);
	for (let depth = 0; cut > 0 && depth < MAX_DEPTH; depth++) {
		const prefix = key.slice(0, cut);
		prefixes.set(prefix, (prefixes.get(prefix) ?? 0) + 1);
		cut = key.indexOf(separator, cut + 1);
	}
}

/**
 * Which prefixes become key groups: every first level; below it those with at least two keys, unless
 * a group has so many of them that they are ids rather than groups.
 */
export function subGroups(prefixes: Map<string, number>, separator: string = SEPARATOR): string[] {
	const children = new Map<string, string[]>();
	const top: string[] = [];
	for (const prefix of prefixes.keys()) {
		const cut = prefix.lastIndexOf(separator);
		if (cut < 0) top.push(prefix);
		else if ((prefixes.get(prefix) ?? 0) >= 2) (children.get(prefix.slice(0, cut)) ?? children.set(prefix.slice(0, cut), []).get(prefix.slice(0, cut))!).push(prefix);
	}
	const out: string[] = [];
	const visit = (prefix: string): void => {
		out.push(prefix);
		const below = children.get(prefix) ?? [];
		if (below.length <= MAX_CHILDREN) below.forEach(visit);
	};
	top.forEach(visit);
	return out;
}

export const redisDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const own = tlsOf(endpoint);
		const tls = own ? own.mode !== 'disable' : /^(1|true|yes)$/i.test(param(connection, 'tls') ?? param(connection, 'ssl') ?? '');
		const user = endpoint.user ?? connection.user;
		const initialDb = Number(connection.database) || 0;
		const options: RedisOptions = {
			host: endpoint.host ?? connection.host ?? 'localhost',
			port: endpoint.port ?? connection.port ?? 6379,
			...(connection.auth !== 'none' ? { username: user || undefined, password: endpoint.password } : {}),
			db: initialDb,
			connectionName: 'tystie',
			connectTimeout: CONNECT_TIMEOUT_MS,
			lazyConnect: true,
			// Fail instead of queueing forever while the server is gone; reconnects stay on.
			maxRetriesPerRequest: 1,
			enableOfflineQueue: false,
			...(tls ? { tls: own ? nodeTls(own, endpoint.servername) : {} } : {}),
		};
		/** The console's connection: `SELECT n` there changes its database. */
		const client = new Redis(options);
		await client.connect();
		// One connection per database for the explorer and the data view, so the console's SELECT never races them.
		const browser = new Map<number, Redis>();
		const on = async (db: number): Promise<Redis> => {
			let c = browser.get(db);
			if (!c) {
				c = new Redis({ ...options, db });
				await c.connect();
				browser.set(db, c);
			}
			return c;
		};
		/** BullMQ queues: tables without a `*` (see shared/bullmq). */
		const queues = bullmq(on, !!connection.readOnly);
		// The BullMQ platform (its own in the app, see shared/platforms/bullmq): the same connection, but
		// its tables are the job queues (of one prefix, if given) instead of key groups.
		const queuesOnly = connection.engine === 'bullmq';
		const queuePrefix = queuesOnly ? (connection.params?.prefix ?? '').trim() : '';
		/** BullMQ queues of a database, found by their meta hash; counted by BullMQ. */
		async function queueTablesOf(db: number, c: Redis): Promise<TableInfo[]> {
			const pattern = queuePrefix ? `${globEscape(queuePrefix)}:*:meta` : '*:meta';
			const names = await queues.find(c, (await scanKeys(c, pattern)).keys).catch(() => []);
			return Promise.all(
				names.map(async name => ({
					name,
					kind: 'table' as const,
					rowEstimate: await queues.count(db, name, undefined).catch(() => 0),
					sizeBytes: 0,
					paused: await queues.isPaused(db, name).catch(() => false),
					schedulers: await queues.schedulerSummary(db, name).catch(() => []),
				})),
			);
		}
		const info = await client.info('server');
		const version = /redis_version:(\S+)/.exec(info)?.[1] ?? '';
		const valkey = /valkey_version:(\S+)/.exec(info)?.[1];
		const dragonfly = /dragonfly_version:(?:df-)?(\S+)/.exec(info)?.[1];
		const readOnly = !!connection.readOnly;
		const commandFlags = new Map<string, string[]>();

		/** Whether a command writes (from COMMAND INFO; unknown commands count as writes). */
		async function writes(name: string, args: string[]): Promise<boolean> {
			const lower = name.toLowerCase();
			// Container commands (CONFIG SET, CLIENT KILL, …) are judged by their subcommand.
			const full = ['config', 'client', 'acl', 'cluster', 'script', 'function', 'memory', 'object', 'xinfo', 'command', 'slowlog', 'latency', 'module', 'debug'].includes(lower) && args[0] ? `${lower}|${args[0].toLowerCase()}` : lower;
			if (!commandFlags.has(full)) {
				try {
					const reply = (await client.call('COMMAND', 'INFO', full)) as [[string, number, string[]] | null];
					commandFlags.set(full, reply[0]?.[2] ?? ['write']);
				} catch {
					commandFlags.set(full, ['write']);
				}
			}
			const flags = commandFlags.get(full) ?? [];
			return flags.includes('write') || flags.includes('admin') || flags.includes('dangerous');
		}

		/** Keys matching a pattern, sorted; at most MAX_SCAN (then `complete` is false). */
		async function scanKeys(c: Redis, pattern: string): Promise<{ keys: string[]; complete: boolean }> {
			const keys = new Set<string>();
			let cursor = '0';
			do {
				const [next, batch] = await c.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
				for (const k of batch) keys.add(k);
				cursor = next;
			} while (cursor !== '0' && keys.size < MAX_SCAN);
			return { keys: [...keys].sort(), complete: cursor === '0' };
		}

		/** The table's pattern narrowed by the filter: a filter is itself a glob pattern (`user:1*`). */
		const matchOf = (table: string, filter: TableFilter): string => filter.where?.trim() || patternOf(table);

		const shape: Omit<TableShape, 'readOnly'> = {
			kind: 'table',
			columns: [
				{ name: 'key', type: 'string', nullable: false, hasDefault: false, generated: false },
				{ name: 'type', type: 'string', nullable: false, hasDefault: true, generated: false, options: TYPES },
				// Remaining time as a duration (`59m 59s`); typed back as seconds or a duration.
				{ name: 'ttl', type: 'duration', nullable: true, hasDefault: true, generated: false },
				{ name: 'value', type: 'text', nullable: true, hasDefault: false, generated: false },
			],
			primaryKey: ['key'],
		};

		/** The edits as command lines (shared by preview and apply). */
		async function commandsFor(c: Redis, changes: TableChanges): Promise<Arg[][]> {
			const { updates = [], inserts = [], deletes = [] } = changes;
			const out: Arg[][] = [];
			const keyOf = (k: Record<string, CellValue>): string => {
				const key = k?.key;
				if (typeof key !== 'string' || key === '') throw new Error('A key is not identified');
				return key;
			};
			const ttlOf = (v: CellValue | undefined): number | null => (v === null || v === undefined ? null : parseDuration(v));
			for (const d of deletes) out.push(['DEL', keyOf(d.key)]);
			for (const u of updates) {
				const key = keyOf(u.key);
				if ('key' in u.values) out.push(['RENAMENX', key, u.values.key ?? '']);
				const name = 'key' in u.values ? (u.values.key ?? key) : key;
				if ('type' in u.values) throw new Error("A key's type can't be changed; delete it and add a new one");
				if ('value' in u.values) {
					const type = await c.type(name);
					if (type === 'string') out.push(['SET', name, stringArg(u.values.value ?? ''), 'KEEPTTL']);
					else {
						// Collections are replaced as a whole, their TTL kept.
						const ttl = await c.ttl(name);
						out.push(['DEL', name], ...writeCommands(name, type, u.values.value ?? null));
						if (ttl > 0 && !('ttl' in u.values)) out.push(['EXPIRE', name, String(ttl)]);
					}
				}
				if ('ttl' in u.values) {
					const ttl = ttlOf(u.values.ttl);
					out.push(ttl === null ? ['PERSIST', name] : ['EXPIRE', name, String(ttl)]);
				}
			}
			for (const i of inserts) {
				const key = i.values.key;
				if (!key) throw new Error('A new key needs a name');
				const type = i.values.type || 'string';
				if (!TYPES.includes(type)) throw new Error(`Unknown type ${type}`);
				out.push(...writeCommands(key, type, i.values.value ?? (type === 'string' ? '' : null)));
				const ttl = ttlOf(i.values.ttl);
				if (ttl !== null) out.push(['EXPIRE', key, String(ttl)]);
			}
			return out;
		}

		const native: NativeTables = {
			async rows(schema: string, table: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
				if (queuesOnly) return queues.rows(dbNumber(schema), table, filter.where, limit, offset);
				const started = Date.now();
				const c = await on(dbNumber(schema));
				const { keys } = await scanKeys(c, matchOf(table, filter));
				if (/^\s*"?key"?\s+desc\s*$/i.test(filter.orderBy ?? '')) keys.reverse();
				const page = keys.slice(offset, offset + limit);
				const meta = await c
					.pipeline(
						page.flatMap(k => [
							['type', k],
							['ttl', k],
						]),
					)
					.exec();
				const rows = await Promise.all(
					page.map(async (key, i) => {
						const type = String(meta?.[i * 2]?.[1] ?? 'none');
						const ttl = Number(meta?.[i * 2 + 1]?.[1] ?? -1);
						return [key, type, ttl >= 0 ? duration(ttl) : null, await readValue(c, key, type)];
					}),
				);
				return { columns: ['key', 'type', 'ttl', 'value'], rows, truncated: keys.length > offset + limit, durationMs: Date.now() - started };
			},
			async count(schema: string, table: string, filter: TableFilter): Promise<number> {
				if (queuesOnly) return queues.count(dbNumber(schema), table, filter.where);
				const c = await on(dbNumber(schema));
				const match = matchOf(table, filter);
				if (match === '*') return c.dbsize();
				const { keys, complete } = await scanKeys(c, match);
				if (!complete) throw new Error(`More than ${MAX_SCAN.toLocaleString('en')} keys match; narrow the filter`);
				return keys.length;
			},
			async preview(schema: string, table: string, _shape: TableShape, changes: TableChanges): Promise<string[]> {
				if (queuesOnly) return queues.preview(dbNumber(schema), table, changes);
				// The same commands saving runs (a collection's type and TTL come from the server).
				return (await commandsFor(await on(dbNumber(schema)), changes)).map(cmd => cmd.map(quote).join(' '));
			},
			...(readOnly
				? {}
				: {
						async apply(schema: string, table: string, _shape: TableShape, changes: TableChanges): Promise<void> {
							if (queuesOnly) return queues.apply(dbNumber(schema), table, changes);
							const c = await on(dbNumber(schema));
							for (const d of changes.deletes ?? []) if (!(await c.exists(String(d.key.key)))) throw new Error(`Key ${d.key.key} no longer exists`);
							for (const u of changes.updates ?? []) if (!(await c.exists(String(u.key.key)))) throw new Error(`Key ${u.key.key} no longer exists`);
							for (const i of changes.inserts ?? []) if (i.values.key && (await c.exists(i.values.key))) throw new Error(`Key ${i.values.key} already exists`);
							const commands = await commandsFor(c, changes);
							// All or nothing: MULTI/EXEC runs them in one go.
							// `call` passes any command through (ioredis only knows the core ones by name, not JSON.SET).
							const results = await c.multi(commands.map(cmd => ['call', ...cmd])).exec();
							const failed = results?.find(([err]) => err);
							if (failed?.[0]) throw failed[0];
							if (results === null) throw new Error('The changes were not saved');
						},
					}),
		};

		const session: DriverSession = {
			serverVersion: valkey ? `Valkey ${valkey}` : dragonfly ? `Dragonfly ${dragonfly}` : `Redis ${version}`,
			native,

			async ping() {
				await client.ping();
			},

			async listSchemas(): Promise<SchemaInfo[]> {
				// BullMQ: the queues of the database the connection names, nothing else.
				if (queuesOnly) return [{ name: `db${initialDb}`, tables: await queueTablesOf(initialDb, await on(initialDb)) }];
				const keyspace = await client.info('keyspace');
				const sizes = new Map<number, number>();
				for (const m of keyspace.matchAll(/^db(\d+):keys=(\d+)/gm)) sizes.set(Number(m[1]), Number(m[2]));
				if (!sizes.has(initialDb)) sizes.set(initialDb, 0);
				const dbs = [...sizes.keys()].sort((a, b) => a - b);
				const schemas = await Promise.all(
					dbs.map(async db => {
						const c = await on(db);
						const total = sizes.get(db) ?? 0;
						// Groups from a sample of the keys; counts are scaled up when the sample is not everything.
						// Every prefix up to MAX_DEPTH levels (`user:`, `user:42:`), counted.
						const prefixes = new Map<string, number>();
						let cursor = '0';
						let seen = 0;
						do {
							const [next, batch] = await c.scan(cursor, 'COUNT', 1000);
							for (const key of batch) countKeyPrefixes(prefixes, key);
							seen += batch.length;
							cursor = next;
						} while (cursor !== '0' && seen < GROUP_SAMPLE);
						const scale = seen > 0 && cursor !== '0' ? total / seen : 1;
						const groups = subGroups(prefixes);
						const tables = [
							{ name: ALL_KEYS, kind: 'table' as const, rowEstimate: total, sizeBytes: 0 },
							...groups.map(prefix => ({ name: `${globEscape(prefix)}${SEPARATOR}*`, kind: 'table' as const, rowEstimate: Math.round((prefixes.get(prefix) ?? 0) * scale), sizeBytes: 0 })).sort((a, b) => a.name.localeCompare(b.name)),
						];
						return { name: `db${db}`, tables };
					}),
				);
				return schemas;
			},

			async listObjects(): Promise<ObjectGroup[]> {
				if (queuesOnly) return [];
				try {
					const users = (await client.call('ACL', 'USERS')) as string[];
					return [{ kind: 'user', items: users.map(name => ({ name })) }];
				} catch {
					return [];
				}
			},
			objectDefinition: async (kind, name) => (kind === 'user' && !queuesOnly ? aclDefinition((...args) => client.call(args[0], ...args.slice(1)), name) : null),

			async query(source: string, maxRows: number = MAX_QUERY_ROWS): Promise<QueryResult> {
				const started = Date.now();
				const [first, ...args] = tokenize(source.trim());
				if (!first) throw new Error('Empty command');
				const name = String(first);
				const lower = name.toLowerCase();
				if (['subscribe', 'psubscribe', 'ssubscribe', 'monitor', 'sync', 'psync', 'quit', 'reset'].includes(lower)) throw new Error(`${name.toUpperCase()} is not supported in the console`);
				if (readOnly && (await writes(name, args.map(String)))) throw new Error(`This connection is read-only; ${name.toUpperCase()} writes`);
				if (lower === 'select') {
					// The console's database; the explorer keeps its own connections.
					await client.select(Number(args[0]));
					return replyResult(name, 'OK', started, maxRows);
				}
				const reply = (await client.call(name, ...args)) as Reply;
				return replyResult(name, reply, started, maxRows);
			},

			...(queuesOnly ? {} : { redis: redisBrowser({ on, scanKeys, readOnly: !!connection.readOnly, stringCell, stringArg, parseDuration }) }),

			async queueAction(schema: string, table: string, action: QueueAction): Promise<QueueStatus> {
				if (!queuesOnly) throw new Error('Queue actions need a BullMQ connection');
				return queues.action(dbNumber(schema), table, action);
			},

			async queueLimits(schema: string, table: string, request: LimitsRequest): Promise<QueueStatus> {
				if (!queuesOnly) throw new Error('Queue limits need a BullMQ connection');
				return queues.limits(dbNumber(schema), table, request);
			},

			async queueJob(schema: string, table: string, id: string): Promise<JobLookup> {
				if (!queuesOnly) throw new Error('Jobs need a BullMQ connection');
				return queues.job(dbNumber(schema), table, id);
			},

			async queueMetrics(schema: string, table: string, minutes: number): Promise<QueueMetrics> {
				if (!queuesOnly) throw new Error('Queue metrics need a BullMQ connection');
				return queues.metrics(dbNumber(schema), table, minutes);
			},

			async queueSchedulers(schema: string, table: string, request: SchedulerRequest): Promise<SchedulerResponse> {
				if (!queuesOnly) throw new Error('Job schedulers need a BullMQ connection');
				return queues.schedulers(dbNumber(schema), table, request);
			},

			async tableInfo() {
				return queuesOnly ? queueShape : shape;
			},

			async diagram() {
				return { tables: [], relations: [] };
			},

			async tableDetails(schema: string, table: string): Promise<TableDetails> {
				if (queuesOnly) return queues.details(dbNumber(schema), table);
				const c = await on(dbNumber(schema));
				// The "DDL" of a key group: how its keys are typed and how much memory they take, from a sample.
				const { keys } = await scanKeys(c, patternOf(table));
				const sample = keys.slice(0, 200);
				const types = new Map<string, number>();
				let memory = 0;
				for (const key of sample) {
					const type = await c.type(key);
					types.set(type, (types.get(type) ?? 0) + 1);
					memory += Number(await c.call('MEMORY', 'USAGE', key).catch(() => 0)) || 0;
				}
				const lines = [`# ${patternOf(table)} in ${schema}: ${keys.length.toLocaleString('en')}${keys.length >= MAX_SCAN ? '+' : ''} keys`, `# types (first ${sample.length}): ${[...types].map(([t, n]) => `${t} ${n}`).join(', ') || '–'}`];
				if (sample.length) lines.push(`# memory (first ${sample.length}): ~${Math.round(memory / 1024)} KiB`);
				lines.push(`SCAN 0 MATCH ${quote(patternOf(table))} COUNT 1000`);
				return { foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: lines.join('\n') };
			},

			async columnCatalog() {
				return {};
			},

			activity: {
				async sessions(): Promise<ActivitySession[]> {
					const list = (await client.client('LIST')) as string;
					return list
						.trim()
						.split('\n')
						.filter(Boolean)
						.map(line => {
							const f = Object.fromEntries(line.split(' ').map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
							const age = Number(f.age ?? 0) * 1000;
							const idle = Number(f.idle ?? 0) * 1000;
							return {
								id: f.id ?? '',
								user: f.user ?? '',
								client: f.addr ?? '',
								database: `db${f.db ?? 0}`,
								application: f.name ?? '',
								state: f.cmd && f.cmd !== 'NULL' && idle === 0 ? 'active' : 'idle',
								wait: f.flags?.includes('b') ? 'blocked' : '',
								startedAt: new Date(Date.now() - age).toISOString(),
								durationMs: age,
								query: f.cmd ?? '',
								blockedBy: [],
							};
						});
				},
				async stop(id: string) {
					await client.client('KILL', 'ID', id);
				},
			},

			async close() {
				await queues.close();
				await Promise.allSettled([client.quit(), ...[...browser.values()].map(c => c.quit())]);
			},
		};
		return session;
	},
};
