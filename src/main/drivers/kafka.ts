import type { Admin, Kafka as KafkaType, KafkaConfig, Producer, SASLOptions } from 'kafkajs';
import { kafkajs } from './kafkaCodecs';
import type { Connection, SchemaInfo } from '../../shared/ipc';
import {
	BROWSE_MAX,
	GROUP_PREFIX,
	INTERNAL_NOTE,
	isInternalTopic,
	KAFKA_SCHEMA,
	KAFKA_WRITES,
	MESSAGE_SHOW_BYTES,
	TOPIC_PREFIX,
	type BrowseFrom,
	type KafkaBrokerRow,
	type KafkaConfigEntry,
	type KafkaGroupDetail,
	type KafkaGroupOffset,
	type KafkaGroupRow,
	type KafkaHeader,
	type KafkaMember,
	type KafkaMessage,
	type KafkaPartition,
	type KafkaPayload,
	type KafkaRequest,
	type KafkaResponse,
	type KafkaTopicDetail,
	type KafkaTopicRow,
	type ResetPlanRow,
	type ResetTarget,
} from '../../shared/kafka';
import { registerCodecs } from './kafkaCodecs';
import { CONNECT_TIMEOUT_MS, param, type Driver, type DriverSession, type Endpoint } from './types';
import { nodeTls, tlsOf } from './tls';
import { eventHubsNamespace, kafkaCompatibleInfo } from './kafkaCompatible';
import { getPlatform } from '../../shared/platforms';

/**
 * Apache Kafka (and what speaks its protocol: Redpanda, Confluent Cloud, Aiven, Event Hubs, MSK with
 * SASL/SCRAM) through kafkajs. The admin client lists topics, groups and configs; the cluster object
 * underneath it (kafkajs' own, reached through its private factory) does what the admin client has no
 * call for: offsets of many topics at once, fetch requests for browsing and offset commits for a reset.
 *
 * Browsing never joins a consumer group: it sends plain fetch requests to the partition leaders, so no
 * group is created and no committed offset of any group changes.
 */

const { AssignerProtocol, Kafka, logLevel, Partitioners } = kafkajs;
registerCodecs();

/** Fetch requests per partition and browse at most; stops slow scans over huge batches. */
const MAX_FETCH_ROUNDS = 40;
/** Raw bytes one browse reads at most over all partitions. */
const BROWSE_BUDGET = 24 * 1024 * 1024;
/** Requests running at once against the cluster when one is needed per group. */
const PARALLEL = 8;
/** Retention etc. for the topic table (the panel reads all configs of its topic). */
const TABLE_CONFIGS = ['retention.ms', 'retention.bytes', 'cleanup.policy'];
const TOPIC_RESOURCE = 2;
const READ_UNCOMMITTED = 0;
const EARLIEST = -2;
const LATEST = -1;

const flag = (value: string | undefined): boolean => /^(1|true|yes|on)$/i.test(value ?? '');

// ---- kafkajs internals (stable since 1.x; typed here as far as they are used) ----

interface RawRecord {
	offset: string;
	timestamp: string;
	key: Buffer | null;
	value: Buffer | null;
	headers: Record<string, Buffer | Buffer[] | null | undefined>;
	isControlRecord?: boolean;
}
interface MetadataPartition {
	partitionErrorCode: number;
	partitionId: number;
	leader: number;
	replicas: number[];
	isr: number[];
	offlineReplicas?: number[];
}
interface Metadata {
	clusterId: string;
	controllerId: number | null;
	brokers: { nodeId: number; host: string; port: number; rack?: string | null }[];
	topicMetadata: { topicErrorCode: number; topic: string; isInternal: boolean; partitionMetadata: MetadataPartition[] }[];
}
interface BrokerInternal {
	fetch(request: {
		replicaId?: number;
		isolationLevel: number;
		maxWaitTime: number;
		minBytes: number;
		maxBytes: number;
		topics: { topic: string; partitions: { partition: number; fetchOffset: string; maxBytes: number }[] }[];
	}): Promise<{ responses: { topicName: string; partitions: { partition: number; errorCode: number; highWatermark: string; messages: RawRecord[] }[] }[] }>;
	listOffsets(request: { isolationLevel: number; topics: { topic: string; partitions: { partition: number; timestamp: number }[] }[] }): Promise<{ responses: { topic: string; partitions: { partition: number; offset: string }[] }[] }>;
	offsetCommit(request: { groupId: string; groupGenerationId: number; memberId: string; retentionTime?: number; topics: { topic: string; partitions: { partition: number; offset: string }[] }[] }): Promise<unknown>;
	connectionPool: { send(request: unknown): Promise<unknown> };
}
interface ClusterInternal {
	connect(): Promise<void>;
	disconnect(): Promise<void>;
	metadata(options: { topics: string[] }): Promise<Metadata>;
	findBroker(options: { nodeId: string }): Promise<BrokerInternal>;
	findGroupCoordinator(options: { groupId: string }): Promise<BrokerInternal>;
}

/** kafkajs builds a cluster per client through a private factory; this one fetches and commits by hand. */
function createCluster(kafka: KafkaType): ClusterInternal {
	const symbol = Object.getOwnPropertySymbols(kafka).find(s => s.description === 'private:Kafka:createCluster');
	const factory = symbol ? (kafka as unknown as Record<symbol, unknown>)[symbol] : undefined;
	if (typeof factory !== 'function') throw new Error('This kafkajs version is not supported');
	// No topic is ever created by asking for its metadata.
	return (factory as (options: object) => ClusterInternal)({ metadataMaxAge: 60_000, allowAutoTopicCreation: false, maxInFlightRequests: null });
}

// ---- connection settings ----

/** `host:port`, `[::1]:9092` or `host` (gets `port`). */
function brokerAddress(entry: string, port: number): string {
	const value = entry.trim().replace(/^[a-z]+:\/\//i, '');
	if (/^\[[^\]]+\]:\d+$/.test(value) || /^[^:\s]+:\d+$/.test(value)) return value;
	if (value.startsWith('[')) return `${value}:${port}`;
	return value.includes(':') ? `[${value}]:${port}` : `${value}:${port}`;
}

/** Clouds that only take TLS, also on their 9092. */
const TLS_HOSTS = /\.(confluent\.cloud|redpanda\.com|aivencloud\.com|servicebus\.windows\.net|upstash\.io|instaclustr\.com)$/i;
/** Ports that are TLS by convention (MSK: 9094 TLS, 9096 SCRAM, 9098 IAM; Event Hubs: 9093). */
const TLS_PORTS = new Set([443, 9093, 9094, 9096, 9098]);

export function kafkaConfig(connection: Connection, endpoint: Endpoint): KafkaConfig {
	const port = endpoint.port ?? connection.port ?? 9092;
	// Event Hubs: the namespace can come from the connection string alone.
	const fromString = connection.engine === 'eventhubs' && !(endpoint.host ?? connection.host)?.trim() ? eventHubsNamespace(endpoint.password ?? '') : null;
	const first = (endpoint.host ?? (connection.host || fromString) ?? '127.0.0.1').trim();
	// The host field may hold a list too; the proxy (if any) replaces the first entry only.
	const listed = [...first.split(','), ...(param(connection, 'brokers') ?? '').split(',')].map(s => s.trim()).filter(Boolean);
	const brokers = [...new Set(listed.map(b => brokerAddress(b, port)))];
	const mode = (param(connection, 'tls') ?? param(connection, 'ssl') ?? '').toLowerCase();
	const host = listed[0] ?? '';
	const own = tlsOf(endpoint);
	// Confluent Cloud and Event Hubs only take TLS (a local stand-in switches it off in the SSL/TLS settings).
	const cloud = connection.engine === 'confluent' || connection.engine === 'eventhubs';
	const tls = own ? own.mode !== 'disable' : mode === 'false' || mode === 'off' || mode === 'no' ? false : mode ? true : cloud || TLS_HOSTS.test(host.replace(/:\d+$/, '')) || TLS_PORTS.has(port);
	const insecure = mode === 'insecure' || flag(param(connection, 'tlsInsecure'));
	let sasl: SASLOptions | undefined;
	if (connection.auth === 'password') {
		const mechanism = cloud ? 'plain' : (param(connection, 'sasl') ?? param(connection, 'mechanism') ?? 'plain').toLowerCase();
		// Event Hubs: the user is the word $ConnectionString, the password the namespace's connection string.
		const username = connection.engine === 'eventhubs' ? '$ConnectionString' : (endpoint.user ?? connection.user ?? '');
		const password = endpoint.password ?? '';
		if (mechanism === 'scram-sha-256' || mechanism === 'scram-sha-512') sasl = { mechanism, username, password };
		else if (mechanism === 'plain') sasl = { mechanism: 'plain', username, password };
		else throw new Error(`Unknown SASL mechanism "${mechanism}" (plain, scram-sha-256 or scram-sha-512)`);
	}
	return {
		clientId: 'tystie',
		brokers,
		ssl: !tls ? false : own ? nodeTls(own, endpoint.servername) : insecure ? { rejectUnauthorized: false } : true,
		sasl,
		connectionTimeout: CONNECT_TIMEOUT_MS,
		authenticationTimeout: CONNECT_TIMEOUT_MS,
		requestTimeout: 30_000,
		retry: { retries: 2, initialRetryTime: 300, maxRetryTime: 3000 },
		logLevel: logLevel.NOTHING,
	};
}

// ---- helpers ----

const big = (v: string | number | bigint): bigint => BigInt(v);
const diff = (high: string, low: string): number => Math.max(0, Number(big(high) - big(low)));

/** Runs `work` for each item, `limit` at a time; results in order. */
async function eachLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(limit, items.length) }, async () => {
			while (next < items.length) {
				const i = next++;
				out[i] = await work(items[i]);
			}
		}),
	);
	return out;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
/** Text as text; anything with control bytes or broken UTF-8 as base64. */
function asText(buf: Buffer, truncated: boolean): string | null {
	// A cut can split a character: drop up to three trailing bytes before giving up on UTF-8.
	for (let trim = 0; trim <= (truncated ? 3 : 0); trim++) {
		try {
			const text = utf8.decode(buf.subarray(0, buf.length - trim));
			// eslint-disable-next-line no-control-regex
			return /[\x00-\x08\x0e-\x1f\x7f]/.test(text) ? null : text;
		} catch {
			// try shorter
		}
	}
	return null;
}

export function payloadOf(buf: Buffer | null | undefined): KafkaPayload | null {
	if (!buf) return null;
	const bytes = buf.length;
	// Confluent Schema Registry framing: 0x00, a 4-byte schema id, then Avro, Protobuf or JSON.
	const framed = bytes >= 5 && buf[0] === 0;
	const body = framed ? buf.subarray(5) : buf;
	const truncated = body.length > MESSAGE_SHOW_BYTES;
	const shown = truncated ? body.subarray(0, MESSAGE_SHOW_BYTES) : body;
	const text = asText(shown, truncated);
	// A JSON Schema value is text after the framing; Avro and Protobuf stay binary (shown as hex).
	if (framed) {
		const schemaId = buf.readInt32BE(1);
		if (text !== null && /^\s*[[{]/.test(text)) return { text, encoding: 'utf8', bytes, truncated, schemaId };
		const raw = buf.subarray(0, Math.min(bytes, MESSAGE_SHOW_BYTES));
		return { text: raw.toString('base64'), encoding: 'base64', bytes, truncated: bytes > MESSAGE_SHOW_BYTES, schemaId };
	}
	return text !== null ? { text, encoding: 'utf8', bytes, truncated } : { text: shown.toString('base64'), encoding: 'base64', bytes, truncated };
}

function headersOf(record: RawRecord): KafkaHeader[] {
	const out: KafkaHeader[] = [];
	for (const [key, value] of Object.entries(record.headers ?? {})) {
		for (const v of Array.isArray(value) ? value : [value]) out.push({ key, value: payloadOf(v ?? null) });
	}
	return out;
}

/** kafkajs' error names say little to a user; the text after them does. */
function friendly(err: unknown, bootstrap: string[]): Error {
	const e = err as { message?: string; type?: string; name?: string; errors?: { message?: string }[] };
	// An aggregate (createTopics, deleteTopics) says what went wrong only in its parts.
	const parts = Array.isArray(e?.errors) ? e.errors.map(x => x?.message).filter(Boolean) : [];
	const message = parts.length ? parts.join(' · ') : (e?.message ?? String(err));
	if (e?.type === 'UNKNOWN_TOPIC_OR_PARTITION') return new Error('The topic or partition does not exist (any more)');
	// Reached the bootstrap server, but the brokers announce addresses this machine cannot reach.
	const host = /(?:ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH)\s+([^\s:]+)/.exec(message)?.[1];
	if (host && !bootstrap.some(b => b.startsWith(`${host}:`) || b.startsWith(`[${host}]`))) return new Error(`${message} — the cluster names its brokers "${host}" (advertised.listeners), which cannot be reached from here`);
	if (e?.type === 'TOPIC_AUTHORIZATION_FAILED' || e?.type === 'GROUP_AUTHORIZATION_FAILED' || e?.type === 'CLUSTER_AUTHORIZATION_FAILED') return new Error(`${message} (missing ACL)`);
	return err instanceof Error && !parts.length ? err : new Error(message);
}

// ---- the session ----

class KafkaClient {
	readonly kafka: KafkaType;
	readonly admin: Admin;
	readonly cluster: ClusterInternal;
	readonly bootstrap: string[];
	private producer: Producer | null = null;
	private producing: Promise<Producer> | null = null;
	/** Several readers at once (tree and dashboard refreshing together) share one overview. */
	private overviewRun: Promise<Extract<KafkaResponse, { op: 'overview' }>> | null = null;
	/** Whether the cluster answers DescribeLogDirs (sizes); learned on the first try. */
	private logDirs: boolean | null = null;

	constructor(config: KafkaConfig) {
		this.kafka = new Kafka(config);
		this.bootstrap = config.brokers as string[];
		this.admin = this.kafka.admin({ retry: { retries: 2 } });
		this.cluster = createCluster(this.kafka);
	}

	async connect(): Promise<void> {
		await this.cluster.connect();
		await this.admin.connect();
	}

	async close(): Promise<void> {
		await Promise.allSettled([this.admin.disconnect(), this.cluster.disconnect(), this.producer?.disconnect()]);
	}

	async producerOf(): Promise<Producer> {
		if (this.producer) return this.producer;
		this.producing ??= (async () => {
			const producer = this.kafka.producer({ allowAutoTopicCreation: false, createPartitioner: Partitioners.DefaultPartitioner, retry: { retries: 2 } });
			await producer.connect();
			this.producer = producer;
			return producer;
		})().finally(() => (this.producing = null));
		return this.producing;
	}

	/** Metadata of the topics (all for none); a topic that is gone is reported as such, not as a crash. */
	async metadata(topics: string[] = []): Promise<Metadata> {
		const md = await this.cluster.metadata({ topics });
		if (!md) throw new Error(topics.length === 1 ? `Topic "${topics[0]}" does not exist` : 'The cluster sent no metadata');
		return md;
	}

	/**
	 * Offsets of every given partition at `timestamp` (EARLIEST, LATEST or epoch ms), one request per
	 * leader. A partition without leader is left out; '-1' means no message at or after that time.
	 */
	async offsetsAt(md: Metadata, topics: string[], timestamp: number | ((topic: string, partition: number) => number)): Promise<Map<string, Map<number, string>>> {
		const byLeader = new Map<number, Map<string, { partition: number; timestamp: number }[]>>();
		const wanted = new Set(topics);
		for (const t of md.topicMetadata) {
			if (!wanted.has(t.topic)) continue;
			for (const p of t.partitionMetadata) {
				if (p.leader < 0) continue;
				const perTopic = byLeader.get(p.leader) ?? new Map<string, { partition: number; timestamp: number }[]>();
				byLeader.set(p.leader, perTopic);
				const list = perTopic.get(t.topic) ?? [];
				perTopic.set(t.topic, list);
				list.push({ partition: p.partitionId, timestamp: typeof timestamp === 'function' ? timestamp(t.topic, p.partitionId) : timestamp });
			}
		}
		const out = new Map<string, Map<number, string>>();
		await Promise.all(
			[...byLeader].map(async ([nodeId, perTopic]) => {
				const broker = await this.cluster.findBroker({ nodeId: String(nodeId) });
				const { responses } = await broker.listOffsets({ isolationLevel: READ_UNCOMMITTED, topics: [...perTopic].map(([topic, partitions]) => ({ topic, partitions })) });
				for (const r of responses) {
					const map = out.get(r.topic) ?? new Map<number, string>();
					out.set(r.topic, map);
					for (const p of r.partitions) map.set(p.partition, String(p.offset));
				}
			}),
		);
		return out;
	}

	/** Start and end offsets of the topics' partitions. */
	async watermarks(md: Metadata, topics: string[]): Promise<{ low: Map<string, Map<number, string>>; high: Map<string, Map<number, string>> }> {
		const [low, high] = await Promise.all([this.offsetsAt(md, topics, EARLIEST), this.offsetsAt(md, topics, LATEST)]);
		return { low, high };
	}

	/**
	 * Bytes per topic partition (largest replica) and per broker, through DescribeLogDirs (v1), which
	 * kafkajs does not implement. Null where the cluster refuses it (no Describe on the cluster, or
	 * clouds that hide it).
	 */
	async sizes(md: Metadata): Promise<{ partitions: Map<string, Map<number, number>>; brokers: Map<number, number> } | null> {
		if (this.logDirs === false) return null;
		const partitions = new Map<string, Map<number, number>>();
		const brokers = new Map<number, number>();
		const request = {
			request: { apiKey: 35, apiVersion: 1, apiName: 'DescribeLogDirs', encode: async () => ({ buf: NULL_ARRAY, buffer: NULL_ARRAY }) },
			response: { decode: async (raw: Buffer) => decodeLogDirs(raw), parse: async (data: LogDirs) => data },
		};
		try {
			await Promise.all(
				md.brokers.map(async b => {
					const broker = await this.cluster.findBroker({ nodeId: String(b.nodeId) });
					const result = (await broker.connectionPool.send(request)) as LogDirs;
					let total = 0;
					for (const dir of result) {
						if (dir.errorCode) continue;
						for (const t of dir.topics) {
							const map = partitions.get(t.name) ?? new Map<number, number>();
							partitions.set(t.name, map);
							for (const p of t.partitions) {
								total += p.size;
								if (!p.future) map.set(p.partition, Math.max(map.get(p.partition) ?? 0, p.size));
							}
						}
					}
					brokers.set(b.nodeId, total);
				}),
			);
			this.logDirs = true;
			return { partitions, brokers };
		} catch {
			// Not allowed or not supported: ask once per session only.
			this.logDirs = false;
			return null;
		}
	}

	/** Every consumer group with its state and members (the ids from ListGroups, details from DescribeGroups). */
	async groups(): Promise<{ groupId: string; state: string; protocolType: string; protocol: string; members: { memberId: string; clientId: string; clientHost: string; memberAssignment: Buffer }[] }[]> {
		const { groups } = await this.admin.listGroups();
		if (!groups.length) return [];
		const { groups: described } = await this.admin.describeGroups([...new Set(groups.map(g => g.groupId))]);
		return described.map(g => ({ groupId: g.groupId, state: g.state, protocolType: g.protocolType, protocol: g.protocol, members: g.members }));
	}

	/** Committed offsets of a group: topic → partition → offset ('-1': none). */
	async committed(groupId: string): Promise<Map<string, Map<number, string>>> {
		const result = await this.admin.fetchOffsets({ groupId });
		const out = new Map<string, Map<number, string>>();
		for (const t of result) {
			const map = new Map<number, string>();
			for (const p of t.partitions) if (Number(p.offset) >= 0) map.set(p.partition, p.offset);
			if (map.size) out.set(t.topic, map);
		}
		return out;
	}

	overview(): Promise<Extract<KafkaResponse, { op: 'overview' }>> {
		this.overviewRun ??= this.loadOverview().finally(() => (this.overviewRun = null));
		return this.overviewRun;
	}

	private async loadOverview(): Promise<Extract<KafkaResponse, { op: 'overview' }>> {
		const md = await this.metadata();
		const names = md.topicMetadata.filter(t => !t.topicErrorCode).map(t => t.topic);
		const [marks, configs, sizes, groups] = await Promise.all([
			this.watermarks(md, names),
			names.length
				? this.admin
						.describeConfigs({ resources: names.map(name => ({ type: TOPIC_RESOURCE, name, configNames: TABLE_CONFIGS })), includeSynonyms: false })
						.then(r => new Map(r.resources.filter(x => !x.errorCode).map(x => [x.resourceName, new Map(x.configEntries.map(e => [e.configName, e.configValue]))])))
						.catch(() => null)
				: Promise.resolve(new Map<string, Map<string, string>>()),
			this.sizes(md),
			this.groups()
				.then(async list => ({ list, offsets: await eachLimit(list, PARALLEL, g => this.committed(g.groupId).catch(() => null)), error: null as string | null }))
				.catch((err: unknown) => ({ list: [], offsets: [], error: friendly(err, this.bootstrap).message })),
		]);
		const lagOf = (offsets: Map<string, Map<number, string>> | null): number | null => {
			if (!offsets) return null;
			let lag: number | null = null;
			for (const [topic, parts] of offsets) {
				const high = marks.high.get(topic);
				if (!high) continue;
				// Every partition of a topic the group reads: one without a committed offset counts in full
				// (from the oldest message still there), as rpk and kafka-consumer-groups count it.
				const low = marks.low.get(topic);
				for (const [partition, end] of high) {
					const committed = parts.get(partition) ?? low?.get(partition) ?? '0';
					lag = (lag ?? 0) + diff(end, committed);
				}
			}
			return lag;
		};

		const leaders = new Map<number, number>();
		const replicas = new Map<number, number>();
		const topics: KafkaTopicRow[] = md.topicMetadata
			.filter(t => !t.topicErrorCode)
			.map(t => {
				const low = marks.low.get(t.topic);
				const high = marks.high.get(t.topic);
				let messages = 0;
				for (const p of t.partitionMetadata) {
					const h = high?.get(p.partitionId);
					const l = low?.get(p.partitionId);
					if (h !== undefined && l !== undefined) messages += diff(h, l);
					if (p.leader >= 0) leaders.set(p.leader, (leaders.get(p.leader) ?? 0) + 1);
					for (const r of p.replicas) replicas.set(r, (replicas.get(r) ?? 0) + 1);
				}
				const config = configs?.get(t.topic);
				const n = (key: string): number | null => (config?.has(key) ? Number(config.get(key)) : null);
				const sized = sizes?.partitions.get(t.topic);
				return {
					name: t.topic,
					internal: t.isInternal || isInternalTopic(t.topic),
					partitions: t.partitionMetadata.length,
					replication: Math.max(0, ...t.partitionMetadata.map(p => p.replicas.length)),
					messages,
					bytes: sizes ? [...(sized?.values() ?? [])].reduce((a, b) => a + b, 0) : null,
					retentionMs: n('retention.ms'),
					retentionBytes: n('retention.bytes'),
					cleanupPolicy: config?.get('cleanup.policy') ?? null,
					underReplicated: t.partitionMetadata.filter(p => p.isr.length < p.replicas.length).length,
					offline: t.partitionMetadata.filter(p => p.leader < 0).length,
				};
			})
			.sort((a, b) => a.name.localeCompare(b.name));
		const brokers: KafkaBrokerRow[] = md.brokers
			.map(b => ({
				nodeId: b.nodeId,
				host: b.host,
				port: b.port,
				rack: b.rack ?? null,
				controller: b.nodeId === md.controllerId,
				leaders: leaders.get(b.nodeId) ?? 0,
				replicas: replicas.get(b.nodeId) ?? 0,
				bytes: sizes ? (sizes.brokers.get(b.nodeId) ?? 0) : null,
			}))
			.sort((a, b) => a.nodeId - b.nodeId);
		const groupRows: KafkaGroupRow[] = groups.list
			.map((g, i) => ({
				id: g.groupId,
				state: g.state,
				protocolType: g.protocolType,
				members: g.members.length,
				lag: lagOf(groups.offsets[i] ?? null),
				topics: [...(groups.offsets[i]?.keys() ?? [])].sort(),
			}))
			.sort((a, b) => a.id.localeCompare(b.id));
		return { op: 'overview', clusterId: md.clusterId ?? '', controller: md.controllerId ?? null, brokers, topics, groups: groupRows, groupsError: groups.error };
	}

	async topic(name: string): Promise<KafkaTopicDetail> {
		const md = await this.metadata([name]);
		const t = md.topicMetadata.find(x => x.topic === name);
		if (!t || t.topicErrorCode) throw new Error(`Topic "${name}" does not exist`);
		const [marks, configs, sizes, groups] = await Promise.all([
			this.watermarks(md, [name]),
			this.admin
				.describeConfigs({ resources: [{ type: TOPIC_RESOURCE, name }], includeSynonyms: false })
				.then(r =>
					(r.resources[0]?.configEntries ?? [])
						.map((e): KafkaConfigEntry => ({ name: e.configName, value: e.isSensitive ? null : e.configValue, isDefault: e.isDefault, isSensitive: e.isSensitive, readOnly: e.readOnly }))
						.sort((a, b) => Number(a.isDefault) - Number(b.isDefault) || a.name.localeCompare(b.name)),
				)
				.catch(() => null),
			this.sizes(md),
			this.groups()
				.then(list => eachLimit(list, PARALLEL, async g => ({ g, offsets: await this.committed(g.groupId).catch(() => null) })))
				.catch(() => []),
		]);
		const low = marks.low.get(name);
		const high = marks.high.get(name);
		const partitions: KafkaPartition[] = t.partitionMetadata
			.map(p => {
				const l = low?.get(p.partitionId) ?? '0';
				const h = high?.get(p.partitionId) ?? '0';
				return {
					partition: p.partitionId,
					leader: p.leader,
					replicas: p.replicas,
					isr: p.isr,
					offlineReplicas: p.offlineReplicas ?? [],
					low: l,
					high: h,
					messages: diff(h, l),
					bytes: sizes ? (sizes.partitions.get(name)?.get(p.partitionId) ?? 0) : null,
				};
			})
			.sort((a, b) => a.partition - b.partition);
		const topicGroups = groups
			.filter(x => x.offsets?.has(name))
			.map(({ g, offsets }) => {
				const rows = this.offsetRows(new Map([[name, offsets!.get(name)!]]), marks, t.partitionMetadata);
				return { id: g.groupId, state: g.state, lag: sumLag(rows), offsets: rows };
			})
			.sort((a, b) => (b.lag ?? -1) - (a.lag ?? -1) || a.id.localeCompare(b.id));
		return { name, internal: t.isInternal || isInternalTopic(name), partitions, configs, groups: topicGroups };
	}

	/** A group's offsets per partition of the topics it has offsets for, with lag. */
	private offsetRows(committed: Map<string, Map<number, string>>, marks: { low: Map<string, Map<number, string>>; high: Map<string, Map<number, string>> }, onlyPartitions?: MetadataPartition[]): KafkaGroupOffset[] {
		const rows: KafkaGroupOffset[] = [];
		for (const [topic, parts] of committed) {
			const all = onlyPartitions ? onlyPartitions.map(p => p.partitionId) : [...new Set([...(marks.high.get(topic)?.keys() ?? []), ...parts.keys()])];
			for (const partition of all) {
				const c = parts.get(partition) ?? null;
				const high = marks.high.get(topic)?.get(partition);
				const low = marks.low.get(topic)?.get(partition);
				rows.push({ topic, partition, committed: c, low: low ?? '0', high: high ?? '0', lag: high === undefined ? null : diff(high, c ?? low ?? '0') });
			}
		}
		return rows.sort((a, b) => a.topic.localeCompare(b.topic) || a.partition - b.partition);
	}

	async group(id: string): Promise<KafkaGroupDetail> {
		const { groups } = await this.admin.describeGroups([id]);
		const g = groups[0];
		if (!g) throw new Error(`Consumer group "${id}" does not exist`);
		const committed = await this.committed(id);
		const topics = [...committed.keys()];
		const md = topics.length ? await this.metadata(topics) : null;
		const marks = md ? await this.watermarks(md, topics) : { low: new Map(), high: new Map() };
		const members: KafkaMember[] = g.members.map(m => {
			let assignment: KafkaMember['assignment'] = [];
			if (g.protocolType === 'consumer' && m.memberAssignment?.length) {
				try {
					const decoded = AssignerProtocol.MemberAssignment.decode(m.memberAssignment);
					assignment = Object.entries(decoded?.assignment ?? {})
						.map(([topic, partitions]) => ({ topic, partitions: [...partitions].sort((a, b) => a - b) }))
						.sort((a, b) => a.topic.localeCompare(b.topic));
				} catch {
					// Another assignor's format: leave it out.
				}
			}
			return { memberId: m.memberId, clientId: m.clientId, host: m.clientHost.replace(/^\//, ''), assignment };
		});
		const offsets = this.offsetRows(committed, marks);
		return { id, state: g.state, protocolType: g.protocolType, protocol: g.protocol, members, offsets, lag: sumLag(offsets) };
	}

	/** Messages read with fetch requests only: no consumer group, nothing committed. */
	async browse(topic: string, partition: number | null, start: BrowseFrom, limit: number): Promise<Extract<KafkaResponse, { op: 'browse' }>> {
		const md = await this.metadata([topic]);
		const t = md.topicMetadata.find(x => x.topic === topic);
		if (!t || t.topicErrorCode) throw new Error(`Topic "${topic}" does not exist`);
		const parts = t.partitionMetadata.filter(p => partition === null || p.partitionId === partition);
		if (!parts.length) throw new Error(`Topic "${topic}" has no partition ${partition}`);
		const marks = await this.watermarks(md, [topic]);
		const at = start.from === 'timestamp' ? await this.offsetsAt(md, [topic], start.timestamp) : null;
		const budget = { left: BROWSE_BUDGET };
		const results = await eachLimit(parts, PARALLEL, async p => {
			if (p.leader < 0) return [];
			const low = big(marks.low.get(topic)?.get(p.partitionId) ?? '0');
			const high = big(marks.high.get(topic)?.get(p.partitionId) ?? '0');
			const n = big(limit);
			let from: bigint;
			if (start.from === 'latest') from = high - n > low ? high - n : low;
			else if (start.from === 'earliest') from = low;
			else if (start.from === 'offset') from = big(start.offset) < low ? low : big(start.offset) > high ? high : big(start.offset);
			else {
				const found = at?.get(topic)?.get(p.partitionId);
				from = found === undefined || found === '-1' ? high : big(found);
			}
			return this.readPartition(topic, p, from, high, limit, budget);
		});
		const all = results.flat();
		const newestFirst = start.from === 'latest';
		all.sort((a, b) => (newestFirst ? b.timestamp - a.timestamp || Number(big(b.offset) - big(a.offset)) : a.timestamp - b.timestamp || a.partition - b.partition || Number(big(a.offset) - big(b.offset))));
		return { op: 'browse', messages: all.slice(0, limit), scanned: parts.length, capped: budget.left <= 0 };
	}

	private async readPartition(topic: string, p: MetadataPartition, from: bigint, high: bigint, limit: number, budget: { left: number }): Promise<KafkaMessage[]> {
		const out: KafkaMessage[] = [];
		let offset = from;
		const broker = await this.cluster.findBroker({ nodeId: String(p.leader) });
		for (let round = 0; round < MAX_FETCH_ROUNDS && out.length < limit && offset < high && budget.left > 0; round++) {
			const { responses } = await broker.fetch({
				isolationLevel: READ_UNCOMMITTED,
				maxWaitTime: 200,
				minBytes: 1,
				maxBytes: 4 * 1024 * 1024,
				topics: [{ topic, partitions: [{ partition: p.partitionId, fetchOffset: offset.toString(), maxBytes: 1024 * 1024 }] }],
			});
			const records = responses.find(r => r.topicName === topic)?.partitions.find(x => x.partition === p.partitionId)?.messages ?? [];
			if (!records.length) break;
			let last = offset - 1n;
			for (const r of records) {
				const o = big(r.offset);
				if (o > last) last = o;
				// A batch can start before the offset asked for; transaction markers are no messages.
				if (o < offset || r.isControlRecord || out.length >= limit) continue;
				budget.left -= (r.key?.length ?? 0) + (r.value?.length ?? 0);
				out.push({ partition: p.partitionId, offset: r.offset, timestamp: Number(r.timestamp), key: payloadOf(r.key), value: payloadOf(r.value), headers: headersOf(r) });
			}
			if (last < offset) break;
			offset = last + 1n;
		}
		return out;
	}

	async produce(r: Extract<KafkaRequest, { op: 'produce' }>): Promise<Extract<KafkaResponse, { op: 'produce' }>> {
		const producer = await this.producerOf();
		const [meta] = await producer.send({
			topic: r.topic,
			acks: -1,
			messages: [{ key: r.key, value: r.value, partition: r.partition ?? undefined, headers: r.headers.length ? Object.fromEntries(r.headers.map(h => [h.key, h.value])) : undefined }],
		});
		return { op: 'produce', partition: meta?.partition ?? r.partition ?? 0, offset: String(meta?.baseOffset ?? '') };
	}

	async createTopic(r: Extract<KafkaRequest, { op: 'createTopic' }>): Promise<void> {
		const md = await this.metadata();
		if (md.topicMetadata.some(t => t.topic === r.name)) throw new Error(`Topic "${r.name}" exists already`);
		const configEntries = [{ name: 'cleanup.policy', value: r.cleanupPolicy }, ...(r.retentionMs !== null ? [{ name: 'retention.ms', value: String(r.retentionMs) }] : [])];
		await this.admin.createTopics({ topics: [{ topic: r.name, numPartitions: r.partitions, replicationFactor: r.replicationFactor, configEntries }], waitForLeaders: true, timeout: 15_000 });
	}

	async deleteTopic(name: string): Promise<void> {
		await this.admin.deleteTopics({ topics: [name], timeout: 15_000 });
	}

	/** Where a reset would move the group: every partition of the topic(s), from its offset now to the target. */
	async resetPlan(groupId: string, topic: string | null, target: ResetTarget): Promise<{ state: string; members: number; rows: ResetPlanRow[] }> {
		const { groups } = await this.admin.describeGroups([groupId]);
		const g = groups[0];
		const committed = await this.committed(groupId);
		const topics = topic ? [topic] : [...committed.keys()];
		if (!topics.length) return { state: g?.state ?? 'Dead', members: g?.members.length ?? 0, rows: [] };
		const md = await this.metadata(topics);
		const missing = topics.find(name => !md.topicMetadata.some(t => t.topic === name && !t.topicErrorCode));
		if (missing) throw new Error(`Topic "${missing}" does not exist`);
		const offsets =
			target.to === 'timestamp'
				? await Promise.all([this.offsetsAt(md, topics, target.timestamp), this.offsetsAt(md, topics, LATEST)]).then(([at, high]) => {
						// No message at or after that time: the end, like Kafka's own tool.
						for (const [name, parts] of at) for (const [p, o] of parts) if (o === '-1') parts.set(p, high.get(name)?.get(p) ?? '0');
						return at;
					})
				: await this.offsetsAt(md, topics, target.to === 'earliest' ? EARLIEST : LATEST);
		const rows: ResetPlanRow[] = [];
		for (const t of md.topicMetadata.filter(x => topics.includes(x.topic))) {
			for (const p of t.partitionMetadata) {
				const to = offsets.get(t.topic)?.get(p.partitionId);
				if (to === undefined) throw new Error(`Partition ${p.partitionId} of "${t.topic}" has no leader. Try again later`);
				rows.push({ topic: t.topic, partition: p.partitionId, current: committed.get(t.topic)?.get(p.partitionId) ?? null, target: to });
			}
		}
		rows.sort((a, b) => a.topic.localeCompare(b.topic) || a.partition - b.partition);
		return { state: g?.state ?? 'Dead', members: g?.members.length ?? 0, rows };
	}

	/**
	 * Commits the planned offsets the way Kafka's own tool does: outside any generation (-1, no member),
	 * which the coordinator accepts only while the group has no members.
	 */
	async resetOffsets(groupId: string, topic: string | null, target: ResetTarget): Promise<number> {
		const plan = await this.resetPlan(groupId, topic, target);
		if (plan.members > 0 || !['Empty', 'Dead'].includes(plan.state)) throw new Error(`The group "${groupId}" still has ${plan.members} active member(s) (state ${plan.state}). Stop its consumers first`);
		if (!plan.rows.length) throw new Error('Nothing to reset: the group has no offsets');
		const byTopic = new Map<string, { partition: number; offset: string }[]>();
		for (const r of plan.rows) byTopic.set(r.topic, [...(byTopic.get(r.topic) ?? []), { partition: r.partition, offset: r.target }]);
		const coordinator = await this.cluster.findGroupCoordinator({ groupId });
		await coordinator.offsetCommit({ groupId, groupGenerationId: -1, memberId: '', retentionTime: -1, topics: [...byTopic].map(([t, partitions]) => ({ topic: t, partitions })) });
		return plan.rows.length;
	}
}

const sumLag = (rows: { lag: number | null }[]): number | null => (rows.some(r => r.lag !== null) ? rows.reduce((n, r) => n + (r.lag ?? 0), 0) : null);

// ---- DescribeLogDirs v1 (request: all topics; response decoded by hand) ----

const NULL_ARRAY = Buffer.from([0xff, 0xff, 0xff, 0xff]);
type LogDirs = { errorCode: number; topics: { name: string; partitions: { partition: number; size: number; future: boolean }[] }[] }[];
function decodeLogDirs(raw: Buffer): LogDirs {
	let at = 0;
	const int16 = (): number => ((at += 2), raw.readInt16BE(at - 2));
	const int32 = (): number => ((at += 4), raw.readInt32BE(at - 4));
	const int64 = (): number => ((at += 8), Number(raw.readBigInt64BE(at - 8)));
	const string = (): string => {
		const n = int16();
		if (n < 0) return '';
		at += n;
		return raw.toString('utf8', at - n, at);
	};
	const array = <T>(item: () => T): T[] => {
		const n = int32();
		return n < 0 ? [] : Array.from({ length: n }, item);
	};
	int32(); // throttle time
	return array(() => {
		const errorCode = int16();
		string(); // log dir
		const topics = array(() => ({
			name: string(),
			partitions: array(() => {
				const partition = int32();
				const size = int64();
				int64(); // offset lag
				return { partition, size, future: ((at += 1), raw.readInt8(at - 1) !== 0) };
			}),
		}));
		return { errorCode, topics };
	});
}

const noSql = (): never => {
	throw new Error('Kafka has no queries. Open a topic or a consumer group');
};

export const kafkaDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const client = new KafkaClient(kafkaConfig(connection, endpoint));
		let first: Awaited<ReturnType<KafkaClient['metadata']>>;
		try {
			await client.connect();
			first = await client.metadata();
		} catch (err) {
			await client.close();
			throw friendly(err, client.bootstrap);
		}
		const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
			try {
				return await work();
			} catch (err) {
				throw friendly(err, client.bootstrap);
			}
		};
		const info = kafkaCompatibleInfo(connection, endpoint);
		return {
			serverVersion: `${connection.engine === 'kafka' ? 'Kafka' : getPlatform(connection.engine).label} · ${first.brokers.length} ${first.brokers.length === 1 ? 'broker' : 'brokers'}${first.clusterId ? ` · ${first.clusterId}` : ''}`,
			ping: async () => void (await client.metadata([])),
			async listSchemas(): Promise<SchemaInfo[]> {
				const o = await wrap(() => client.overview());
				return [
					{
						name: KAFKA_SCHEMA,
						tables: [
							...o.topics.map(t => ({ name: TOPIC_PREFIX + t.name, kind: 'table' as const, rowEstimate: t.messages, sizeBytes: t.bytes ?? 0, note: t.internal ? INTERNAL_NOTE : '' })),
							...o.groups.map(g => ({ name: GROUP_PREFIX + g.id, kind: 'table' as const, rowEstimate: g.lag ?? 0, sizeBytes: 0, note: g.state })),
						],
					},
				];
			},
			listObjects: async () => [],
			...(info ? { platformInfo: info } : {}),
			query: async () => noSql(),
			tableInfo: async () => ({ columns: [], primaryKey: [] }) as never,
			diagram: async () => ({ tables: [], relations: [] }),
			tableDetails: async () => ({ foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: '' }) as never,
			columnCatalog: async () => ({}) as never,
			async kafka(request: KafkaRequest): Promise<KafkaResponse> {
				if (connection.readOnly && KAFKA_WRITES.includes(request.op)) throw new Error('This connection is read-only');
				return wrap(async (): Promise<KafkaResponse> => {
					switch (request.op) {
						case 'overview':
							return client.overview();
						case 'topic':
							return { op: 'topic', topic: await client.topic(request.name) };
						case 'group':
							return { op: 'group', group: await client.group(request.id) };
						case 'browse':
							return client.browse(request.topic, request.partition, request.start, Math.min(BROWSE_MAX, request.limit));
						case 'produce':
							return client.produce(request);
						case 'createTopic':
							await client.createTopic(request);
							return { op: 'done' };
						case 'deleteTopic':
							await client.deleteTopic(request.name);
							return { op: 'done' };
						case 'resetPlan': {
							const plan = await client.resetPlan(request.group, request.topic, request.target);
							return { op: 'resetPlan', state: plan.state, rows: plan.rows };
						}
						case 'resetOffsets':
							return { op: 'resetOffsets', partitions: await client.resetOffsets(request.group, request.topic, request.target) };
					}
				});
			},
			close: () => client.close(),
		};
	},
};
