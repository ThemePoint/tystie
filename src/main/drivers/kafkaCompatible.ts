import type { Connection } from '../../shared/ipc';
import { infoTable, readSection, type InfoAttention, type InfoSection, type PlatformInfo } from '../../shared/platformInfo';
import { param, type Endpoint } from './types';

/**
 * What Kafka-compatible platforms add next to the Kafka API (shared/platforms/kafkaCompatible):
 * Redpanda's Admin API (cluster health, brokers, partition balancer) and a Schema Registry (Redpanda's
 * or Confluent's). Plain HTTP(S) reads with a short timeout. Event Hubs: the login from the connection string.
 */

const TIMEOUT_MS = 8000;

/** `Endpoint=sb://ns.servicebus.windows.net/;SharedAccessKeyName=…;SharedAccessKey=…` → the namespace host. */
export function eventHubsNamespace(connectionString: string): string | null {
	const match = /Endpoint\s*=\s*sb:\/\/([^/;]+)/i.exec(connectionString);
	return match ? match[1].toLowerCase() : null;
}

/** An HTTP endpoint next to the first broker (`port`), unless the connection names one. */
function nextToBroker(connection: Connection, endpoint: Endpoint, name: string, port: number): string | null {
	const given = param(connection, name)?.trim();
	if (given) return /^https?:\/\//i.test(given) ? given : `http://${given}`;
	// Through a tunnel the broker's own host is not reachable: only a given address is used.
	if (endpoint.tunneled) return null;
	const host = (connection.host ?? '').split(',')[0].trim().replace(/:\d+$/, '');
	return host ? `http://${host.includes(':') ? `[${host}]` : host}:${port}` : null;
}

async function getJson(base: string, path: string, auth?: { user: string; password: string }): Promise<unknown> {
	const url = new URL(path.replace(/^\//, ''), base.endsWith('/') ? base : `${base}/`);
	const headers: Record<string, string> = { accept: 'application/json' };
	if (auth?.user) headers.authorization = `Basic ${Buffer.from(`${auth.user}:${auth.password}`).toString('base64')}`;
	const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch((err: unknown) => {
		// fetch only says "fetch failed": name the address and the socket's reason.
		const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
		const reason = (err as Error)?.name === 'TimeoutError' ? `no answer in ${TIMEOUT_MS / 1000} s` : (cause?.code ?? cause?.message ?? (err as Error)?.message ?? String(err));
		throw new Error(`${url.origin} is not reachable (${reason})`);
	});
	if (response.status === 401 || response.status === 403) throw new Error(`${url.host} refused the login (${response.status})`);
	if (!response.ok) throw new Error(`${url.host} answered ${response.status}`);
	return response.json();
}

type Json = Record<string, unknown>;
const list = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const num = (v: unknown): number => Number(v ?? 0) || 0;
const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

/** The Schema Registry's login: Confluent's key and secret; Redpanda takes the SASL user. */
function registryAuth(connection: Connection, endpoint: Endpoint): { user: string; password: string } | undefined {
	const key = param(connection, 'schemaRegistryKey');
	if (key) return { user: key, password: endpoint.paramSecrets?.schemaRegistrySecret ?? '' };
	if (connection.engine === 'redpanda' && connection.auth === 'password') return { user: endpoint.user ?? connection.user ?? '', password: endpoint.password ?? '' };
	return undefined;
}

async function registrySection(base: string, auth: { user: string; password: string } | undefined): Promise<InfoSection> {
	return readSection('schemaRegistry', 'schemaRegistry', async () => {
		const [subjects, config] = await Promise.all([getJson(base, 'subjects', auth), getJson(base, 'config', auth).catch(() => null)]);
		const names = Array.isArray(subjects) ? (subjects as unknown[]).map(str).sort() : [];
		const latest: Json[] = await Promise.all(names.slice(0, 100).map(async s => ({ subject: s, ...((await getJson(base, `subjects/${encodeURIComponent(s)}/versions/latest`, auth).catch(() => ({}))) as Json) })));
		return {
			stats: [
				{ label: 'subjects', value: names.length, format: 'count' },
				{ label: 'compatibility', value: str((config as Json | null)?.compatibilityLevel ?? (config as Json | null)?.compatibility) || null },
			],
			table: infoTable(
				['subject', 'version', 'schemaId', 'schemaType'],
				latest.map(r => ({ ...r, schemaType: str(r.schemaType) || 'AVRO' })),
				['subject', 'version', 'id', 'schemaType'],
				['mono', 'count', 'count', 'text'],
				100,
			),
		};
	});
}

/** Redpanda: health overview, brokers and the partition balancer from the Admin API, then the Schema Registry. */
export function kafkaCompatibleInfo(connection: Connection, endpoint: Endpoint): (() => Promise<PlatformInfo>) | undefined {
	const registry = connection.engine === 'confluent' ? param(connection, 'schemaRegistry')?.trim() || null : connection.engine === 'redpanda' ? nextToBroker(connection, endpoint, 'schemaRegistry', 8081) : null;
	const admin = connection.engine === 'redpanda' ? nextToBroker(connection, endpoint, 'adminApi', 9644) : null;
	if (!registry && !admin) return undefined;
	// Redpanda's Admin API takes the SASL login when basic auth is switched on.
	const adminAuth = connection.auth === 'password' ? { user: endpoint.user ?? connection.user ?? '', password: endpoint.password ?? '' } : undefined;
	return async () => {
		const attention: InfoAttention[] = [];
		const sections: InfoSection[] = [];
		if (admin) {
			sections.push(
				await readSection('health', 'clusterHealth', async () => {
					const h = (await getJson(admin, 'v1/cluster/health_overview', adminAuth)) as Json;
					const down = list(h.nodes_down).length;
					const leaderless = num(h.leaderless_count ?? list(h.leaderless_partitions).length);
					const under = num(h.under_replicated_count ?? list(h.under_replicated_partitions).length);
					if (down) attention.push({ kind: 'brokersDown', tone: 'danger', n: down, detail: list(h.nodes_down).map(str).join(', '), section: 'health' });
					if (leaderless) attention.push({ kind: 'leaderlessPartitions', tone: 'danger', n: leaderless, section: 'health' });
					if (under) attention.push({ kind: 'underReplicated', tone: 'warn', n: under, section: 'health' });
					return {
						status: h.is_healthy === true ? { tone: 'quiet', text: 'healthy' } : { tone: 'danger', text: 'unhealthy' },
						stats: [
							{ label: 'brokers', value: list(h.all_nodes).length, format: 'count' },
							{ label: 'brokersDown', value: down, format: 'count', ...(down ? { tone: 'danger' as const } : {}) },
							{ label: 'controller', value: h.controller_id === undefined ? null : str(h.controller_id) },
							{ label: 'leaderlessPartitions', value: leaderless, format: 'count', ...(leaderless ? { tone: 'danger' as const } : {}) },
							{ label: 'underReplicated', value: under, format: 'count', ...(under ? { tone: 'warn' as const } : {}) },
						],
					};
				}),
			);
			sections.push(
				await readSection('brokers', 'brokers', async () => {
					const brokers = list(await getJson(admin, 'v1/brokers', adminAuth));
					const rows = brokers.map(b => {
						const disks = list(b.disk_space);
						const free = disks.reduce((n, d) => n + num(d.free), 0);
						const total = disks.reduce((n, d) => n + num(d.total), 0);
						return {
							id: num(b.node_id),
							state: b.is_alive === false ? 'down' : str(b.membership_status) || 'active',
							version: str(b.version),
							cores: num(b.num_cores),
							rack: str(b.rack),
							disk: total ? `${Math.round(((total - free) / total) * 100)} %` : '',
						};
					});
					return { table: infoTable(['id', 'state', 'version', 'cores', 'rack', 'disk'], rows, ['id', 'state', 'version', 'cores', 'rack', 'disk'], ['mono', 'text', 'text', 'count', 'text', 'text']) };
				}),
			);
			sections.push(
				await readSection('balancer', 'partitionBalancer', async () => {
					const b = (await getJson(admin, 'v1/cluster/partition_balancer/status', adminAuth)) as Json;
					const violations = (b.violations ?? {}) as Json;
					const unavailable = list(violations.unavailable_nodes).length;
					const overDisk = list(violations.over_disk_limit_nodes).length;
					if (str(b.status) === 'stalled') attention.push({ kind: 'balancerStalled', tone: 'warn', n: 1, section: 'balancer' });
					if (overDisk) attention.push({ kind: 'diskWatermark', tone: 'warn', n: overDisk, section: 'balancer' });
					return {
						status: { tone: str(b.status) === 'stalled' ? 'warn' : 'quiet', text: `balancer.${str(b.status) || 'unknown'}` },
						stats: [
							{ label: 'reassignments', value: num(b.current_reassignments_count), format: 'count' },
							{ label: 'partitionsPendingRecovery', value: num(b.partitions_pending_force_recovery_count), format: 'count' },
							{ label: 'unavailableNodes', value: unavailable, format: 'count' },
							{ label: 'overDiskLimit', value: overDisk, format: 'count' },
							{ label: 'lastTick', value: b.seconds_since_last_tick === undefined ? null : `${num(b.seconds_since_last_tick)} s` },
						],
					};
				}),
			);
		}
		if (registry) sections.push(await registrySection(registry, registryAuth(connection, endpoint)));
		return { sections, attention };
	};
}
