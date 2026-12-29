import type Redis from 'ioredis';
import { randomUUID } from 'node:crypto';
import type { CellValue } from '../../shared/ipc';
import { REDIS_TYPES, type RedisContent, type RedisEdit, type RedisKeyList, type RedisKeyValue, type RedisRequest, type RedisResponse, type RedisKeyRow } from '../../shared/redisBrowser';

/** Elements read per page of a collection; hashes and sets (read by scan) at most this many. */
const MAX_PAGE = 1000;
/** Stream entries shown, newest first. */
const STREAM_ENTRIES = 200;

/** What the Redis driver lends the browser (the connection per database, its key scan, binary-safe strings). */
export interface RedisBrowserDeps {
	on: (db: number) => Promise<Redis>;
	scanKeys: (c: Redis, pattern: string) => Promise<{ keys: string[]; complete: boolean }>;
	readOnly: boolean;
	/** A string value as text, or `\x…` hex when it is binary. */
	stringCell: (bytes: Buffer | null) => CellValue;
	/** `\x…` back to bytes. */
	stringArg: (text: string) => string | Buffer;
	/** `3600`, `1h 30m` → seconds; empty → null. */
	parseDuration: (text: string) => number | null;
}

const pairs = (flat: string[]): [string, string][] => Array.from({ length: flat.length / 2 }, (_v, i) => [flat[i * 2], flat[i * 2 + 1]]);
const clampLimit = (limit: number): number => Math.max(1, Math.min(MAX_PAGE, Math.floor(limit) || 100));

/** The key browser: list keys, read one by its type, change single elements of it. */
export function redisBrowser(deps: RedisBrowserDeps) {
	const { on, scanKeys, readOnly } = deps;

	/** Characters of a gallery preview. */
	const PREVIEW_CHARS = 160;
	/** Size and the first entries of each key, in one round trip (the gallery). */
	async function previews(c: Redis, rows: RedisKeyRow[]): Promise<RedisKeyRow[]> {
		const plan: Record<string, (k: string) => string[][]> = {
			string: k => [
				['strlen', k],
				['getrange', k, '0', String(PREVIEW_CHARS * 2)],
			],
			hash: k => [
				['hlen', k],
				['hscan', k, '0', 'COUNT', '6'],
			],
			list: k => [
				['llen', k],
				['lrange', k, '0', '5'],
			],
			set: k => [
				['scard', k],
				['sscan', k, '0', 'COUNT', '6'],
			],
			zset: k => [
				['zcard', k],
				['zrange', k, '0', '5', 'WITHSCORES'],
			],
			stream: k => [
				['xlen', k],
				['xrevrange', k, '+', '-', 'COUNT', '1'],
			],
			'ReJSON-RL': k => [['call', 'JSON.GET', k]],
		};
		const cmds = rows.map(r => plan[r.type]?.(r.key) ?? []);
		const flat = cmds.flat().map(([name, ...args]) => (name === 'call' ? args : [name, ...args]));
		const replies = flat.length ? ((await c.pipeline(flat).exec()) ?? []) : [];
		let at = 0;
		const line = (text: string): string => {
			const one = text.replace(/\s+/g, ' ').trim();
			return one.length > PREVIEW_CHARS ? `${one.slice(0, PREVIEW_CHARS)}…` : one;
		};
		return rows.map((row, i) => {
			const mine = replies.slice(at, at + cmds[i].length).map(r => (r?.[0] ? null : r?.[1]));
			at += cmds[i].length;
			if (!cmds[i].length) return row;
			if (row.type === 'ReJSON-RL') return { ...row, preview: line(String(mine[0] ?? '')), size: null };
			const size = Number(mine[0] ?? 0);
			const v = mine[1];
			let preview = '';
			if (row.type === 'string') preview = String(v ?? '');
			else if (row.type === 'hash' || row.type === 'set') {
				const items = ((v as [string, string[]] | null)?.[1] ?? []) as string[];
				preview = row.type === 'hash' ? items.reduce<string[]>((out, x, j) => (j % 2 ? [...out.slice(0, -1), `${out.at(-1)}: ${x}`] : [...out, x]), []).join(', ') : items.join(', ');
			} else if (row.type === 'zset') {
				const items = (v as string[] | null) ?? [];
				preview = items.reduce<string[]>((out, x, j) => (j % 2 ? [...out.slice(0, -1), `${out.at(-1)} (${x})`] : [...out, x]), []).join(', ');
			} else if (row.type === 'list') preview = ((v as string[] | null) ?? []).join(', ');
			else if (row.type === 'stream') {
				const last = (v as [string, string[]][] | null)?.[0];
				preview = last ? `${last[0]}: ${last[1].join(' ')}` : '';
			}
			return { ...row, preview: line(preview), size };
		});
	}

	async function keys(db: number, pattern: string, offset: number, limit: number, withPreview: boolean = false): Promise<RedisKeyList> {
		const c = await on(db);
		const { keys: all, complete } = await scanKeys(c, pattern || '*');
		const page = all.slice(Math.max(0, offset), Math.max(0, offset) + clampLimit(limit));
		const meta = await c
			.pipeline(
				page.flatMap(k => [
					['type', k],
					['ttl', k],
				]),
			)
			.exec();
		const rows: RedisKeyRow[] = page.map((key, i) => {
			const ttl = Number(meta?.[i * 2 + 1]?.[1] ?? -1);
			return { key, type: String(meta?.[i * 2]?.[1] ?? 'none'), ttl: ttl >= 0 ? ttl : null };
		});
		return { keys: withPreview ? await previews(c, rows) : rows, total: all.length, complete };
	}

	async function scanAll(scan: (cursor: string) => Promise<[string, string[]]>, max: number): Promise<string[]> {
		const out: string[] = [];
		let cursor = '0';
		do {
			const [next, batch] = await scan(cursor);
			out.push(...batch);
			cursor = next;
		} while (cursor !== '0' && out.length < max);
		return out;
	}

	async function content(c: Redis, key: string, type: string, offset: number, limit: number): Promise<RedisContent> {
		const n = clampLimit(limit);
		const from = Math.max(0, offset);
		switch (type) {
			case 'string': {
				const bytes = await c.getBuffer(key);
				return { kind: 'string', value: String(deps.stringCell(bytes) ?? ''), bytes: bytes?.length ?? 0 };
			}
			case 'ReJSON-RL': {
				const raw = (await c.call('JSON.GET', key)) as string | null;
				let value = raw ?? '';
				try {
					value = JSON.stringify(JSON.parse(value), null, 2);
				} catch {
					// shown as it came
				}
				return { kind: 'json', value };
			}
			case 'hash': {
				// HSCAN returns field, value, field, value …; a page of `n` pairs.
				const flat = await scanAll(cursor => c.hscan(key, cursor, 'COUNT', 500), n * 2);
				return { kind: 'hash', entries: pairs(flat.slice(0, n * 2)).sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true })) };
			}
			case 'list':
				return { kind: 'list', items: await c.lrange(key, from, from + n - 1), offset: from };
			case 'set': {
				const members = await scanAll(cursor => c.sscan(key, cursor, 'COUNT', 500), n);
				return { kind: 'set', members: [...new Set(members)].slice(0, n).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) };
			}
			case 'zset': {
				const flat = await c.zrange(key, from, from + n - 1, 'WITHSCORES');
				return { kind: 'zset', entries: pairs(flat).map(([m, s]) => [m, Number(s)]), offset: from };
			}
			case 'stream': {
				const entries = (await c.xrevrange(key, '+', '-', 'COUNT', STREAM_ENTRIES)) as [string, string[]][];
				const groups = ((await c.xinfo('GROUPS', key).catch(() => [])) as unknown[][]).map(g => {
					const info = Object.fromEntries(pairs(g.map(String)));
					return { name: info.name ?? '', consumers: Number(info.consumers ?? 0), pending: Number(info.pending ?? 0), lastDelivered: info['last-delivered-id'] ?? '' };
				});
				return { kind: 'stream', entries: entries.map(([id, f]) => ({ id, fields: pairs(f) })), groups };
			}
			default:
				return { kind: 'other', type };
		}
	}

	async function lengthOf(c: Redis, key: string, type: string): Promise<number> {
		const commands: Record<string, () => Promise<number>> = {
			string: () => c.strlen(key),
			hash: () => c.hlen(key),
			list: () => c.llen(key),
			set: () => c.scard(key),
			zset: () => c.zcard(key),
			stream: () => c.xlen(key),
		};
		return (await commands[type]?.().catch(() => 0)) ?? 0;
	}

	async function read(db: number, key: string, offset: number, limit: number): Promise<RedisKeyValue | null> {
		const c = await on(db);
		const type = await c.type(key);
		if (type === 'none') return null;
		const [ttl, length, memory, encoding] = await Promise.all([
			c.ttl(key),
			lengthOf(c, key, type),
			(c.call('MEMORY', 'USAGE', key) as Promise<number | null>).catch(() => null),
			(c.call('OBJECT', 'ENCODING', key) as Promise<string | null>).catch(() => null),
		]);
		return { key, type, ttl: ttl >= 0 ? ttl : null, length, memory: memory ?? null, encoding: encoding ?? null, content: await content(c, key, type, offset, limit) };
	}

	/** Runs the commands of one change together (MULTI/EXEC); the first error aborts it. */
	async function exec(c: Redis, commands: (string | Buffer)[][]): Promise<void> {
		const results = await c.multi(commands.map(([name, ...args]) => ['call', name, ...args])).exec();
		const failed = results?.find(([err]) => err);
		if (failed?.[0]) throw failed[0];
	}

	async function expectType(c: Redis, key: string, type: string): Promise<void> {
		const actual = await c.type(key);
		if (actual === 'none') throw new Error(`Key ${key} no longer exists`);
		if (actual !== type) throw new Error(`Key ${key} is a ${actual} now, not a ${type}`);
	}

	async function edit(db: number, key: string, change: RedisEdit): Promise<RedisKeyValue | null> {
		if (readOnly) throw new Error('This connection is read-only');
		const c = await on(db);
		const s = deps.stringArg;
		switch (change.op) {
			case 'setString':
				await expectType(c, key, 'string');
				await exec(c, [['SET', key, s(change.value), 'KEEPTTL']]);
				break;
			case 'setJson':
				await expectType(c, key, 'ReJSON-RL');
				JSON.parse(change.value);
				await exec(c, [['JSON.SET', key, '$', change.value]]);
				break;
			case 'hset':
				await expectType(c, key, 'hash');
				if (change.previous !== undefined && change.previous !== change.field) {
					if (await c.hexists(key, change.field)) throw new Error(`Field ${change.field} exists already`);
					await exec(c, [
						['HDEL', key, change.previous],
						['HSET', key, change.field, change.value],
					]);
				} else await exec(c, [['HSET', key, change.field, change.value]]);
				break;
			case 'hdel':
				await expectType(c, key, 'hash');
				await exec(c, [['HDEL', key, change.field]]);
				break;
			case 'lset':
				await expectType(c, key, 'list');
				await exec(c, [['LSET', key, String(change.index), change.value]]);
				break;
			case 'push':
				await expectType(c, key, 'list');
				await exec(c, [[change.end === 'head' ? 'LPUSH' : 'RPUSH', key, change.value]]);
				break;
			case 'lremAt': {
				// Lists have no "remove at": mark the element, then remove the mark.
				await expectType(c, key, 'list');
				const mark = `__tystie_removed_${randomUUID()}__`;
				await exec(c, [
					['LSET', key, String(change.index), mark],
					['LREM', key, '1', mark],
				]);
				break;
			}
			case 'sadd':
				await expectType(c, key, 'set');
				await exec(c, [...(change.previous !== undefined && change.previous !== change.member ? [['SREM', key, change.previous]] : []), ['SADD', key, change.member]]);
				break;
			case 'srem':
				await expectType(c, key, 'set');
				await exec(c, [['SREM', key, change.member]]);
				break;
			case 'zadd':
				await expectType(c, key, 'zset');
				if (!Number.isFinite(change.score)) throw new Error('A score must be a number');
				await exec(c, [...(change.previous !== undefined && change.previous !== change.member ? [['ZREM', key, change.previous]] : []), ['ZADD', key, String(change.score), change.member]]);
				break;
			case 'zrem':
				await expectType(c, key, 'zset');
				await exec(c, [['ZREM', key, change.member]]);
				break;
			case 'xadd':
				await expectType(c, key, 'stream');
				if (!change.fields.length) throw new Error('A stream entry needs at least one field');
				await exec(c, [['XADD', key, '*', ...change.fields.flat()]]);
				break;
			case 'xdel':
				await expectType(c, key, 'stream');
				await exec(c, [['XDEL', key, change.id]]);
				break;
			case 'ttl': {
				if (!(await c.exists(key))) throw new Error(`Key ${key} no longer exists`);
				const seconds = change.text.trim() === '' ? null : deps.parseDuration(change.text);
				if (change.text.trim() !== '' && seconds === null) throw new Error(`${change.text} is not a duration (e.g. 3600, 1h 30m, 2d)`);
				await exec(c, [seconds === null ? ['PERSIST', key] : ['EXPIRE', key, String(seconds)]]);
				break;
			}
			case 'rename': {
				const to = change.to.trim();
				if (!to) throw new Error('A key needs a name');
				if (to === key) break;
				const renamed = await c.renamenx(key, to);
				if (!renamed) throw new Error(`Key ${to} exists already`);
				return read(db, to, 0, MAX_PAGE);
			}
			case 'delete':
				await exec(c, [['DEL', key]]);
				return null;
			case 'create': {
				if (!key.trim()) throw new Error('A key needs a name');
				if (!(REDIS_TYPES as readonly string[]).includes(change.type)) throw new Error(`Unknown type ${change.type}`);
				if (await c.exists(key)) throw new Error(`Key ${key} exists already`);
				const first: Record<string, (string | Buffer)[]> = {
					string: ['SET', key, s(change.value)],
					'ReJSON-RL': ['JSON.SET', key, '$', change.value || '{}'],
					hash: ['HSET', key, change.field ?? '', change.value],
					list: ['RPUSH', key, change.value],
					set: ['SADD', key, change.value],
					zset: ['ZADD', key, String(change.score ?? 0), change.value],
					stream: ['XADD', key, '*', change.field ?? 'value', change.value],
				};
				if (change.type === 'hash' && !change.field) throw new Error('A hash needs a first field');
				if (change.type === 'ReJSON-RL') JSON.parse(change.value || '{}');
				const seconds = change.ttl?.trim() ? deps.parseDuration(change.ttl) : null;
				if (change.ttl?.trim() && seconds === null) throw new Error(`${change.ttl} is not a duration (e.g. 3600, 1h 30m, 2d)`);
				await exec(c, [first[change.type], ...(seconds !== null ? [['EXPIRE', key, String(seconds)]] : [])]);
				break;
			}
		}
		return read(db, key, 0, MAX_PAGE);
	}

	return (request: RedisRequest): Promise<RedisResponse> => {
		switch (request.op) {
			case 'keys':
				return keys(request.db, request.pattern, request.offset, request.limit, request.preview === true);
			case 'read':
				return read(request.db, request.key, request.offset, request.limit);
			case 'edit':
				return edit(request.db, request.key, request.edit);
		}
	};
}
