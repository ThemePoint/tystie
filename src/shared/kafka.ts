/**
 * Apache Kafka (and Kafka-compatible brokers: Redpanda, Confluent Cloud, Aiven, …): what the Kafka
 * dashboard asks the main process for, and what comes back. The explorer lists one schema (the
 * cluster) whose tables are the topics (`t:<name>`) and the consumer groups (`g:<id>`).
 */

/** The one schema a Kafka connection has (a cluster has no namespaces); fixed, so saved tabs stay valid. */
export const KAFKA_SCHEMA = 'kafka';
export const TOPIC_PREFIX = 't:';
export const GROUP_PREFIX = 'g:';
export type KafkaNodeKind = 'topic' | 'group';
export type KafkaNode = { kind: KafkaNodeKind; name: string };
export function kafkaNode(table: string): KafkaNode | null {
	if (table.startsWith(TOPIC_PREFIX)) return { kind: 'topic', name: table.slice(TOPIC_PREFIX.length) };
	if (table.startsWith(GROUP_PREFIX)) return { kind: 'group', name: table.slice(GROUP_PREFIX.length) };
	return null;
}
export const kafkaTable = (kind: KafkaNodeKind, name: string): string => `${kind === 'topic' ? TOPIC_PREFIX : GROUP_PREFIX}${name}`;
/** Explorer note of an internal topic (`__consumer_offsets`, `_schemas`, …): listed in a folder of its own. */
export const INTERNAL_NOTE = 'internal';

/** Topics Kafka and its tools keep for themselves: hidden from the main topic list. */
export const isInternalTopic = (name: string): boolean => name.startsWith('_');

export interface KafkaBrokerRow {
	nodeId: number;
	host: string;
	port: number;
	rack: string | null;
	controller: boolean;
	/** Partitions this broker leads, and replicas it holds. */
	leaders: number;
	replicas: number;
	/** Bytes on its log dirs; null when the cluster does not say (DescribeLogDirs refused). */
	bytes: number | null;
}

export interface KafkaTopicRow {
	name: string;
	internal: boolean;
	partitions: number;
	replication: number;
	/** About how many messages there are: end minus start offset, summed (compaction and transactions make it a little high). */
	messages: number;
	bytes: number | null;
	/** -1: kept forever; null: not known (no access to the configs). */
	retentionMs: number | null;
	retentionBytes: number | null;
	cleanupPolicy: string | null;
	/** Partitions whose in-sync replicas are fewer than their replicas. */
	underReplicated: number;
	/** Partitions without a leader (unreadable, unwritable). */
	offline: number;
}

export interface KafkaGroupRow {
	id: string;
	/** Stable, Empty, PreparingRebalance, CompletingRebalance, Dead, … */
	state: string;
	/** `consumer` for Kafka consumers; `connect` etc. for others (their lag means nothing). */
	protocolType: string;
	members: number;
	/** Messages behind the end of the log, summed over the partitions it has offsets for; null when unknown. */
	lag: number | null;
	topics: string[];
}

export interface KafkaPartition {
	partition: number;
	/** Broker id; -1 when there is no leader. */
	leader: number;
	replicas: number[];
	isr: number[];
	offlineReplicas: number[];
	/** Start (oldest kept) and end (next to be written) offset. */
	low: string;
	high: string;
	messages: number;
	bytes: number | null;
}

export interface KafkaConfigEntry {
	name: string;
	value: string | null;
	isDefault: boolean;
	isSensitive: boolean;
	readOnly: boolean;
}

/** A consumer group's position on one partition. `committed` null: nothing committed yet. */
export interface KafkaGroupOffset {
	topic: string;
	partition: number;
	committed: string | null;
	low: string;
	high: string;
	lag: number | null;
}

export interface KafkaTopicGroup {
	id: string;
	state: string;
	lag: number | null;
	offsets: KafkaGroupOffset[];
}

export interface KafkaTopicDetail {
	name: string;
	internal: boolean;
	partitions: KafkaPartition[];
	/** null when the user may not read the configs. */
	configs: KafkaConfigEntry[] | null;
	/** Groups with committed offsets on this topic. */
	groups: KafkaTopicGroup[];
}

export interface KafkaMember {
	memberId: string;
	clientId: string;
	host: string;
	/** What it was given: topic → partitions (empty for groups that are not plain consumers). */
	assignment: { topic: string; partitions: number[] }[];
}

export interface KafkaGroupDetail {
	id: string;
	state: string;
	protocolType: string;
	/** Assignor (range, cooperative-sticky, …). */
	protocol: string;
	members: KafkaMember[];
	offsets: KafkaGroupOffset[];
	lag: number | null;
}

/** Key or value of a message. `text` is the bytes as UTF-8 when they are text, else base64. */
export interface KafkaPayload {
	text: string;
	encoding: 'utf8' | 'base64';
	bytes: number;
	/** Cut at MESSAGE_SHOW_BYTES. */
	truncated: boolean;
	/** Confluent Schema Registry framing (magic byte 0, then the schema id): Avro, Protobuf or JSON Schema. */
	schemaId?: number;
}

export interface KafkaHeader {
	key: string;
	value: KafkaPayload | null;
}

export interface KafkaMessage {
	partition: number;
	offset: string;
	/** Epoch milliseconds. */
	timestamp: number;
	key: KafkaPayload | null;
	/** null: a tombstone (deletes the key in a compacted topic). */
	value: KafkaPayload | null;
	headers: KafkaHeader[];
}

/** Where browsing starts: the newest messages, the oldest, an offset (one partition) or a time. */
export type BrowseFrom = { from: 'latest' } | { from: 'earliest' } | { from: 'offset'; offset: string } | { from: 'timestamp'; timestamp: number };

/** Most messages one browse returns. */
export const BROWSE_MAX = 500;
/** Key, value and header bytes kept per message for display. */
export const MESSAGE_SHOW_BYTES = 64 * 1024;
export const PRODUCE_MAX_BYTES = 1024 * 1024;
/** Topic names: what Kafka allows (letters, digits, `.`, `_`, `-`; at most 249). */
export const TOPIC_NAME = /^[a-zA-Z0-9._-]{1,249}$/;

export type ResetTarget = { to: 'earliest' } | { to: 'latest' } | { to: 'timestamp'; timestamp: number };

/** One partition of an offset reset: where the group is now, and where it would be. */
export interface ResetPlanRow {
	topic: string;
	partition: number;
	current: string | null;
	target: string;
}

export type KafkaRequest =
	| { op: 'overview' }
	| { op: 'topic'; name: string }
	| { op: 'group'; id: string }
	/**
	 * Reads messages without a consumer group: plain fetch requests to the partition leaders, so no
	 * group joins and no offset is committed anywhere. `partition` null: every partition.
	 */
	| { op: 'browse'; topic: string; partition: number | null; start: BrowseFrom; limit: number }
	| { op: 'produce'; topic: string; partition: number | null; key: string | null; value: string | null; headers: { key: string; value: string }[] }
	| { op: 'createTopic'; name: string; partitions: number; replicationFactor: number; retentionMs: number | null; cleanupPolicy: 'delete' | 'compact' }
	| { op: 'deleteTopic'; name: string }
	/** What a reset would do (reads only). `topic` null: every topic the group has offsets for. */
	| { op: 'resetPlan'; group: string; topic: string | null; target: ResetTarget }
	/** Moves the group's committed offsets; refused unless the group has no members. */
	| { op: 'resetOffsets'; group: string; topic: string | null; target: ResetTarget };

export const KAFKA_OPS = ['overview', 'topic', 'group', 'browse', 'produce', 'createTopic', 'deleteTopic', 'resetPlan', 'resetOffsets'] as const satisfies readonly KafkaRequest['op'][];
/** Changes the cluster; refused on read-only connections. Browsing only reads (no group, no commit). */
export const KAFKA_WRITES: readonly KafkaRequest['op'][] = ['produce', 'createTopic', 'deleteTopic', 'resetOffsets'];

export type KafkaResponse =
	| { op: 'overview'; clusterId: string; controller: number | null; brokers: KafkaBrokerRow[]; topics: KafkaTopicRow[]; groups: KafkaGroupRow[]; groupsError: string | null }
	| { op: 'topic'; topic: KafkaTopicDetail }
	| { op: 'group'; group: KafkaGroupDetail }
	/** `scanned`: partitions read; `capped`: stopped early at the size limit. */
	| { op: 'browse'; messages: KafkaMessage[]; scanned: number; capped: boolean }
	| { op: 'produce'; partition: number; offset: string }
	| { op: 'resetPlan'; state: string; rows: ResetPlanRow[] }
	| { op: 'resetOffsets'; partitions: number }
	| { op: 'done' };
