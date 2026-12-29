import type { PlatformId } from '../../shared/platforms';
import { mysqlDriver } from './mysql';
import { ALLOYDB, COCKROACH, GREENPLUM, NEON, REDSHIFT, SUPABASE, TIMESCALE, YUGABYTE, pgDriver, postgresDriver } from './postgres';
import { libsqlDriver } from './libsql';
import { sqliteDriver } from './sqlite';
import { sqlserverDriver } from './sqlserver';
import type { Driver } from './types';
import { clickhouseDriver } from './clickhouse';
import { duckdbDriver } from './duckdb';
import { oracleDriver } from './oracle';
import { snowflakeDriver } from './snowflake';
import { bigqueryDriver } from './bigquery';
import { databricksDriver } from './databricks';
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
import { influxdbDriver } from './influxdb';
import { prometheusDriver } from './prometheus';
import { kafkaDriver } from './kafka';
import { natsDriver } from './nats';
import { sqsDriver } from './sqs';
import { pubsubDriver } from './pubsub';
import { servicebusDriver } from './servicebus';
import { azureBlobDriver, gcsDriver, minioDriver, s3Driver } from '../objectStorage/driver';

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
	tidb: mysqlDriver,
	planetscale: mysqlDriver,
	singlestore: mysqlDriver,
	valkey: redisDriver,
	dragonfly: redisDriver,
	scylladb: cassandraDriver,
	libsql: libsqlDriver,
	greenplum: pgDriver(GREENPLUM),
	clickhouse: clickhouseDriver,
	duckdb: duckdbDriver,
	oracle: oracleDriver,
	snowflake: snowflakeDriver,
	bigquery: bigqueryDriver,
	databricks: databricksDriver,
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
	influxdb: influxdbDriver,
	prometheus: prometheusDriver,
	kafka: kafkaDriver,
	nats: natsDriver,
	sqs: sqsDriver,
	pubsub: pubsubDriver,
	servicebus: servicebusDriver,
	s3: s3Driver,
	minio: minioDriver,
	gcs: gcsDriver,
	azureblob: azureBlobDriver,
};

export type { Driver, DriverSession, Endpoint } from './types';
