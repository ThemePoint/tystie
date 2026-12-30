import type { Connection, SchemaInfo } from '../../shared/ipc';
import { KV_LIST_MAX, KV_VALUE_MAX, kvScopeName, type KvScope, type KvAttention, type KvFolder, type KvKeyRow, type KvMetric, type KvOverview, type KvRequest, type KvResponse, type KvStats, type KvTable, type KvValue } from '../../shared/kvStore';
import { HttpApi, type HttpOptions, type HttpReply } from './httpApi';
import { folderGroups, kvSchemas, kvSessionBase, searchKeys, valueBytes, valueText } from './kvCommon';
import { param, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Consul's key/value store through its HTTP API (/v1/kv), Consul 1.x, no client library. One tree
 * level is one request (`?keys&separator=/`). The ACL token goes as X-Consul-Token, `datacenter` as
 * `dc` on every request. Nodes, services, health checks and sessions are read for the overview and the
 * statistics tab, never changed. Values are shown, never logged.
 */

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};

/** Serf member states of /v1/agent/members. */
const MEMBER_STATUS: Record<number, string> = { 0: 'none', 1: 'alive', 2: 'leaving', 3: 'left', 4: 'failed' };
/** Services whose instances are read one by one at most (one request each). */
const SERVICES_MAX = 50;

/** `/v1/kv/a/b%20c`: every segment encoded. `.` and `..` would move the path, so they are refused. */
export function kvPath(key: string): string {
	const parts = key.split('/');
	if (parts.some(p => p === '.' || p === '..')) throw new Error('Consul keys with . or .. as a part can not be used here');
	return `v1/kv/${parts.map(encodeURIComponent).join('/')}`;
}

class ConsulApi {
	readonly http: HttpApi;
	readonly dc: string | undefined;
	/** Enterprise: the admin partition and namespace of every request (none: the token's defaults). */
	readonly partition: string | undefined;
	readonly ns: string | undefined;

	constructor(connection: Connection, endpoint: Endpoint, from?: { http: HttpApi; scope: KvScope; dc: string | undefined }) {
		if (from) {
			this.http = from.http;
			this.dc = from.scope.dc ?? from.dc;
			this.partition = from.scope.partition;
			this.ns = from.scope.ns;
			return;
		}
		const token = connection.auth === 'password' ? (endpoint.password ?? '').trim() : '';
		this.http = new HttpApi(connection, endpoint, { defaultPort: 8500, clouds: /\.hashicorp\.cloud$/i, headers: (): Record<string, string> => (token ? { 'x-consul-token': token } : {}) });
		this.dc = param(connection, 'datacenter')?.trim() || param(connection, 'dc')?.trim() || undefined;
	}

	/** The same connection, its requests in another datacenter, partition or namespace. */
	scoped(connection: Connection, endpoint: Endpoint, scope: KvScope): ConsulApi {
		return new ConsulApi(connection, endpoint, { http: this.http, scope, dc: this.dc });
	}

	/** Enterprise lists (`v1/partitions`, `v1/namespaces`): the names, or [] where the server has none (Community answers 404, a token without rights 403). */
	async names(path: string, query?: HttpOptions['query']): Promise<string[]> {
		const reply = await this.http.request(path, { query: { ...(this.dc ? { dc: this.dc } : {}), ...(query ?? {}) } }).catch(() => null);
		if (!reply || reply.status < 200 || reply.status >= 300) return [];
		try {
			return arr(reply.json ?? JSON.parse(reply.text))
				.map(x => str(obj(x).Name))
				.filter(Boolean);
		} catch {
			return [];
		}
	}

	/** A request; 404 is `null` (no such key), other errors carry Consul's message. */
	async request(path: string, options: HttpOptions = {}): Promise<HttpReply | null> {
		const scope = { ...(this.dc ? { dc: this.dc } : {}), ...(this.partition ? { partition: this.partition } : {}), ...(this.ns ? { ns: this.ns } : {}) };
		const reply = await this.http.request(path, { ...options, query: { ...scope, ...(options.query ?? {}) } });
		if (reply.status === 404 && /^v1\/kv\//.test(path)) return null;
		if (reply.status >= 200 && reply.status < 300) return reply;
		const message = reply.text.trim().slice(0, 300) || `HTTP ${reply.status}`;
		if (reply.status === 403 || /ACL not found|Permission denied/i.test(message)) throw new Error(`Consul refused this (${message}). Check the ACL token and its policy.`);
		if (/No path to datacenter/i.test(message)) throw new Error(`Consul knows no datacenter ${this.dc ?? ''}`);
		throw new Error(`Consul: ${message}`);
	}

	async json(path: string, query?: HttpOptions['query']): Promise<unknown> {
		const reply = await this.request(path, { query });
		return reply ? (reply.json ?? (reply.text ? JSON.parse(reply.text) : null)) : null;
	}

	/** Key names below `prefix`; with `separator` one level (folders end with `/`). */
	async keys(prefix: string, separator: boolean): Promise<string[]> {
		return arr(await this.json(kvPath(prefix), { keys: '', ...(separator ? { separator: '/' } : {}) })).map(str);
	}
}

class ConsulSession {
	constructor(readonly api: ConsulApi) {}

	async list(prefix: string, search: string, tree: boolean): Promise<KvResponse> {
		if (search || !tree) {
			const keys = await this.api.keys(prefix, false);
			return { op: 'list', list: searchKeys(keys, prefix, search, false) };
		}
		const names = await this.api.keys(prefix, true);
		const folders: KvFolder[] = [];
		const keys: KvKeyRow[] = [];
		// The folder's own key (`config/`, as the Consul UI makes them) is the folder itself.
		for (const name of names) {
			if (name === prefix) continue;
			if (name.endsWith('/')) folders.push({ prefix: name, count: null });
			else keys.push({ key: name });
		}
		const order = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true });
		folders.sort((a, b) => order(a.prefix, b.prefix));
		keys.sort((a, b) => order(a.key, b.key));
		return { op: 'list', list: { keys: keys.slice(0, KV_LIST_MAX), folders, capped: keys.length > KV_LIST_MAX, total: null } };
	}

	async get(key: string): Promise<KvValue | null> {
		const entry = obj(arr(await this.api.json(kvPath(key)))[0]);
		if (!entry.Key) return null;
		const data = Buffer.from(str(entry.Value), 'base64');
		const shown = data.length > KV_VALUE_MAX ? data.subarray(0, KV_VALUE_MAX) : data;
		return {
			key,
			value: valueText(shown),
			bytes: data.length,
			truncated: shown.length < data.length,
			flags: num(entry.Flags),
			createIndex: num(entry.CreateIndex),
			modifyIndex: num(entry.ModifyIndex),
			lockIndex: num(entry.LockIndex),
			session: str(entry.Session) || null,
		};
	}

	async put(key: string, value: string, flags: number | undefined, onlyNew: boolean): Promise<void> {
		if (!key || key.startsWith('/')) throw new Error('Enter a key (Consul keys do not start with /)');
		let keep = flags;
		if (keep === undefined && !onlyNew) keep = num(obj(arr(await this.api.json(kvPath(key)))[0]).Flags);
		const reply = await this.api.request(kvPath(key), { method: 'PUT', body: valueBytes(value), contentType: 'application/octet-stream', query: { ...(keep ? { flags: String(keep) } : {}), ...(onlyNew ? { cas: '0' } : {}) } });
		if (reply?.text.trim() !== 'true') throw new Error(onlyNew ? `The key ${key} exists already` : `Consul did not store ${key}`);
	}

	async remove(key: string): Promise<void> {
		await this.api.request(kvPath(key), { method: 'DELETE' });
	}

	async count(prefix: string): Promise<number> {
		return (await this.api.keys(prefix, false)).length;
	}

	async deletePrefix(prefix: string, expected: number): Promise<number> {
		if (!prefix) throw new Error('Deleting needs a prefix');
		const count = await this.count(prefix);
		if (count > expected) throw new Error(`${count} keys start with ${prefix} now, more than the ${expected} counted. Count again before deleting.`);
		await this.api.request(kvPath(prefix), { method: 'DELETE', query: { recurse: '' } });
		return count;
	}

	/** Each service with its instances and their worst check (node checks count too). */
	private async services(): Promise<{ table: KvTable; checks: Record<string, unknown>[] }> {
		const [catalog, checks] = await Promise.all([this.api.json('v1/catalog/services'), this.api.json('v1/health/state/any').then(r => arr(r).map(obj))]);
		const names = Object.keys(obj(catalog)).sort((a, b) => a.localeCompare(b));
		const detail = await Promise.all(
			names.slice(0, SERVICES_MAX).map(name =>
				this.api
					.json(`v1/health/service/${encodeURIComponent(name)}`)
					.then(r => arr(r).map(obj))
					.catch(() => null),
			),
		);
		const rows = names.map((name, i) => {
			const tags = arr(obj(catalog)[name]).map(str).join(', ');
			const instances = detail[i];
			if (!instances) {
				const own = checks.filter(c => str(c.ServiceName) === name);
				const ids = new Set(own.map(c => `${str(c.Node)}/${str(c.ServiceID)}`));
				const worst = (status: string): number => [...ids].filter(id => own.some(c => `${str(c.Node)}/${str(c.ServiceID)}` === id && str(c.Status) === status)).length;
				return [name, ids.size || null, null, worst('warning'), worst('critical'), tags];
			}
			let passing = 0;
			let warning = 0;
			let critical = 0;
			for (const inst of instances) {
				const statuses = arr(inst.Checks).map(c => str(obj(c).Status));
				if (statuses.includes('critical')) critical++;
				else if (statuses.includes('warning')) warning++;
				else passing++;
			}
			return [name, instances.length, passing, warning, critical, tags];
		});
		return { table: { id: 'services', columns: ['service', 'instances', 'passing', 'warning', 'critical', 'tags'], numeric: ['instances', 'passing', 'warning', 'critical'], rows }, checks };
	}

	async overview(): Promise<KvOverview> {
		const [leader, peers, nodes, members, self, services, keys] = await Promise.all([
			this.api.json('v1/status/leader').catch(() => ''),
			this.api.json('v1/status/peers').catch(() => []),
			this.api.json('v1/catalog/nodes').catch(() => []),
			this.api
				.json('v1/agent/members')
				.then(r => arr(r).map(obj))
				.catch(() => null),
			this.api.json('v1/agent/self').catch(() => null),
			this.services(),
			this.count('').catch(() => null),
		]);
		const config = obj(obj(self).Config);
		const metrics: KvMetric[] = [
			...(config.Version ? [{ id: 'version', value: str(config.Version), unit: 'text' as const }] : []),
			{ id: 'datacenter', value: this.api.dc ?? (str(config.Datacenter) || '–'), unit: 'text' },
			{ id: 'leader', value: str(leader) || '–', unit: 'text' },
			{ id: 'servers', value: arr(peers).length, unit: 'count' },
			{ id: 'nodes', value: arr(nodes).length, unit: 'count' },
			{ id: 'services', value: services.table.rows.length, unit: 'count' },
			...(keys !== null ? [{ id: 'keys', value: keys, unit: 'count' as const }] : []),
		];
		const attention: KvAttention[] = [];
		const of = (status: string): Record<string, unknown>[] => services.checks.filter(c => str(c.Status) === status);
		const names = (list: Record<string, unknown>[]): string => [...new Set(list.map(c => str(c.ServiceName) || str(c.Node)))].join(', ');
		if (of('critical').length) attention.push({ kind: 'failingChecks', tone: 'danger', n: of('critical').length, detail: names(of('critical')) });
		if (of('warning').length) attention.push({ kind: 'warningChecks', tone: 'warn', n: of('warning').length, detail: names(of('warning')) });
		if (!str(leader)) attention.push({ kind: 'noLeader', tone: 'danger', n: 1 });
		const failed = (members ?? []).filter(m => num(m.Status) === 4);
		if (failed.length) attention.push({ kind: 'memberDown', tone: 'warn', n: failed.length, detail: failed.map(m => str(m.Name)).join(', ') });
		return { metrics, attention, tables: [services.table] };
	}

	async statistics(): Promise<KvStats> {
		const [nodes, members, services, sessions, self] = await Promise.all([
			this.api.json('v1/catalog/nodes').then(r => arr(r).map(obj)),
			this.api
				.json('v1/agent/members')
				.then(r => arr(r).map(obj))
				.catch(() => [] as Record<string, unknown>[]),
			this.services(),
			this.api
				.json('v1/session/list')
				.then(r => arr(r).map(obj))
				.catch((err: Error) => err),
			this.api.json('v1/agent/self').catch(() => null),
		]);
		const status = (node: string): string => {
			const m = members.find(x => str(x.Name) === node);
			return m ? (MEMBER_STATUS[num(m.Status)] ?? str(m.Status)) : '';
		};
		const tables: KvTable[] = [
			{ id: 'nodes', columns: ['node', 'address', 'datacenter', 'status'], numeric: [], rows: nodes.map(n => [str(n.Node), str(n.Address), str(n.Datacenter), status(str(n.Node))]) },
			services.table,
			{
				id: 'checks',
				columns: ['node', 'service', 'check', 'status', 'output'],
				numeric: [],
				rows: services.checks
					.sort((a, b) => ['critical', 'warning', 'passing'].indexOf(str(a.Status)) - ['critical', 'warning', 'passing'].indexOf(str(b.Status)))
					.map(c => [str(c.Node), str(c.ServiceName), str(c.Name) || str(c.CheckID), str(c.Status), str(c.Output).trim().slice(0, 300)]),
			},
			sessions instanceof Error
				? { id: 'sessions', columns: [], numeric: [], rows: [], error: sessions.message }
				: {
						id: 'sessions',
						columns: ['id', 'name', 'node', 'behavior', 'ttl', 'lockDelay'],
						numeric: [],
						rows: sessions.map(s => [str(s.ID), str(s.Name), str(s.Node), str(s.Behavior), str(s.TTL), typeof s.LockDelay === 'number' ? `${s.LockDelay / 1e9}s` : str(s.LockDelay)]),
					},
		];
		const raw: [string, string][] = [];
		const config = obj(obj(self).Config);
		for (const k of ['Version', 'Datacenter', 'NodeName', 'Server', 'Revision']) if (config[k] !== undefined) raw.push([k, str(config[k])]);
		for (const [group, values] of Object.entries(obj(obj(self).Stats))) for (const [k, v] of Object.entries(obj(values))) raw.push([`${group}.${k}`, str(v)]);
		return { tables, raw };
	}
}

/** Scopes of the explorer: the levels the server has more than one of (datacenters; Enterprise partitions and namespaces), at most SCOPES_MAX. */
const SCOPES_MAX = 50;
async function consulScopes(api: ConsulApi): Promise<KvScope[]> {
	const dcs = arr(await api.json('v1/catalog/datacenters').catch(() => []))
		.map(str)
		.filter(Boolean);
	const partitions = await api.names('v1/partitions');
	const parts: (string | undefined)[] = partitions.length > 1 ? partitions : [undefined];
	const out: KvScope[] = [];
	for (const partition of parts) {
		const namespaces = await api.names('v1/namespaces', partition ? { partition } : undefined);
		for (const dc of dcs.length > 1 ? dcs : [undefined]) for (const ns of namespaces.length > 1 ? namespaces : [undefined]) out.push({ ...(dc ? { dc } : {}), ...(partition ? { partition } : {}), ...(ns ? { ns } : {}) });
	}
	return out.slice(0, SCOPES_MAX);
}

export const consulDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const api = new ConsulApi(connection, endpoint);
		let version = '';
		try {
			const leader = await api.json('v1/status/leader');
			if (typeof leader !== 'string') throw new Error('This server does not answer like Consul (no /v1/status/leader). Check host and port, the HTTP port is usually 8500.');
			// The agent's own version needs agent:read; without it the version stays unknown.
			version = str(obj(obj(await api.json('v1/agent/self').catch(() => null)).Config).Version);
			// A token or datacenter that does not work shows up now, not on the first click.
			await api.keys('', true);
		} catch (err) {
			api.http.close();
			throw err;
		}
		const base = new ConsulSession(api);
		const kv = async (request: KvRequest): Promise<KvResponse> => {
			// A datacenter, partition or namespace of the tree: the same connection, other query parameters.
			const consul = request.scope && Object.keys(request.scope).length ? new ConsulSession(api.scoped(connection, endpoint, request.scope)) : base;
			switch (request.op) {
				case 'list':
					return consul.list(request.prefix, request.search, request.tree);
				case 'get':
					return { op: 'get', value: await consul.get(request.key) };
				case 'put':
					await consul.put(request.key, request.value, request.flags, !!request.onlyNew);
					return { op: 'done' };
				case 'delete':
					await consul.remove(request.key);
					return { op: 'done' };
				case 'count':
					return { op: 'count', count: await consul.count(request.prefix) };
				case 'deletePrefix':
					return { op: 'deletePrefix', deleted: await consul.deletePrefix(request.prefix, request.expected) };
				case 'overview':
					return { op: 'overview', overview: await consul.overview() };
				case 'stats':
					return { op: 'stats', stats: await consul.statistics() };
				default:
					throw new Error('Consul keys have no history or expiry here');
			}
		};
		return {
			...kvSessionBase('Consul'),
			serverVersion: version ? `Consul ${version}` : 'Consul',
			ping: async () => void (await api.json('v1/status/leader')),
			async listSchemas(): Promise<SchemaInfo[]> {
				// Folder entries (`config/`) are keys of their own in Consul, counted like the browser counts them.
				const tree = async (scope: KvScope): Promise<SchemaInfo> => {
					const all = await (Object.keys(scope).length ? api.scoped(connection, endpoint, scope) : api).keys('', false).catch(() => [] as string[]);
					return { ...kvSchemas({ rows: all.length, bytes: 0 }, folderGroups(all, all.length))[0], name: kvScopeName(scope) };
				};
				const scopes = await consulScopes(api);
				return Promise.all(scopes.map(tree));
			},
			kv,
			close: async () => api.http.close(),
		};
	},
};
