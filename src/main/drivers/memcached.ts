import net from 'node:net';
import tls from 'node:tls';
import type { Connection, QueryResult, SchemaInfo } from '../../shared/ipc';
import { KV_LIST_MAX, KV_SCAN_MAX, KV_VALUE_MAX, memcachedKeyValid, type KvAttention, type KvKeyRow, type KvList, type KvMetric, type KvOverview, type KvRequest, type KvResponse, type KvStats, type KvTable, type KvValue } from '../../shared/kvStore';
import { countKeyPrefixes, subGroups } from './redis';
import { kvSchemas, kvSessionBase, valueBytes, valueText, wholeSeconds } from './kvCommon';
import { nodeTls, tlsOf } from './tls';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, queryResult, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Memcached over its text protocol, no client library (the protocol is a handful of lines). One
 * connection per session for commands, sent one after another; listing keys opens a connection of its
 * own, since `lru_crawler metadump` streams every key and holds the connection until it is done: the
 * list reads up to KV_SCAN_MAX keys and then hangs up. Servers before 1.4.31 have no metadump: their
 * keys come from `stats cachedump` per slab class, which shows only part of each class (at most 2 MB of
 * lines). Login: the text protocol's authentication (`-Y` auth file, 1.5.15 and later). Values are
 * shown, never logged.
 */

/** An exptime above this is a Unix time, below it seconds from now (the protocol's rule). */
const RELATIVE_MAX = 60 * 60 * 24 * 30;

type Step<T> = { used: number; done: false } | { used: number; done: true; value: T };
interface Pending {
	parse: (buf: Buffer) => Step<unknown>;
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
}

const CRLF = Buffer.from('\r\n');

/** A server error line, as an Error. */
function serverError(line: string): Error | null {
	if (line === 'ERROR') return new Error('Memcached does not know this command');
	const m = /^(CLIENT_ERROR|SERVER_ERROR)\s*(.*)$/.exec(line);
	if (!m) return null;
	if (/unauthenticated|authentication/i.test(m[2])) return new Error('Memcached asks for a login (it runs with an auth file). Choose the login user and password.');
	return new Error(`Memcached: ${m[2] || m[1]}`);
}

/** One line answer (STORED, DELETED, VERSION …, a number). */
const oneLine = (buf: Buffer): Step<string> => {
	const end = buf.indexOf(CRLF);
	return end < 0 ? { used: 0, done: false } : { used: end + 2, done: true, value: buf.subarray(0, end).toString('latin1') };
};

/**
 * Lines up to END (stats, metadump, cachedump), handed to `onLine` as they arrive; `onLine` returning
 * false stops reading (the caller hangs up). An error line ends it with the error.
 */
function lines(onLine: (line: string) => boolean | void): (buf: Buffer) => Step<{ error: Error | null; stopped: boolean }> {
	return buf => {
		let pos = 0;
		for (;;) {
			// Newer servers end metadump lines with a bare \n (and start with OK).
			const end = buf.indexOf(0x0a, pos);
			if (end < 0) return { used: pos, done: false };
			const line = buf.subarray(pos, end > pos && buf[end - 1] === 0x0d ? end - 1 : end).toString('utf8');
			pos = end + 1;
			if (line === 'OK' || line === '') continue;
			if (line === 'END') return { used: pos, done: true, value: { error: null, stopped: false } };
			const error = serverError(line);
			if (error || line.startsWith('BUSY')) return { used: pos, done: true, value: { error: error ?? new Error(line), stopped: false } };
			if (onLine(line) === false) return { used: pos, done: true, value: { error: null, stopped: true } };
		}
	};
}

interface Item {
	key: string;
	flags: number;
	bytes: number;
	cas?: string;
	data: Buffer;
}

/** VALUE blocks up to END (get, gets, gat, gats). */
const values = (buf: Buffer): Step<{ items: Item[]; error: Error | null }> => {
	const items: Item[] = [];
	let pos = 0;
	for (;;) {
		const end = buf.indexOf(CRLF, pos);
		if (end < 0) return { used: 0, done: false };
		const line = buf.subarray(pos, end).toString('utf8');
		if (line === 'END') return { used: end + 2, done: true, value: { items, error: null } };
		const error = serverError(line);
		if (error) return { used: end + 2, done: true, value: { items, error } };
		const m = /^VALUE (\S+) (\d+) (\d+)(?: (\d+))?$/.exec(line);
		if (!m) return { used: end + 2, done: true, value: { items, error: new Error(`Memcached answered ${line.slice(0, 80)}`) } };
		const bytes = Number(m[3]);
		if (buf.length < end + 2 + bytes + 2) return { used: 0, done: false };
		items.push({ key: m[1], flags: Number(m[2]), bytes, ...(m[4] ? { cas: m[4] } : {}), data: Buffer.from(buf.subarray(end + 2, end + 2 + bytes)) });
		pos = end + 2 + bytes + 2;
	}
};

/** A connection to the server: commands are written right away, their answers read in order. */
class McSocket {
	private buf: Buffer = Buffer.alloc(0);
	private readonly queue: Pending[] = [];
	private failure: Error | null = null;

	constructor(private readonly socket: net.Socket) {
		socket.on('data', (chunk: Buffer) => {
			this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
			this.drain();
		});
		const fail = (err: Error): void => {
			this.failure ??= err;
			for (const p of this.queue.splice(0)) p.reject(this.failure);
		};
		socket.on('error', fail);
		socket.on('close', () => fail(new Error('Memcached closed the connection')));
	}

	private drain(): void {
		while (this.queue.length) {
			const step = this.queue[0].parse(this.buf);
			if (step.used) this.buf = this.buf.subarray(step.used);
			if (!step.done) return;
			this.queue.shift()!.resolve(step.value);
		}
	}

	send<T>(data: string | Buffer, parse: (buf: Buffer) => Step<T>): Promise<T> {
		if (this.failure) return Promise.reject(this.failure);
		return new Promise<T>((resolve, reject) => {
			this.queue.push({ parse, resolve: resolve as (v: unknown) => void, reject });
			this.socket.write(data);
		});
	}

	/** A one-line command; an error line rejects. */
	async line(command: string | Buffer): Promise<string> {
		const answer = await this.send(typeof command === 'string' ? `${command}\r\n` : command, oneLine);
		const error = serverError(answer);
		if (error) throw error;
		return answer;
	}

	async lines(command: string, onLine: (line: string) => boolean | void): Promise<{ stopped: boolean }> {
		const { error, stopped } = await this.send(`${command}\r\n`, lines(onLine));
		if (error) throw error;
		return { stopped };
	}

	async stats(group: string = ''): Promise<Map<string, string>> {
		const out = new Map<string, string>();
		await this.lines(group ? `stats ${group}` : 'stats', line => {
			const m = /^STAT (\S+) ?(.*)$/.exec(line);
			if (m) out.set(m[1], m[2]);
		});
		return out;
	}

	async get(command: string): Promise<Item[]> {
		const { items, error } = await this.send(`${command}\r\n`, values);
		if (error) throw error;
		return items;
	}

	close(): void {
		this.socket.destroy();
	}
}

function dial(connection: Connection, endpoint: Endpoint): Promise<McSocket> {
	const host = (endpoint.host ?? connection.host ?? '127.0.0.1').trim();
	const port = endpoint.port ?? connection.port ?? 11211;
	const own = tlsOf(endpoint);
	const secure = !!own && own.mode !== 'disable';
	return new Promise<McSocket>((resolve, reject) => {
		const socket = secure ? tls.connect({ host, port, ...nodeTls(own, endpoint.servername ?? host) }) : net.connect({ host, port });
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error(`Memcached at ${host}:${port} did not answer in time`));
		}, CONNECT_TIMEOUT_MS);
		socket.once(secure ? 'secureConnect' : 'connect', () => {
			clearTimeout(timer);
			socket.setNoDelay(true);
			socket.removeAllListeners('error');
			resolve(new McSocket(socket));
		});
		socket.once('error', (err: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			const tunnel = endpoint.tunnelError?.();
			if (tunnel) reject(new Error(tunnel));
			else if (err.code === 'ECONNREFUSED') reject(new Error(`Nothing answers on ${host}:${port}. Check host and port.`));
			else if (secure && /wrong version number|EPROTO|ECONNRESET/i.test(`${err.code} ${err.message}`)) reject(new Error('The server does not speak TLS on this port. Choose the mode disable in the SSL/TLS tab.'));
			else reject(err);
		});
	});
}

/** A new connection, logged in when the connection has a login. */
async function open(connection: Connection, endpoint: Endpoint): Promise<McSocket> {
	const sock = await dial(connection, endpoint);
	if (connection.auth === 'password') {
		const user = endpoint.user ?? connection.user ?? '';
		const secret = Buffer.from(`${user} ${endpoint.password ?? ''}`, 'utf8');
		// The text protocol's login: any key, the data is "user password" (memcached -Y, 1.5.15 and later).
		const answer = await sock.line(Buffer.concat([Buffer.from(`set auth 0 0 ${secret.length}\r\n`), secret, CRLF])).catch((err: Error) => {
			sock.close();
			throw /does not know|unauthenticated|login/i.test(err.message) ? new Error('Memcached refused the login. Check user and password, and that the server runs with an auth file (-Y, 1.5.15 and later).') : err;
		});
		if (answer !== 'STORED') {
			sock.close();
			throw new Error('Memcached refused the login. Check user and password.');
		}
	}
	return sock;
}

/** `1.6.21` ≥ `1.4.31`. */
export function versionAtLeast(version: string, wanted: string): boolean {
	const a = version.split(/[.-]/).map(n => Number.parseInt(n, 10) || 0);
	const b = wanted.split('.').map(Number);
	for (let i = 0; i < b.length; i++) {
		if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i];
	}
	return true;
}

/** `key=a%3Ab exp=-1 la=1700000000 …` of a metadump line. */
export function metadumpFields(line: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const m of line.matchAll(/(\w+)=(\S*)/g)) out[m[1]] = m[2];
	return out;
}

const decodeKey = (key: string): string => {
	try {
		return decodeURIComponent(key);
	} catch {
		return key;
	}
};

// ---- the console ----

interface Token {
	text: string;
	start: number;
	end: number;
	quoted: boolean;
}

/** A console line's words; "double quoted" words read like JSON strings (\n, \", \\). */
export function consoleTokens(line: string): Token[] {
	const out: Token[] = [];
	const word = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = word.exec(line))) {
		let text = m[2] ?? m[1];
		if (m[1] !== undefined) {
			try {
				text = JSON.parse(`"${m[1]}"`) as string;
			} catch {
				text = m[1];
			}
		}
		out.push({ text, start: m.index, end: m.index + m[0].length, quoted: m[1] !== undefined });
	}
	return out;
}

const isWhole = (s: string | undefined): boolean => s !== undefined && /^\d+$/.test(s);

export const MEMCACHED_HELP =
	'get, gets, gat, gats, set, add, replace, append, prepend, cas, incr, decr, delete, touch, stats, flush_all, version, verbosity, lru_crawler metadump. Storage commands: set <key> [<flags> <exptime>] <value>, the value is the rest of the line or a "quoted" string.';

class MemcachedSession {
	/** Server time minus ours, in seconds (TTLs are read against the server's clock). */
	private offset: number = 0;
	private chain: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly main: McSocket,
		readonly version: string,
		private readonly connection: Connection,
		private readonly endpoint: Endpoint,
	) {}

	/** One command (or a few) at a time on the main connection. */
	private run<T>(work: (sock: McSocket) => Promise<T>): Promise<T> {
		const next = this.chain.then(() => work(this.main));
		this.chain = next.catch(() => undefined);
		return next;
	}

	serverNow(): number {
		return Date.now() / 1000 + this.offset;
	}

	async stats(group: string = ''): Promise<Map<string, string>> {
		const stats = await this.run(sock => sock.stats(group));
		if (!group && stats.has('time')) this.offset = Number(stats.get('time')) - Date.now() / 1000;
		return stats;
	}

	/** seconds → the protocol's exptime (0: none; beyond 30 days as a Unix time). */
	exptime(ttl: number | null | undefined): number {
		if (!ttl || ttl <= 0) return 0;
		const seconds = wholeSeconds(ttl);
		return seconds > RELATIVE_MAX ? Math.round(this.serverNow()) + seconds : seconds;
	}

	ttlOf(exp: number): number | null {
		return exp <= 0 ? null : Math.max(0, Math.round(exp - this.serverNow()));
	}

	// ---- keys ----

	/** Every key (up to KV_SCAN_MAX) whose name starts with `prefix` and holds `search`, on a connection of its own; at most `limit` of them returned. */
	async list(prefix: string, search: string, limit: number = KV_LIST_MAX): Promise<KvList> {
		await this.stats();
		const needle = search.toLowerCase();
		const matches = (key: string): boolean => key.startsWith(prefix) && (!needle || key.toLowerCase().includes(needle));
		if (!versionAtLeast(this.version, '1.4.31')) return this.cachedump(matches, limit);
		const rows: KvKeyRow[] = [];
		let scanned = 0;
		let capped = false;
		for (let attempt = 0; ; attempt++) {
			const sock = await open(this.connection, this.endpoint);
			try {
				const { stopped } = await sock.lines('lru_crawler metadump all', line => {
					const f = metadumpFields(line);
					if (f.key === undefined) return;
					scanned++;
					const key = decodeKey(f.key);
					if (matches(key)) {
						const exp = Number(f.exp ?? -1);
						rows.push({ key, ttl: exp < 0 ? null : this.ttlOf(exp), size: f.size !== undefined ? Number(f.size) : null, lastAccess: f.la ? Number(f.la) * 1000 - this.offset * 1000 : null });
					}
					if (scanned >= KV_SCAN_MAX) return false;
				});
				capped = stopped;
				break;
			} catch (err) {
				// Another metadump runs (one at a time per server): wait a little and try again.
				if (/^BUSY/.test((err as Error).message) && attempt < 10) {
					await new Promise(r => setTimeout(r, 300));
					continue;
				}
				// No crawler (started with -o no_lru_crawler): the old way.
				if (/disabled|does not know/i.test((err as Error).message)) return this.cachedump(matches, limit);
				throw err;
			} finally {
				sock.close();
			}
		}
		rows.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
		return { keys: rows.slice(0, limit), folders: [], capped: capped || rows.length > limit, total: capped ? null : rows.length };
	}

	/** Servers without metadump: `stats cachedump` per slab class (part of each class only). */
	private async cachedump(matches: (key: string) => boolean, limit: number): Promise<KvList> {
		const items = await this.stats('items');
		const stats = await this.stats();
		const started = Number(stats.get('time') ?? 0) - Number(stats.get('uptime') ?? 0);
		const classes = [...new Set([...items.keys()].map(k => /^items:(\d+):number$/.exec(k)?.[1]).filter((c): c is string => !!c))];
		const rows: KvKeyRow[] = [];
		for (const cls of classes) {
			await this.run(sock =>
				sock.lines(`stats cachedump ${cls} 0`, line => {
					const m = /^ITEM (\S+) \[(\d+) b; (\d+) s\]$/.exec(line);
					if (!m || !matches(m[1])) return;
					// For keys without expiry old servers report a time before their own start.
					const exp = Number(m[3]);
					rows.push({ key: m[1], size: Number(m[2]), ttl: exp <= started + 1 ? null : this.ttlOf(exp) });
					if (rows.length >= KV_SCAN_MAX) return false;
				}),
			);
		}
		rows.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
		return { keys: rows.slice(0, limit), folders: [], capped: rows.length > limit, total: null, partial: true };
	}

	async get(key: string): Promise<KvValue | null> {
		if (!memcachedKeyValid(key)) throw new Error('A Memcached key has 1 to 250 bytes and no spaces');
		const [item] = await this.run(sock => sock.get(`gets ${key}`));
		if (!item) return null;
		const meta = await this.debugOne(key);
		const shown = item.data.length > KV_VALUE_MAX ? item.data.subarray(0, KV_VALUE_MAX) : item.data;
		const exp = meta?.exp !== undefined ? Number(meta.exp) : undefined;
		return {
			key,
			value: valueText(shown),
			bytes: item.bytes,
			truncated: shown.length < item.data.length,
			flags: item.flags,
			...(item.cas ? { cas: item.cas } : {}),
			...(exp !== undefined ? { ttl: exp < 0 ? null : Math.max(0, exp) } : {}),
			...(meta?.la !== undefined ? { lastAccess: Date.now() - Number(meta.la) * 1000 } : {}),
			...(meta?.cls !== undefined ? { slabClass: Number(meta.cls) } : {}),
			...(meta?.fetch !== undefined ? { fetched: meta.fetch === 'yes' } : {}),
		};
	}

	/** `me` answers with seconds left (exp) and seconds since the last access (la). */
	private async debugOne(key: string): Promise<Record<string, string> | null> {
		if (!versionAtLeast(this.version, '1.5.19')) return null;
		const answer = await this.run(sock => sock.send(`me ${key}\r\n`, meAnswer)).catch(() => null);
		return answer ? metadumpFields(answer) : null;
	}

	async put(key: string, value: string, ttl: number | null | undefined, flags: number | undefined, onlyNew: boolean): Promise<void> {
		if (!memcachedKeyValid(key)) throw new Error('A Memcached key has 1 to 250 bytes and no spaces');
		const data = valueBytes(value);
		let seconds = ttl;
		let keepFlags = flags;
		// A changed value keeps the key's expiry and flags unless new ones are given.
		if (seconds === undefined || keepFlags === undefined) {
			const meta = await this.debugOne(key);
			if (seconds === undefined && meta?.exp !== undefined) seconds = Number(meta.exp) < 0 ? null : Number(meta.exp);
			if (keepFlags === undefined) keepFlags = (await this.run(sock => sock.get(`get ${key}`)))[0]?.flags ?? 0;
		}
		const verb = onlyNew ? 'add' : 'set';
		const answer = await this.run(sock => sock.line(Buffer.concat([Buffer.from(`${verb} ${key} ${keepFlags ?? 0} ${this.exptime(seconds)} ${data.length}\r\n`), data, CRLF])));
		if (answer === 'NOT_STORED') throw new Error(onlyNew ? `The key ${key} exists already` : `Memcached did not store ${key}`);
		if (answer !== 'STORED') throw new Error(`Memcached answered ${answer}`);
	}

	async touch(key: string, ttl: number): Promise<void> {
		const answer = await this.run(sock => sock.line(`touch ${key} ${this.exptime(ttl)}`));
		if (answer === 'NOT_FOUND') throw new Error(`The key ${key} no longer exists`);
	}

	async remove(key: string): Promise<void> {
		const answer = await this.run(sock => sock.line(`delete ${key}`));
		if (answer !== 'DELETED' && answer !== 'NOT_FOUND') throw new Error(`Memcached answered ${answer}`);
	}

	// ---- numbers ----

	async overview(): Promise<KvOverview> {
		const [s, settings] = await Promise.all([this.stats(), this.stats('settings').catch(() => new Map<string, string>())]);
		const n = (k: string): number => Number(s.get(k) ?? 0);
		const hits = n('get_hits');
		const misses = n('get_misses');
		const metrics: KvMetric[] = [
			{ id: 'version', value: s.get('version') ?? this.version, unit: 'text' },
			{ id: 'uptime', value: n('uptime'), unit: 'seconds' },
			{ id: 'items', value: n('curr_items'), unit: 'count' },
			{ id: 'memory', value: n('bytes'), unit: 'bytes', max: n('limit_maxbytes') },
			...(hits + misses > 0 ? [{ id: 'hitRatio', value: hits / (hits + misses), unit: 'ratio' as const }] : []),
			{ id: 'evictions', value: n('evictions'), unit: 'count' },
			{ id: 'connections', value: n('curr_connections'), unit: 'count', ...(settings.get('maxconns') ? { max: Number(settings.get('maxconns')) } : {}) },
			{ id: 'getsSets', value: `${n('cmd_get').toLocaleString('en')} / ${n('cmd_set').toLocaleString('en')}`, unit: 'text' },
			{ id: 'threads', value: n('threads'), unit: 'count' },
		];
		const attention: KvAttention[] = [];
		if (n('evictions') > 0) attention.push({ kind: 'evictions', tone: 'warn', n: n('evictions') });
		if (n('limit_maxbytes') > 0 && n('bytes') / n('limit_maxbytes') > 0.95) attention.push({ kind: 'memoryFull', tone: 'warn', n: n('bytes') / n('limit_maxbytes') });
		if (!versionAtLeast(this.version, '1.4.31')) attention.push({ kind: 'partialList', tone: 'quiet', n: 1, detail: this.version });
		return { metrics, attention, tables: [] };
	}

	async statistics(): Promise<KvStats> {
		const [s, slabs, items] = await Promise.all([this.stats(), this.stats('slabs').catch(() => new Map<string, string>()), this.stats('items').catch(() => new Map<string, string>())]);
		const classes = [...new Set([...slabs.keys(), ...items.keys()].map(k => /^(?:items:)?(\d+):/.exec(k)?.[1]).filter((c): c is string => !!c))].sort((a, b) => Number(a) - Number(b));
		const slab = (cls: string, k: string): number | null => (slabs.has(`${cls}:${k}`) ? Number(slabs.get(`${cls}:${k}`)) : null);
		const item = (cls: string, k: string): number | null => (items.has(`items:${cls}:${k}`) ? Number(items.get(`items:${cls}:${k}`)) : null);
		const table: KvTable = {
			id: 'slabs',
			columns: ['class', 'chunkSize', 'pages', 'usedChunks', 'freeChunks', 'items', 'age', 'evicted', 'expiredUnfetched', 'evictedUnfetched', 'outOfMemory'],
			numeric: ['class', 'chunkSize', 'pages', 'usedChunks', 'freeChunks', 'items', 'age', 'evicted', 'expiredUnfetched', 'evictedUnfetched', 'outOfMemory'],
			rows: classes.map(c => [
				Number(c),
				slab(c, 'chunk_size'),
				slab(c, 'total_pages'),
				slab(c, 'used_chunks'),
				slab(c, 'free_chunks'),
				item(c, 'number'),
				item(c, 'age'),
				item(c, 'evicted'),
				item(c, 'expired_unfetched'),
				item(c, 'evicted_unfetched'),
				item(c, 'outofmemory'),
			]),
		};
		return { tables: [table], raw: [...s.entries()] };
	}

	// ---- the console ----

	async console(line: string, maxRows: number): Promise<QueryResult> {
		const started = Date.now();
		const tokens = consoleTokens(line.trim());
		const verb = (tokens[0]?.text ?? '').toLowerCase();
		const args = tokens.slice(1).map(t => t.text);
		const result = (answer: string, affected?: number): QueryResult => queryResult(['result'], [[answer]], started, affected);
		if (/\r|\n/.test(line.trim())) throw new Error('One command per line');
		const keysOk = (keys: string[]): void => {
			if (!keys.length) throw new Error(`${verb} needs at least one key`);
			for (const k of keys) if (!memcachedKeyValid(k)) throw new Error(`${k} is no Memcached key (1 to 250 bytes, no spaces)`);
		};
		switch (verb) {
			case 'get':
			case 'gets':
			case 'gat':
			case 'gats': {
				const touching = verb.startsWith('gat');
				if (touching && !isWhole(args[0])) throw new Error(`${verb} <exptime> <key> [<key> …]`);
				const keys = touching ? args.slice(1) : args;
				keysOk(keys);
				const found = await this.run(sock => sock.get(`${verb} ${touching ? `${args[0]} ` : ''}${keys.join(' ')}`));
				const cas = verb === 'gets' || verb === 'gats';
				return queryResult(
					['key', 'value', 'flags', 'bytes', ...(cas ? ['cas'] : [])],
					found.map(i => [i.key, valueText(i.data.length > KV_VALUE_MAX ? i.data.subarray(0, KV_VALUE_MAX) : i.data), i.flags, i.bytes, ...(cas ? [i.cas ?? null] : [])]),
					started,
					undefined,
					maxRows,
				);
			}
			case 'set':
			case 'add':
			case 'replace':
			case 'append':
			case 'prepend':
			case 'cas': {
				const key = tokens[1];
				if (!key) throw new Error(`${verb} <key> ${verb === 'cas' ? '<flags> <exptime> <cas unique>' : '[<flags> <exptime>]'} <value>`);
				keysOk([key.text]);
				// set key flags exptime value… or set key value…; cas always with flags, exptime and the unique.
				const numbers = verb === 'cas' ? 3 : isWhole(tokens[2]?.text) && isWhole(tokens[3]?.text) && tokens.length >= 5 ? 2 : 0;
				if (verb === 'cas' && !(isWhole(tokens[2]?.text) && isWhole(tokens[3]?.text) && isWhole(tokens[4]?.text))) throw new Error('cas <key> <flags> <exptime> <cas unique> <value>');
				const first = tokens[2 + numbers];
				if (!first) throw new Error(`${verb} needs a value`);
				const rest = tokens.slice(2 + numbers);
				const value = rest.length === 1 && first.quoted ? first.text : line.trim().slice(first.start);
				const data = valueBytes(value);
				const [flags, exptime, unique] = numbers ? [tokens[2].text, tokens[3].text, tokens[4]?.text] : ['0', '0', undefined];
				const head = `${verb} ${key.text} ${flags} ${exptime} ${data.length}${verb === 'cas' ? ` ${unique}` : ''}\r\n`;
				const answer = await this.run(sock => sock.line(Buffer.concat([Buffer.from(head), data, CRLF])));
				return result(answer, answer === 'STORED' ? 1 : 0);
			}
			case 'incr':
			case 'decr': {
				keysOk(args.slice(0, 1));
				const by = args[1] ?? '1';
				if (!isWhole(by)) throw new Error(`${verb} <key> <value>`);
				return result(await this.run(sock => sock.line(`${verb} ${args[0]} ${by}`)));
			}
			case 'delete':
				keysOk(args.slice(0, 1));
				if (args.length > 1) throw new Error('delete <key>');
				return result(await this.run(sock => sock.line(`delete ${args[0]}`)));
			case 'touch':
				keysOk(args.slice(0, 1));
				if (!isWhole(args[1])) throw new Error('touch <key> <exptime>');
				return result(await this.run(sock => sock.line(`touch ${args[0]} ${args[1]}`)));
			case 'flush_all':
				if (args[0] !== undefined && !isWhole(args[0])) throw new Error('flush_all [<delay>]');
				return result(await this.run(sock => sock.line(args[0] ? `flush_all ${args[0]}` : 'flush_all')));
			case 'version':
				return result(await this.run(sock => sock.line('version')));
			case 'verbosity':
				if (!isWhole(args[0])) throw new Error('verbosity <level>');
				return result(await this.run(sock => sock.line(`verbosity ${args[0]}`)));
			case 'stats': {
				if (args.some(a => !/^[\w.-]+$/.test(a))) throw new Error('stats [<group> …]');
				const rows: (string | null)[][] = [];
				let truncated = false;
				await this.run(sock =>
					sock.lines(args.length ? `stats ${args.join(' ')}` : 'stats', l => {
						if (rows.length >= maxRows) {
							truncated = true;
							return;
						}
						const stat = /^STAT (\S+) ?(.*)$/.exec(l);
						const item = /^ITEM (\S+) (.*)$/.exec(l);
						rows.push(stat ? [stat[1], stat[2]] : item ? [item[1], item[2]] : [l, null]);
					}),
				);
				return queryResult([args[0] === 'cachedump' ? 'key' : 'stat', 'value'], rows, started, undefined, maxRows, truncated);
			}
			case 'lru_crawler': {
				if ((args[0] ?? '').toLowerCase() !== 'metadump' || !/^(all|hash|[\d,]+)$/.test(args[1] ?? '')) throw new Error('lru_crawler metadump all | <class ids>');
				const rows: (string | null)[][] = [];
				const sock = await open(this.connection, this.endpoint);
				let stopped = false;
				try {
					({ stopped } = await sock.lines(`lru_crawler metadump ${args[1]}`, l => {
						const f = metadumpFields(l);
						rows.push([decodeKey(f.key ?? l), f.exp ?? null, f.la ?? null, f.cas ?? null, f.fetch ?? null, f.cls ?? null, f.size ?? null]);
						if (rows.length >= maxRows) return false;
					}));
				} finally {
					sock.close();
				}
				return queryResult(['key', 'exp', 'la', 'cas', 'fetch', 'cls', 'size'], rows, started, undefined, maxRows, stopped);
			}
			default:
				throw new Error(`Unknown command ${tokens[0]?.text ?? ''}. Memcached commands: ${MEMCACHED_HELP}`);
		}
	}

	close(): void {
		this.main.close();
	}
}

/** `me` answers ME … or EN (not found), one line. */
const meAnswer = (buf: Buffer): Step<string | null> => {
	const step = oneLine(buf);
	if (!step.done) return step;
	return { ...step, value: step.value.startsWith('ME ') ? step.value : null };
};

/** Keys read on connect to find the key groups. */
const GROUP_SAMPLE = 20_000;

export const memcachedDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const main = await open(connection, endpoint);
		let version: string;
		try {
			version = (await main.line('version')).replace(/^VERSION\s*/, '');
		} catch (err) {
			main.close();
			throw err;
		}
		const mc = new MemcachedSession(main, version, connection, endpoint);
		await mc.stats().catch(() => undefined);
		const kv = async (request: KvRequest): Promise<KvResponse> => {
			switch (request.op) {
				case 'list':
					return { op: 'list', list: await mc.list(request.prefix, request.search) };
				case 'get':
					return { op: 'get', value: await mc.get(request.key) };
				case 'put':
					await mc.put(request.key, request.value, request.ttl, request.flags, !!request.onlyNew);
					return { op: 'done' };
				case 'touch':
					await mc.touch(request.key, request.ttl);
					return { op: 'done' };
				case 'delete':
					await mc.remove(request.key);
					return { op: 'done' };
				case 'overview':
					return { op: 'overview', overview: await mc.overview() };
				case 'stats':
					return { op: 'stats', stats: await mc.statistics() };
				default:
					throw new Error('Memcached can not do this');
			}
		};
		return {
			...kvSessionBase('Memcached'),
			serverVersion: `Memcached ${version}`,
			ping: async () => void (await main.line('version')),
			async listSchemas(): Promise<SchemaInfo[]> {
				const s = await mc.stats();
				const rows = Number(s.get('curr_items') ?? 0);
				// Key groups by prefix the way Redis has them (`user:*`, `user:42:*`): from a sample of the keys, counts scaled up.
				const { keys } = await mc.list('', '', GROUP_SAMPLE).catch(() => ({ keys: [] as KvKeyRow[] }));
				const prefixes = new Map<string, number>();
				for (const k of keys) countKeyPrefixes(prefixes, k.key);
				const scale = keys.length && rows > keys.length ? rows / keys.length : 1;
				const groups = subGroups(prefixes).map(prefix => ({ prefix: `${prefix}:*`, count: Math.round((prefixes.get(prefix) ?? 0) * scale) }));
				return kvSchemas(
					{ rows, bytes: Number(s.get('bytes') ?? 0) },
					groups.sort((a, b) => a.prefix.localeCompare(b.prefix)),
				);
			},
			query: (sql: string, maxRows: number = MAX_QUERY_ROWS) => mc.console(sql, maxRows),
			kv,
			close: async () => mc.close(),
		};
	},
};
