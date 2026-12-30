import type { PlatformId } from '../../shared/platforms';
import { mysqlDriver } from './mysql';
import { ALLOYDB, COCKROACH, GREENPLUM, NEON, REDSHIFT, SUPABASE, TIMESCALE, YUGABYTE, pgDriver, postgresDriver } from './postgres';
import { libsqlDriver } from './libsql';
import { CRATEDB, MATERIALIZE, PARADEDB, QUESTDB, RISINGWAVE } from './pgCompatible';
import { sqliteDriver } from './sqlite';
import { sqlserverDriver } from './sqlserver';
import type { Driver } from './types';
import { clickhouseDriver } from './clickhouse';
import { duckdbDriver, motherduckDriver } from './duckdb';
import { oracleDriver } from './oracle';
import { snowflakeDriver } from './snowflake';
import { bigqueryDriver } from './bigquery';
import { databricksDriver } from './databricks';
import { prestoDriver, trinoDriver } from './trino';
import { athenaDriver } from './athena';
import { mongodbDriver } from './mongodb';
import { redisDriver } from './redis';
import { cassandraDriver } from './cassandra';
import { dynamodbDriver } from './dynamodb';
import { couchbaseDriver } from './couchbase';
import { cosmosDriver } from './cosmosdb';
import { firestoreDriver } from './firestore';
import { neo4jDriver } from './neo4j';
import { rabbitmqDriver } from './rabbitmq';
import { opensearchDriver } from './opensearch';
import { meilisearchDriver } from './meilisearch';
import { typesenseDriver } from './typesense';
import { couchdbDriver } from './couchdb';
import { solrDriver } from './solr';
import { influxdbDriver } from './influxdb';
import { prometheusDriver } from './prometheus';
import { lokiDriver } from './loki';
import { kafkaDriver } from './kafka';
import { natsDriver } from './nats';
import { memcachedDriver } from './memcached';
import { etcdDriver } from './etcd';
import { consulDriver } from './consul';
import { sqsDriver } from './sqs';
import { pubsubDriver } from './pubsub';
import { servicebusDriver } from './servicebus';
import { kinesisDriver } from './kinesis';
import { hazelcastDriver } from './hazelcast';
import { igniteDriver } from './ignite';
import { qdrantDriver } from './vector/qdrant';
import { weaviateDriver } from './vector/weaviate';
import { milvusDriver } from './vector/milvus';
import { chromaDriver } from './vector/chroma';
import { spannerDriver } from './spanner';
import { bigtableDriver } from './bigtable';
import { azureBlobDriver, ftpDriver, gcsDriver, minioDriver, s3Driver, sftpDriver, webdavDriver } from '../objectStorage/driver';

/** One driver per platform in shared/platforms; a new platform fails to type-check until it has one. */
export const DRIVERS: Record<PlatformId, Driver> = {
	postgres: postgresDriver,
	mysql: mysqlDriver,
	sqlserver: sqlserverDriver,
	sqlite: sqliteDriver,
	cockroachdb: pgDriver(COCKROACH),
	redshift: pgDriver(REDSHIFT),
	timescaledb: pgDriver(TIMESCALE),
	yugabytedb: pgDriver(YUGABYTE),
	alloydb: pgDriver(ALLOYDB),
	neon: pgDriver(NEON),
	supabase: pgDriver(SUPABASE),
	questdb: pgDriver(QUESTDB),
	cratedb: pgDriver(CRATEDB),
	materialize: pgDriver(MATERIALIZE),
	risingwave: pgDriver(RISINGWAVE),
	paradedb: pgDriver(PARADEDB),
	// StarRocks, Doris, Vitess: the MySQL driver with their own catalogs (see mysqlCompatible).
	starrocks: mysqlDriver,
	doris: mysqlDriver,
	vitess: mysqlDriver,
	tidb: mysqlDriver,
	planetscale: mysqlDriver,
	singlestore: mysqlDriver,
	valkey: redisDriver,
	dragonfly: redisDriver,
	memcached: memcachedDriver,
	etcd: etcdDriver,
	consul: consulDriver,
	scylladb: cassandraDriver,
	libsql: libsqlDriver,
	greenplum: pgDriver(GREENPLUM),
	clickhouse: clickhouseDriver,
	duckdb: duckdbDriver,
	motherduck: motherduckDriver,
	oracle: oracleDriver,
	snowflake: snowflakeDriver,
	bigquery: bigqueryDriver,
	databricks: databricksDriver,
	trino: trinoDriver,
	presto: prestoDriver,
	athena: athenaDriver,
	mongodb: mongodbDriver,
	documentdb: mongodbDriver,
	redis: redisDriver,
	bullmq: redisDriver,
	cassandra: cassandraDriver,
	dynamodb: dynamodbDriver,
	couchbase: couchbaseDriver,
	cosmosdb: cosmosDriver,
	firestore: firestoreDriver,
	neo4j: neo4jDriver,
	memgraph: neo4jDriver,
	rabbitmq: rabbitmqDriver,
	opensearch: opensearchDriver,
	elasticsearch: opensearchDriver,
	meilisearch: meilisearchDriver,
	typesense: typesenseDriver,
	couchdb: couchdbDriver,
	solr: solrDriver,
	influxdb: influxdbDriver,
	prometheus: prometheusDriver,
	loki: lokiDriver,
	kafka: kafkaDriver,
	redpanda: kafkaDriver,
	confluent: kafkaDriver,
	eventhubs: kafkaDriver,
	nats: natsDriver,
	sqs: sqsDriver,
	pubsub: pubsubDriver,
	servicebus: servicebusDriver,
	kinesis: kinesisDriver,
	hazelcast: hazelcastDriver,
	ignite: igniteDriver,
	qdrant: qdrantDriver,
	weaviate: weaviateDriver,
	milvus: milvusDriver,
	chroma: chromaDriver,
	spanner: spannerDriver,
	bigtable: bigtableDriver,
	s3: s3Driver,
	minio: minioDriver,
	gcs: gcsDriver,
	azureblob: azureBlobDriver,
	sftp: sftpDriver,
	ftp: ftpDriver,
	webdav: webdavDriver,
};

export type { Driver, DriverSession, Endpoint } from './types';
