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
import { athena, presto, trino } from './trino';
import { mongodb } from './mongodb';
import { documentdb } from './documentdb';
import { redis } from './redis';
import { bullmq } from './bullmq';
import { rabbitmq } from './rabbitmq';
import { kafka } from './kafka';
import { nats } from './nats';
import { kinesis, pubsub, servicebus, sqs } from './cloudQueues';
import { cassandra } from './cassandra';
import { dynamodb } from './dynamodb';
import { couchbase } from './couchbase';
import { cosmosdb } from './cosmosdb';
import { firestore } from './firestore';
import { memgraph, neo4j } from './neo4j';
import { elasticsearch, opensearch } from './opensearch';
import { couchdb, meilisearch, solr, typesense } from './searchEngines';
import { influxdb } from './influxdb';
import { prometheus } from './prometheus';
import { loki } from './loki';
import { azureblob, ftp, gcs, minio, s3, sftp, webdav } from './objectStorage';
import { timescaledb } from './timescaledb';
import { yugabytedb } from './yugabytedb';
import { alloydb } from './alloydb';
import { neon } from './neon';
import { supabase } from './supabase';
import { tidb } from './tidb';
import { planetscale } from './planetscale';
import { singlestore } from './singlestore';
import { valkey } from './valkey';
import { memcached } from './memcached';
import { etcd } from './etcd';
import { consul } from './consul';
import { dragonfly } from './dragonfly';
import { scylladb } from './scylladb';
import { libsql } from './libsql';
import { hazelcast } from './hazelcast';
import { ignite } from './ignite';
import { chroma, milvus, qdrant, weaviate } from './vector';
import { spanner } from './spanner';
import { bigtable } from './bigtable';
import { cratedb, materialize, paradedb, questdb, risingwave } from './pgCompatible';
import { doris, starrocks, vitess } from './mysqlCompatible';
import { confluent, eventhubs, redpanda } from './kafkaCompatible';
import { motherduck } from './motherduck';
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
	paradedb,
	questdb,
	cratedb,
	materialize,
	risingwave,
	mysql,
	tidb,
	planetscale,
	singlestore,
	vitess,
	starrocks,
	doris,
	sqlserver,
	oracle,
	sqlite,
	libsql,
	duckdb,
	motherduck,
	clickhouse,
	snowflake,
	bigquery,
	databricks,
	trino,
	presto,
	athena,
	redshift,
	cockroachdb,
	spanner,
	greenplum,
	mongodb,
	documentdb,
	redis,
	valkey,
	dragonfly,
	memcached,
	etcd,
	consul,
	bullmq,
	rabbitmq,
	kafka,
	redpanda,
	confluent,
	eventhubs,
	nats,
	sqs,
	pubsub,
	servicebus,
	kinesis,
	cassandra,
	scylladb,
	hazelcast,
	ignite,
	bigtable,
	dynamodb,
	couchbase,
	cosmosdb,
	firestore,
	neo4j,
	memgraph,
	opensearch,
	elasticsearch,
	meilisearch,
	typesense,
	solr,
	couchdb,
	qdrant,
	weaviate,
	milvus,
	chroma,
	influxdb,
	prometheus,
	loki,
	s3,
	minio,
	gcs,
	azureblob,
	sftp,
	ftp,
	webdav,
] as const satisfies readonly PlatformDefinition[];

export type PlatformId = (typeof PLATFORMS)[number]['id'];

/** How the platform picker groups them (i18n: connectionDialog.platformGroups.<group>), in this order. */
export const PLATFORM_GROUPS = {
	relational: ['postgres', 'timescaledb', 'yugabytedb', 'alloydb', 'neon', 'supabase', 'paradedb', 'mysql', 'tidb', 'planetscale', 'singlestore', 'vitess', 'sqlserver', 'oracle', 'sqlite', 'libsql', 'cockroachdb', 'spanner'],
	analytics: ['duckdb', 'motherduck', 'clickhouse', 'starrocks', 'doris', 'cratedb', 'materialize', 'risingwave', 'snowflake', 'bigquery', 'databricks', 'trino', 'presto', 'athena', 'redshift', 'greenplum'],
	document: ['mongodb', 'documentdb', 'couchbase', 'cosmosdb', 'firestore', 'couchdb'],
	graph: ['neo4j', 'memgraph'],
	keyValue: ['redis', 'valkey', 'dragonfly', 'memcached', 'etcd', 'consul', 'dynamodb', 'cassandra', 'scylladb', 'hazelcast', 'ignite', 'bigtable'],
	queues: ['bullmq', 'rabbitmq', 'kafka', 'redpanda', 'confluent', 'eventhubs', 'nats', 'sqs', 'pubsub', 'servicebus', 'kinesis'],
	search: ['opensearch', 'elasticsearch', 'meilisearch', 'typesense', 'solr'],
	vector: ['qdrant', 'weaviate', 'milvus', 'chroma'],
	timeSeries: ['influxdb', 'prometheus', 'loki', 'questdb'],
	storage: ['s3', 'minio', 'gcs', 'azureblob', 'sftp', 'ftp', 'webdav'],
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
	trino: 'standard',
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
	loki: 'standard',
	kafka: 'standard',
	cloudqueue: 'standard',
	nats: 'standard',
	kvstore: 'standard',
	hazelcast: 'standard',
	ignite: 'standard',
	vector: 'standard',
	rest: 'standard',
	bigtable: 'standard',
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
	trino: 'trino',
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
	loki: 'sql',
	kafka: 'sql',
	cloudqueue: 'sql',
	nats: 'sql',
	kvstore: 'sql',
	hazelcast: 'sql',
	ignite: 'sql',
	vector: 'sql',
	rest: 'sql',
	bigtable: 'sql',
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
	dialectOf(id) !== 'kvstore' &&
	dialectOf(id) !== 'cypher' &&
	dialectOf(id) !== 'firestore' &&
	dialectOf(id) !== 'vector' &&
	dialectOf(id) !== 'bigtable' &&
	!isTimeSeries(id);
/** Qdrant, Weaviate, Milvus, Chroma: collections as tables, a console of HTTP requests (see shared/vectorRequests). */
export const isVectorDb = (id: PlatformId): boolean => dialectOf(id) === 'vector';
/**
 * A console of HTTP requests (a method and a path, a JSON body below) besides SQL: OpenSearch and
 * Elasticsearch, and the `rest` platforms (Meilisearch, Typesense, Solr, CouchDB) whose SQL is a small
 * select / delete / drop over one table (see shared/restRequests).
 */
export const isRestConsole = (id: PlatformId): boolean => dialectOf(id) === 'opensearch' || dialectOf(id) === 'rest';
/** InfluxDB and Prometheus: queries with a time range (see shared/timeseries), usable in Views. */
export const isTimeSeries = (id: PlatformId): boolean => dialectOf(id) === 'influxdb' || dialectOf(id) === 'prometheus' || dialectOf(id) === 'loki';
/** Object storage (S3, GCS, Azure Blob) and file servers: buckets in the explorer, opened in the bucket browser. */
export const isObjectStorage = (id: PlatformId): boolean => dialectOf(id) === 'storage';
/** SFTP, FTP, WebDAV: real folders, the start folder as the one bucket, no signed links. */
export const isFileServer = (id: PlatformId): boolean => id === 'sftp' || id === 'ftp' || id === 'webdav';
/** RabbitMQ: queues and exchanges, worked with on their own pages. */
export const isBroker = (id: PlatformId): boolean => dialectOf(id) === 'broker';
/** Kafka: topics and consumer groups, worked with in the Kafka dashboard. */
export const isKafka = (id: PlatformId): boolean => dialectOf(id) === 'kafka';
/** NATS: core subjects, and JetStream streams, key/value buckets and object stores, worked with in the NATS dashboard. */
export const isNats = (id: PlatformId): boolean => dialectOf(id) === 'nats';
/** Memcached, etcd, Consul: keys in the key/value browser (see shared/kvStore). Only Memcached has a console. */
export const isKvStore = (id: PlatformId): boolean => dialectOf(id) === 'kvstore';
/** SQS, Pub/Sub and Service Bus: queues, topics and subscriptions, worked with in the cloud queue dashboard. */
export const isCloudQueue = (id: PlatformId): boolean => dialectOf(id) === 'cloudqueue';
/**
 * Whether the connection has the query side: consoles, SQL files, virtual views and database objects.
 * A BullMQ connection is its queues only (they are worked with in the queue view, not by commands).
 */
export const hasQueries = (id: PlatformId): boolean =>
	id !== 'bullmq' && dialectOf(id) !== 'storage' && dialectOf(id) !== 'broker' && dialectOf(id) !== 'kafka' && dialectOf(id) !== 'cloudqueue' && dialectOf(id) !== 'nats' && dialectOf(id) !== 'bigtable' && id !== 'etcd' && id !== 'consul';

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
		case 'rest':
			return { label: getPlatform(id).label, extensions: ['http', 'sql', 'txt'] };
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
		case 'loki':
			return { label: 'LogQL', extensions: ['logql', 'txt'] };
		case 'kvstore':
			return { label: 'Memcached', extensions: ['memcached', 'txt'] };
		case 'vector':
			return { label: 'HTTP', extensions: ['http', 'txt', 'graphql'] };
		default:
			return { label: 'SQL', extensions: ['sql'] };
	}
}

export const isServerPlatform = (p: PlatformDefinition): p is ServerPlatform => p.kind === 'server';
export const isFilePlatform = (p: PlatformDefinition): p is FilePlatform => p.kind === 'file';

/** Secret extra fields (ExtraField.secret) a connection keeps in the vault: those its platform has and its login shows. */
export function secretFieldsOf(connection: { engine: PlatformId; auth: string; cloud?: unknown }): string[] {
	const p = byId.get(connection.engine);
	if (!p || !isServerPlatform(p) || connection.cloud) return [];
	return (p.form?.extraFields ?? []).filter(f => f.secret && (!f.auth || (f.auth as readonly string[]).includes(connection.auth))).map(f => f.param);
}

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
