import type { Connection, SchemaInfo } from '../../shared/ipc';
import { KV_HISTORY_MAX, KV_SCAN_MAX, KV_VALUE_MAX, type KvAttention, type KvMetric, type KvOverview, type KvRequest, type KvResponse, type KvRevision, type KvStats, type KvTable, type KvValue } from '../../shared/kvStore';
import { HttpApi, type HttpReply } from './httpApi';
import { folderGroups, kvSchemas, kvSessionBase, searchKeys, treeLevel, valueBytes, valueText, wholeSeconds } from './kvCommon';
import type { Driver, DriverSession, Endpoint } from './types';

/**
 * etcd v3 through its JSON gateway (grpc-gateway on the client port), no client library: keys and
 * values are base64 in JSON, ranges end where the prefix's last byte is one higher. Paths: /v3 (3.4 and
 * later), /v3beta (3.3), /v3alpha (3.2). Login: a token from /v3/auth/authenticate, asked again when it
 * expires; client certificates through the SSL/TLS settings. Values are shown, never logged.
 */

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};
const b64 = (text: string | Buffer): string => (Buffer.isBuffer(text) ? text : Buffer.from(text, 'utf8')).toString('base64');
const unb64 = (text: unknown): Buffer => Buffer.from(str(text), 'base64');
/** Member and lease ids are uint64: kept as text, shown in hex like etcdctl does. */
const hexId = (id: unknown): string => {
	try {
		return BigInt(str(id) || '0').toString(16);
	} catch {
		return str(id);
	}
};

/** The end of a prefix range: its last byte plus one (`a/` → `a0`); the whole keyspace for ''. */
export function prefixEnd(prefix: string): Buffer {
	const bytes = Buffer.from(prefix, 'utf8');
	for (let i = bytes.length - 1; i >= 0; i--) {
		if (bytes[i] < 0xff) {
			const end = Buffer.from(bytes.subarray(0, i + 1));
			end[i]++;
			return end;
		}
	}
	return Buffer.from([0]);
}
/** `key` and `range_end` of every key below `prefix`. */
const rangeOf = (prefix: string): { key: string; range_end: string } => ({ key: b64(prefix === '' ? Buffer.from([0]) : prefix), range_end: b64(prefixEnd(prefix)) });

class EtcdApi {
	readonly http: HttpApi;
	private token: string | null = null;
	private path: string = 'v3';

	constructor(
		private readonly connection: Connection,
		private readonly endpoint: Endpoint,
	) {
		this.http = new HttpApi(connection, endpoint, { defaultPort: 2379, clouds: /$^/, headers: (): Record<string, string> => (this.token ? { authorization: this.token } : {}) });
	}

	private async login(): Promise<void> {
		if (this.connection.auth !== 'password') return;
		this.token = null;
		const reply = await this.http.request(`${this.path}/auth/authenticate`, { body: JSON.stringify({ name: this.endpoint.user ?? this.connection.user ?? '', password: this.endpoint.password ?? '' }) });
		const json = obj(reply.json);
		if (reply.status !== 200 || !json.token)
			throw new Error(/authentication failed|invalid/i.test(str(json.message ?? json.error)) ? 'etcd refused the login. Check user and password.' : `etcd: ${str(json.message ?? json.error) || `HTTP ${reply.status}`}`);
		this.token = str(json.token);
	}

	/** Finds the API path the server answers on, then logs in. */
	async start(): Promise<Record<string, unknown>> {
		for (const path of ['v3', 'v3beta', 'v3alpha']) {
			this.path = path;
			const reply = await this.http.request(`${path}/maintenance/status`, { body: '{}' });
			if (reply.status === 404) continue;
			await this.login();
			return this.call('maintenance/status', {});
		}
		throw new Error('This server does not answer like etcd v3 (no /v3/maintenance/status). Check host and port, the client port is usually 2379.');
	}

	/** POSTs `body` to the API; the server's message as the error. An expired token is renewed once. */
	async call(endpoint: string, body: unknown, retried: boolean = false): Promise<Record<string, unknown>> {
		const reply: HttpReply = await this.http.request(`${this.path}/${endpoint}`, { body: JSON.stringify(body) });
		const json = obj(reply.json);
		if (reply.status === 200) return json;
		const message = str(json.message ?? json.error) || reply.text.slice(0, 200) || `HTTP ${reply.status}`;
		if (!retried && this.connection.auth === 'password' && /invalid auth token|token.*expired|user name is empty/i.test(message)) {
			await this.login();
			return this.call(endpoint, body, true);
		}
		if (/user name is empty|permission denied/i.test(message) && this.connection.auth !== 'password') throw new Error('etcd asks for a login (auth is on). Choose user and password.');
		throw new Error(`etcd: ${message.replace(/^etcdserver: /, '')}`);
	}

	range(body: Record<string, unknown>): Promise<Record<string, unknown>> {
		return this.call('kv/range', body);
	}
}

class EtcdSession {
	constructor(readonly api: EtcdApi) {}

	/** Keys (no values) below `prefix`, up to KV_SCAN_MAX. */
	async keys(prefix: string, limit: number = KV_SCAN_MAX): Promise<{ keys: string[]; more: boolean; count: number }> {
		const r = await this.api.range({ ...rangeOf(prefix), keys_only: true, limit, sort_order: 'ASCEND', sort_target: 'KEY' });
		return { keys: arr(r.kvs).map(kv => unb64(obj(kv).key).toString('utf8')), more: !!r.more, count: num(r.count) };
	}

	async list(prefix: string, search: string, tree: boolean): Promise<KvResponse> {
		const { keys, more } = await this.keys(prefix);
		return { op: 'list', list: tree && !search ? treeLevel(keys, prefix, more) : searchKeys(keys, prefix, search, more) };
	}

	async get(key: string): Promise<KvValue | null> {
		const r = await this.api.range({ key: b64(key) });
		const kv = obj(arr(r.kvs)[0]);
		if (!kv.key) return null;
		const data = unb64(kv.value);
		const shown = data.length > KV_VALUE_MAX ? data.subarray(0, KV_VALUE_MAX) : data;
		const leaseId = str(kv.lease);
		let lease: KvValue['lease'] = null;
		if (leaseId && leaseId !== '0') {
			const l = await this.api.call('lease/timetolive', { ID: leaseId }).catch(() => ({}) as Record<string, unknown>);
			lease = { id: hexId(leaseId), ttl: num(l.TTL), granted: num(l.grantedTTL) };
		}
		return {
			key,
			value: valueText(shown),
			bytes: data.length,
			truncated: shown.length < data.length,
			ttl: lease ? Math.max(0, lease.ttl) : null,
			createRevision: str(kv.create_revision),
			modRevision: str(kv.mod_revision),
			version: str(kv.version),
			lease,
		};
	}

	/** Earlier values, newest first: the key as of the revision before each change, until its first version or the compaction. */
	async history(key: string): Promise<{ revisions: KvRevision[]; compacted: boolean }> {
		const now = obj(arr((await this.api.range({ key: b64(key) })).kvs)[0]);
		const revisions: KvRevision[] = [];
		let before = BigInt(str(now.mod_revision) || '0') - 1n;
		let version = num(now.version);
		while (before > 0n && version > 1 && revisions.length < KV_HISTORY_MAX) {
			let r: Record<string, unknown>;
			try {
				r = await this.api.range({ key: b64(key), revision: before.toString() });
			} catch (err) {
				if (/compacted/i.test((err as Error).message)) return { revisions, compacted: true };
				throw err;
			}
			const kv = obj(arr(r.kvs)[0]);
			if (!kv.key) break;
			const data = unb64(kv.value);
			revisions.push({ modRevision: str(kv.mod_revision), version: str(kv.version), value: valueText(data.length > KV_VALUE_MAX ? data.subarray(0, KV_VALUE_MAX) : data), bytes: data.length });
			version = num(kv.version);
			before = BigInt(str(kv.mod_revision) || '0') - 1n;
		}
		return { revisions, compacted: false };
	}

	/** `ttl`: a new lease of that many seconds; null: no lease; undefined: the key keeps the lease it has. */
	async put(key: string, value: string, ttl: number | null | undefined, onlyNew: boolean): Promise<void> {
		if (!key) throw new Error('Enter a key');
		const exists = !!obj(arr((await this.api.range({ key: b64(key), keys_only: true })).kvs)[0]).key;
		if (onlyNew && exists) throw new Error(`The key ${key} exists already`);
		let lease: string | undefined;
		if (ttl) lease = str((await this.api.call('lease/grant', { TTL: wholeSeconds(ttl) })).ID);
		const put: Record<string, unknown> = { key: b64(key), value: b64(valueBytes(value)), ...(lease ? { lease } : {}), ...(ttl === undefined && exists ? { ignore_lease: true } : {}) };
		if (onlyNew) {
			// Only when nobody created it meanwhile.
			const r = await this.api.call('kv/txn', { compare: [{ key: b64(key), target: 'CREATE', result: 'EQUAL', create_revision: '0' }], success: [{ request_put: put }] });
			if (!r.succeeded) throw new Error(`The key ${key} exists already`);
			return;
		}
		await this.api.call('kv/put', put);
	}

	async remove(key: string): Promise<void> {
		await this.api.call('kv/deleterange', { key: b64(key) });
	}

	async count(prefix: string): Promise<number> {
		return num((await this.api.range({ ...rangeOf(prefix), count_only: true })).count);
	}

	async deletePrefix(prefix: string, expected: number): Promise<number> {
		if (!prefix) throw new Error('Deleting needs a prefix');
		const count = await this.count(prefix);
		if (count > expected) throw new Error(`${count} keys start with ${prefix} now, more than the ${expected} counted. Count again before deleting.`);
		return num((await this.api.call('kv/deleterange', rangeOf(prefix))).deleted);
	}

	private async parts(): Promise<{ status: Record<string, unknown>; members: Record<string, unknown>[]; alarms: Record<string, unknown>[]; keys: number }> {
		const [status, members, alarms, keys] = await Promise.all([
			this.api.call('maintenance/status', {}),
			this.api.call('cluster/member/list', {}).then(r => arr(r.members).map(obj)),
			this.api
				.call('maintenance/alarm', { action: 'GET' })
				.then(r => arr(r.alarms).map(obj))
				.catch(() => [] as Record<string, unknown>[]),
			this.count('').catch(() => 0),
		]);
		return { status, members, alarms, keys };
	}

	private membersTable(members: Record<string, unknown>[], leader: string): KvTable {
		return {
			id: 'members',
			columns: ['name', 'id', 'role', 'peerUrls', 'clientUrls'],
			numeric: [],
			rows: members.map(m => [str(m.name) || '(unstarted)', hexId(m.ID), str(m.ID) === leader ? 'leader' : m.isLearner ? 'learner' : 'follower', arr(m.peerURLs).map(str).join(', '), arr(m.clientURLs).map(str).join(', ')]),
		};
	}

	async overview(): Promise<KvOverview> {
		const { status, members, alarms, keys } = await this.parts();
		const header = obj(status.header);
		const leader = str(status.leader);
		const leaderName = str(members.find(m => str(m.ID) === leader)?.name);
		const metrics: KvMetric[] = [
			{ id: 'version', value: str(status.version), unit: 'text' },
			{ id: 'keys', value: keys, unit: 'count' },
			{ id: 'dbSize', value: num(status.dbSize), unit: 'bytes' },
			...(status.dbSizeInUse !== undefined ? [{ id: 'dbInUse', value: num(status.dbSizeInUse), unit: 'bytes' as const }] : []),
			{ id: 'members', value: members.length, unit: 'count' },
			{ id: 'leader', value: leaderName || (leader && leader !== '0' ? hexId(leader) : '–'), unit: 'text' },
			{ id: 'raftIndex', value: num(status.raftIndex), unit: 'count' },
			{ id: 'raftTerm', value: num(status.raftTerm), unit: 'count' },
			{ id: 'revision', value: num(header.revision), unit: 'count' },
		];
		const attention: KvAttention[] = [];
		for (const a of alarms) attention.push({ kind: 'alarm', tone: 'danger', n: 1, detail: `${str(a.alarm) || 'NONE'} (${str(members.find(m => str(m.ID) === str(a.memberID))?.name) || hexId(a.memberID)})` });
		if (!leader || leader === '0') attention.push({ kind: 'noLeader', tone: 'danger', n: 1 });
		for (const e of arr(status.errors)) attention.push({ kind: 'alarm', tone: 'warn', n: 1, detail: str(e) });
		return { metrics, attention, tables: [this.membersTable(members, leader)] };
	}

	async statistics(): Promise<KvStats> {
		const { status, members, alarms } = await this.parts();
		const header = obj(status.header);
		const raw: [string, string][] = [
			['version', str(status.version)],
			['storageVersion', str(status.storageVersion)],
			['dbSize', str(status.dbSize)],
			['dbSizeInUse', str(status.dbSizeInUse)],
			['dbSizeQuota', str(status.dbSizeQuota)],
			['leader', hexId(status.leader)],
			['member', hexId(header.member_id)],
			['clusterId', hexId(header.cluster_id)],
			['raftIndex', str(status.raftIndex)],
			['raftAppliedIndex', str(status.raftAppliedIndex)],
			['raftTerm', str(status.raftTerm)],
			['revision', str(header.revision)],
			['isLearner', str(status.isLearner ?? false)],
		].filter((r): r is [string, string] => r[1] !== '');
		const alarmTable: KvTable = { id: 'alarms', columns: ['member', 'alarm'], numeric: [], rows: alarms.map(a => [str(members.find(m => str(m.ID) === str(a.memberID))?.name) || hexId(a.memberID), str(a.alarm)]) };
		return { tables: [this.membersTable(members, str(status.leader)), alarmTable], raw };
	}
}

export const etcdDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const api = new EtcdApi(connection, endpoint);
		let status: Record<string, unknown>;
		try {
			status = await api.start();
		} catch (err) {
			api.http.close();
			throw err;
		}
		const etcd = new EtcdSession(api);
		const kv = async (request: KvRequest): Promise<KvResponse> => {
			switch (request.op) {
				case 'list':
					return etcd.list(request.prefix, request.search, request.tree);
				case 'get':
					return { op: 'get', value: await etcd.get(request.key) };
				case 'history':
					return { op: 'history', ...(await etcd.history(request.key)) };
				case 'put':
					await etcd.put(request.key, request.value, request.ttl, !!request.onlyNew);
					return { op: 'done' };
				case 'delete':
					await etcd.remove(request.key);
					return { op: 'done' };
				case 'count':
					return { op: 'count', count: await etcd.count(request.prefix) };
				case 'deletePrefix':
					return { op: 'deletePrefix', deleted: await etcd.deletePrefix(request.prefix, request.expected) };
				case 'overview':
					return { op: 'overview', overview: await etcd.overview() };
				case 'stats':
					return { op: 'stats', stats: await etcd.statistics() };
				default:
					throw new Error('etcd keys have no touch. Put the key again with a lease');
			}
		};
		return {
			...kvSessionBase('etcd'),
			serverVersion: `etcd ${str(status.version)}`,
			ping: async () => void (await api.call('maintenance/status', {})),
			async listSchemas(): Promise<SchemaInfo[]> {
				const { keys, more, count } = await etcd.keys('', 20_000);
				return kvSchemas({ rows: count, bytes: 0 }, folderGroups(keys, more ? count : keys.length));
			},
			kv,
			close: async () => api.http.close(),
		};
	},
};
