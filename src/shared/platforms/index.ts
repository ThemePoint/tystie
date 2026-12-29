import { mysql } from './mysql';
import { postgres } from './postgres';
import { sqlite } from './sqlite';
import { sqlserver } from './sqlserver';
import { cockroachdb } from './cockroachdb';
import { greenplum } from './greenplum';
import { redshift } from './redshift';
import { clickhouse } from './clickhouse';
import { duckdb } from './duckdb';
import { oracle } from './oracle';
import { snowflake } from './snowflake';
import { bigquery } from './bigquery';
import { databricks } from './databricks';
import { mongodb } from './mongodb';
import { documentdb } from './documentdb';
import { redis } from './redis';
import { bullmq } from './bullmq';
import { rabbitmq } from './rabbitmq';
import { kafka } from './kafka';
import { nats } from './nats';
import { pubsub, servicebus, sqs } from './cloudQueues';
import { cassandra } from './cassandra';
import { dynamodb } from './dynamodb';
import { couchbase } from './couchbase';
import { cosmosdb } from './cosmosdb';
import { firestore } from './firestore';
import { memgraph, neo4j } from './neo4j';
import { elasticsearch, opensearch } from './opensearch';
import { influxdb } from './influxdb';
import { prometheus } from './prometheus';
import { azureblob, gcs, minio, s3 } from './objectStorage';
import { timescaledb } from './timescaledb';
import { yugabytedb } from './yugabytedb';
import { alloydb } from './alloydb';
import { neon } from './neon';
import { supabase } from './supabase';
import { tidb } from './tidb';
import { planetscale } from './planetscale';
import { singlestore } from './singlestore';
import { valkey } from './valkey';
import { dragonfly } from './dragonfly';
import { scylladb } from './scylladb';
import { libsql } from './libsql';
import type { FilePlatform, FormatterLanguage, HighlightDialect, PlatformDefinition, ServerPlatform, SqlDialect, Transport } from './types';

export * from './types';
export * from './cloud';

/**
 * Every supported database platform. To add one, create a definition file next to this one and list
 * it here; storage validation, the connection dialog, URL parsing, the file picker and the icons all
 * read from this registry. Order = order in the platform picker.
 */
export const PLATFORMS = [
	postgres,
	timescaledb,
	yugabytedb,
	alloydb,
	neon,
	supabase,
	mysql,
	tidb,
	planetscale,
	singlestore,
	sqlserver,
	oracle,
	sqlite,
	libsql,
	duckdb,
	clickhouse,
	snowflake,
	bigquery,
	databricks,
	redshift,
	cockroachdb,
	greenplum,
	mongodb,
	documentdb,
	redis,
	valkey,
	dragonfly,
	bullmq,
	rabbitmq,
	kafka,
	nats,
	sqs,
	pubsub,
	servicebus,
	cassandra,
	scylladb,
	dynamodb,
	couchbase,
	cosmosdb,
	firestore,
	neo4j,
	memgraph,
	opensearch,
	elasticsearch,
	influxdb,
	prometheus,
	s3,
	minio,
	gcs,
	azureblob,
] as const satisfies readonly PlatformDefinition[];

export type PlatformId = (typeof PLATFORMS)[number]['id'];

/** How the platform picker groups them (i18n: connectionDialog.platformGroups.<group>), in this order. */
export const PLATFORM_GROUPS = {
	relational: ['postgres', 'timescaledb', 'yugabytedb', 'alloydb', 'neon', 'supabase', 'mysql', 'tidb', 'planetscale', 'singlestore', 'sqlserver', 'oracle', 'sqlite', 'libsql', 'cockroachdb'],
	analytics: ['duckdb', 'clickhouse', 'snowflake', 'bigquery', 'databricks', 'redshift', 'greenplum'],
	document: ['mongodb', 'documentdb', 'couchbase', 'cosmosdb', 'firestore'],
	graph: ['neo4j', 'memgraph'],
	keyValue: ['redis', 'valkey', 'dragonfly', 'dynamodb', 'cassandra', 'scylladb'],
	queues: ['bullmq', 'rabbitmq', 'kafka', 'nats', 'sqs', 'pubsub', 'servicebus'],
	search: ['opensearch', 'elasticsearch'],
	timeSeries: ['influxdb', 'prometheus'],
	storage: ['s3', 'minio', 'gcs', 'azureblob'],
} as const satisfies Record<string, readonly PlatformId[]>;
export type PlatformGroup = keyof typeof PLATFORM_GROUPS;
export type ServerPlatformId = Extract<(typeof PLATFORMS)[number], { kind: 'server' }>['id'];

export const PLATFORM_IDS = PLATFORMS.map(p => p.id) as [PlatformId, ...PlatformId[]];

const byId = new Map<string, PlatformDefinition>(PLATFORMS.map(p => [p.id, p]));

export function getPlatform(id: PlatformId): PlatformDefinition {
	const platform = byId.get(id);
	if (!platform) throw new Error(`Unknown platform ${id}`);
	return platform;
}

/** The SQL dialect of a platform (see SqlDialect). */
export const dialectOf = (id: PlatformId): SqlDialect => getPlatform(id).dialect;

/**
 * The platform whose features apply: the base for the same server under another name (TimescaleDB,
 * Neon, Valkey: PostgreSQL, Redis), else the platform itself (TiDB, YugabyteDB opt in per feature).
 */
export const baseOf = (id: PlatformId): PlatformId => {
	const p = getPlatform(id);
	return p.sameServer && p.variantOf ? p.variantOf : id;
};

const HIGHLIGHT: Record<SqlDialect, HighlightDialect> = {
	postgres: 'postgresql',
	mysql: 'mysql',
	sqlserver: 'mssql',
	sqlite: 'sqlite',
	clickhouse: 'standard',
	duckdb: 'postgresql',
	oracle: 'plsql',
	snowflake: 'standard',
	bigquery: 'standard',
	databricks: 'mysql',
	mongodb: 'standard',
	redis: 'standard',
	cassandra: 'cassandra',
	dynamodb: 'standard',
	couchbase: 'standard',
	cosmos: 'standard',
	firestore: 'standard',
	cypher: 'standard',
	storage: 'standard',
	broker: 'standard',
	opensearch: 'standard',
	influxdb: 'standard',
	prometheus: 'standard',
	kafka: 'standard',
	cloudqueue: 'standard',
	nats: 'standard',
};
const FORMATTER: Record<SqlDialect, FormatterLanguage> = {
	postgres: 'postgresql',
	mysql: 'mysql',
	sqlserver: 'transactsql',
	sqlite: 'sqlite',
	clickhouse: 'clickhouse',
	duckdb: 'duckdb',
	oracle: 'plsql',
	snowflake: 'snowflake',
	bigquery: 'bigquery',
	databricks: 'spark',
	mongodb: 'sql',
	redis: 'sql',
	cassandra: 'sql',
	dynamodb: 'sql',
	couchbase: 'n1ql',
	cosmos: 'sql',
	firestore: 'sql',
	cypher: 'sql',
	storage: 'sql',
	broker: 'sql',
	opensearch: 'sql',
	influxdb: 'sql',
	prometheus: 'sql',
	kafka: 'sql',
	cloudqueue: 'sql',
	nats: 'sql',
};
export const highlightOf = (id: PlatformId): HighlightDialect => getPlatform(id).highlight ?? HIGHLIGHT[dialectOf(id)];
export const formatterOf = (id: PlatformId): FormatterLanguage => getPlatform(id).formatter ?? FORMATTER[dialectOf(id)];

/** Platforms queried with SQL; the others (MongoDB, Redis) have their own console language and table reads. */
export const isSqlPlatform = (id: PlatformId): boolean =>
	dialectOf(id) !== 'mongodb' &&
	dialectOf(id) !== 'redis' &&
	dialectOf(id) !== 'storage' &&
	dialectOf(id) !== 'broker' &&
	dialectOf(id) !== 'kafka' &&
	dialectOf(id) !== 'cloudqueue' &&
	dialectOf(id) !== 'nats' &&
	dialectOf(id) !== 'cypher' &&
	dialectOf(id) !== 'firestore' &&
	!isTimeSeries(id);
/** InfluxDB and Prometheus: queries with a time range (see shared/timeseries), usable in Views. */
export const isTimeSeries = (id: PlatformId): boolean => dialectOf(id) === 'influxdb' || dialectOf(id) === 'prometheus';
/** Object storage (S3, GCS, Azure Blob): buckets in the explorer, opened in the bucket browser. */
export const isObjectStorage = (id: PlatformId): boolean => dialectOf(id) === 'storage';
/** RabbitMQ: queues and exchanges, worked with on their own pages. */
export const isBroker = (id: PlatformId): boolean => dialectOf(id) === 'broker';
/** Kafka: topics and consumer groups, worked with in the Kafka dashboard. */
export const isKafka = (id: PlatformId): boolean => dialectOf(id) === 'kafka';
/** NATS: core subjects, and JetStream streams, key/value buckets and object stores, worked with in the NATS dashboard. */
export const isNats = (id: PlatformId): boolean => dialectOf(id) === 'nats';
/** SQS, Pub/Sub and Service Bus: queues, topics and subscriptions, worked with in the cloud queue dashboard. */
export const isCloudQueue = (id: PlatformId): boolean => dialectOf(id) === 'cloudqueue';
/**
 * Whether the connection has the query side: consoles, SQL files, virtual views and database objects.
 * A BullMQ connection is its queues only (they are worked with in the queue view, not by commands).
 */
export const hasQueries = (id: PlatformId): boolean => id !== 'bullmq' && dialectOf(id) !== 'storage' && dialectOf(id) !== 'broker' && dialectOf(id) !== 'kafka' && dialectOf(id) !== 'cloudqueue' && dialectOf(id) !== 'nats';

/** What a query file is called and ends in, per query language (for the open and save dialogs). */
export function queryFileType(id: PlatformId): { label: string; extensions: string[] } {
	switch (dialectOf(id)) {
		case 'mongodb':
			return { label: 'mongosh', extensions: ['js', 'mongodb'] };
		case 'redis':
			return { label: 'Redis', extensions: ['redis', 'txt'] };
		case 'cassandra':
			return { label: 'CQL', extensions: ['cql'] };
		case 'dynamodb':
			return { label: 'PartiQL', extensions: ['partiql', 'sql'] };
		case 'opensearch':
			return { label: 'OpenSearch', extensions: ['http', 'sql', 'txt'] };
		case 'couchbase':
			return { label: 'SQL++', extensions: ['sqlpp', 'n1ql', 'sql'] };
		case 'cosmos':
			return { label: 'Cosmos DB SQL', extensions: ['sql', 'cosmos'] };
		case 'firestore':
			return { label: 'Firestore', extensions: ['js', 'firestore'] };
		case 'cypher':
			return { label: 'Cypher', extensions: ['cypher', 'cyp'] };
		case 'influxdb':
			return { label: 'InfluxDB', extensions: ['flux', 'influxql', 'sql', 'lp', 'txt'] };
		case 'prometheus':
			return { label: 'PromQL', extensions: ['promql', 'txt'] };
		default:
			return { label: 'SQL', extensions: ['sql'] };
	}
}

export const isServerPlatform = (p: PlatformDefinition): p is ServerPlatform => p.kind === 'server';
export const isFilePlatform = (p: PlatformDefinition): p is FilePlatform => p.kind === 'file';

/** Transports a platform offers; empty for file databases. */
export function transportsOf(p: PlatformDefinition): Transport[] {
	if (!isServerPlatform(p)) return [];
	return p.cloudProviders.length > 0 ? ['host', 'cloud'] : ['host'];
}

/** The server platform a URL scheme (`postgresql`, `mssql`, …) belongs to. */
export function platformForScheme(scheme: string): (ServerPlatform & { id: ServerPlatformId }) | undefined {
	const lower = scheme.toLowerCase();
	return PLATFORMS.find((p): p is Extract<(typeof PLATFORMS)[number], { kind: 'server' }> => p.kind === 'server' && (p.url.schemes as readonly string[]).includes(lower));
}
