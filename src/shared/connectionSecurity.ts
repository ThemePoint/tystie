import type { TlsMode, TlsSettings } from './ipc';
import { getPlatform, type PlatformId } from './platforms';

/**
 * What the SSL/TLS settings and the SSH tunnel of a connection can do per platform. The connection
 * dialog disables what a platform can not do (with the reason), main maps the settings to the driver.
 */

/** What a platform does without own TLS settings (and without TLS options in its URL). */
export type TlsDefault = 'off' | 'prefer' | 'verify' | 'auto';

export interface TlsSupport {
	/** Modes the driver can do, in TLS_MODES order. */
	modes: readonly TlsMode[];
	default: TlsDefault;
	/** A CA file to check the server's certificate against. */
	ca: boolean;
	/** Client certificate and key (with an optional key password). */
	clientCert: boolean;
	/** Why there is no client certificate (i18n key under connectionDialog.tls.why). */
	noClientCertWhy?: 'sqlserver' | 'couchbase';
}

/** No SSL/TLS settings: i18n key under connectionDialog.tls.why. */
export type TlsUnsupported = { why: 'httpsApi' | 'oracle' | 'file' | 'ssh' };

const ALL: readonly TlsMode[] = ['disable', 'prefer', 'require', 'verify-ca', 'verify-full'];
const NO_PREFER: readonly TlsMode[] = ['disable', 'require', 'verify-ca', 'verify-full'];
const NO_VERIFY_CA: readonly TlsMode[] = ['disable', 'require', 'verify-full'];

const full = (dflt: TlsDefault, modes: readonly TlsMode[] = NO_PREFER): TlsSupport => ({ modes, default: dflt, ca: true, clientCert: true });

const TLS: Partial<Record<PlatformId, TlsSupport>> = {
	postgres: full('off', ALL),
	cockroachdb: full('off', ALL),
	greenplum: full('off', ALL),
	redshift: full('off', ALL),
	timescaledb: full('off', ALL),
	yugabytedb: full('off', ALL),
	// On PostgreSQL's protocol: TLS as the server is set up (QuestDB's open source build has none).
	questdb: full('off', ALL),
	cratedb: full('off', ALL),
	risingwave: full('off', ALL),
	paradedb: full('off', ALL),
	// Materialize Cloud only takes TLS, a self-hosted one usually none: TLS if the server offers it.
	materialize: full('prefer', ALL),
	// Hosted PostgreSQL: TLS unless switched off. AlloyDB's certificates come from the cluster's own CA.
	alloydb: full('prefer', ALL),
	neon: full('verify', ALL),
	supabase: full('verify', ALL),
	// TiDB Cloud (*.tidbcloud.com): verified TLS. A self-hosted TiDB: none.
	tidb: full('auto', ALL),
	planetscale: full('verify', ALL),
	// SingleStore Cloud (*.svc.singlestore.com): verified TLS. Self-hosted: TLS if the server offers it.
	singlestore: full('auto', ALL),
	valkey: full('off'),
	dragonfly: full('off'),
	scylladb: full('off'),
	// HTTPS to Turso; a local sqld speaks plain HTTP (switch TLS off).
	libsql: { modes: ['disable', 'require', 'verify-ca', 'verify-full'], default: 'verify', ca: true, clientCert: true },
	mysql: full('prefer', ALL),
	// On MySQL's protocol, like MySQL: TLS if the server offers it.
	starrocks: full('prefer', ALL),
	doris: full('prefer', ALL),
	vitess: full('prefer', ALL),
	// tedious checks the host name whenever it checks the certificate, and SQL Server has no certificate logins.
	sqlserver: { modes: NO_VERIFY_CA, default: 'verify', ca: true, clientCert: false, noClientCertWhy: 'sqlserver' },
	mongodb: full('off'),
	documentdb: full('verify'),
	redis: full('off'),
	bullmq: full('off'),
	rabbitmq: full('auto'),
	kafka: full('auto'),
	// Redpanda Cloud (*.redpanda.com): TLS. Self-hosted: none unless set.
	redpanda: full('auto'),
	// Only TLS in the cloud (off: a local stand-in). Neither takes client certificates.
	eventhubs: { modes: NO_PREFER, default: 'verify', ca: true, clientCert: false },
	confluent: { modes: NO_PREFER, default: 'verify', ca: true, clientCert: false },
	nats: full('auto'),
	// Memcached: TLS from 1.5.13 on, when the server was built with it. etcd and Consul: HTTPS when the settings or port 443 say so.
	memcached: full('off'),
	etcd: full('auto'),
	consul: full('auto'),
	opensearch: full('auto'),
	// Vector databases over HTTP(S): HTTPS for their clouds and port 443, else as set.
	qdrant: full('auto'),
	weaviate: full('auto'),
	milvus: full('auto'),
	chroma: full('auto'),
	elasticsearch: full('auto'),
	// HTTPS when the settings or port 443 say so (Typesense Cloud: *.typesense.net).
	meilisearch: full('auto'),
	typesense: full('auto'),
	solr: full('auto'),
	couchdb: full('auto'),
	influxdb: full('auto'),
	prometheus: full('auto'),
	loki: full('auto'),
	// HTTPS when the settings or port 443 say so (Starburst Galaxy: always).
	trino: full('auto'),
	presto: full('auto'),
	clickhouse: full('off'),
	cassandra: full('off'),
	// Node TLS options (see drivers/tls): Hazelcast Enterprise and Ignite's client connector.
	hazelcast: full('off'),
	ignite: full('off'),
	// The Couchbase SDK takes a trust store and a switch to skip the check, nothing finer.
	couchbase: { modes: NO_VERIFY_CA, default: 'off', ca: true, clientCert: false, noClientCertWhy: 'couchbase' },
	// Bolt: `+ssc` encrypts, `+s` checks the certificate (against the CA file when one is given).
	neo4j: { modes: NO_VERIFY_CA, default: 'off', ca: true, clientCert: false },
	memgraph: { modes: NO_VERIFY_CA, default: 'off', ca: true, clientCert: false },
	// HTTPS to the account. Off: the emulator over plain HTTP. Unchecked only on this machine (the emulator's own certificate).
	cosmosdb: { modes: NO_VERIFY_CA, default: 'verify', ca: true, clientCert: false },
	// Off: plain FTP. On: explicit TLS (AUTH TLS), implicit on port 990.
	ftp: full('off'),
	// HTTPS when the settings or port 443 say so.
	webdav: full('auto'),
};

export function tlsSupport(engine: PlatformId): TlsSupport | TlsUnsupported {
	const support = TLS[engine];
	if (support) return support;
	if (getPlatform(engine).kind === 'file') return { why: 'file' };
	// Encrypted by SSH itself.
	if (engine === 'sftp') return { why: 'ssh' };
	return { why: engine === 'oracle' ? 'oracle' : 'httpsApi' };
}

export const isTlsSupported = (s: TlsSupport | TlsUnsupported): s is TlsSupport => 'modes' in s;

/** No SSH tunnel: i18n key under connectionDialog.ssh.why. */
export type SshUnsupported = 'httpsApi' | 'kafka' | 'couchbase' | 'ftp';

/** Why a platform can not be reached through an SSH tunnel; null: it can. */
export function sshUnsupported(engine: PlatformId): SshUnsupported | null {
	// Kafka and the products on its protocol (Redpanda, Event Hubs, Confluent).
	if (getPlatform(engine).dialect === 'kafka') return 'kafka';
	if (engine === 'couchbase') return 'couchbase';
	// Every FTP transfer opens a data connection of its own, to a port the server picks.
	if (engine === 'ftp') return 'ftp';
	if (['motherduck', 'snowflake', 'bigquery', 'databricks', 'athena', 'dynamodb', 's3', 'minio', 'gcs', 'azureblob', 'sqs', 'kinesis', 'pubsub', 'servicebus', 'cosmosdb', 'firestore', 'bigtable', 'spanner'].includes(engine)) return 'httpsApi';
	return null;
}

// ---- TLS options in the URL (before connections had their own settings) ----

const truthy = (v: string | undefined): boolean => /^(1|true|yes|on)$/i.test(v ?? '');
const falsy = (v: string | undefined): boolean => /^(0|false|no|off)$/i.test(v ?? '');

/** The URL parameters that set TLS on a platform; dropped once the connection has own settings. */
export function legacyTlsParams(engine: PlatformId): string[] {
	switch (getPlatform(engine).dialect) {
		case 'postgres':
			return ['sslmode', 'sslrootcert', 'sslcert', 'sslkey'];
		case 'mysql':
			return ['sslMode', 'ssl', 'useSSL'];
		case 'sqlserver':
			return ['encrypt', 'trustServerCertificate'];
		case 'mongodb':
			return ['tls', 'ssl', 'tlsAllowInvalidCertificates', 'tlsAllowInvalidHostnames', 'tlsInsecure', 'tlsCAFile', 'tlsCertificateKeyFile', 'tlsCertificateKeyFilePassword'];
		case 'clickhouse':
			return ['secure'];
		case 'redis':
		case 'cassandra':
		case 'couchbase':
			return ['tls', 'ssl'];
		case 'broker':
		case 'kafka':
		case 'opensearch':
		case 'cypher':
			return ['tls', 'ssl', 'tlsInsecure', 'tlsCaFile'];
		default:
			return [];
	}
}

/**
 * Reads the TLS options of a URL as settings, so the dialog shows what a connection does today.
 * `keyPassword`: MongoDB's tlsCertificateKeyFilePassword, which then moves into the vault.
 */
export function tlsFromParams(engine: PlatformId, params: Record<string, string> | undefined): { tls: TlsSettings; keyPassword?: string } | null {
	const names = legacyTlsParams(engine);
	const get = (name: string): string | undefined => Object.entries(params ?? {}).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
	if (!names.some(n => get(n) !== undefined)) return null;
	const files = (caFile?: string, certFile?: string, keyFile?: string): Omit<TlsSettings, 'mode'> => ({ ...(caFile ? { caFile } : {}), ...(certFile ? { certFile } : {}), ...(keyFile ? { keyFile } : {}) });
	switch (getPlatform(engine).dialect) {
		case 'postgres': {
			const mode = get('sslmode')?.toLowerCase();
			const known: Record<string, TlsMode> = { disable: 'disable', allow: 'prefer', prefer: 'prefer', require: 'require', 'verify-ca': 'verify-ca', 'verify-full': 'verify-full' };
			// libpq: a root certificate without a mode means verify-ca.
			return { tls: { mode: (mode && known[mode]) || (get('sslrootcert') ? 'verify-ca' : 'disable'), ...files(get('sslrootcert'), get('sslcert'), get('sslkey')) } };
		}
		case 'mysql': {
			const mode = get('sslMode')?.toUpperCase();
			const known: Record<string, TlsMode> = { DISABLED: 'disable', PREFERRED: 'prefer', REQUIRED: 'require', VERIFY_CA: 'verify-ca', VERIFY_IDENTITY: 'verify-full' };
			if (mode && known[mode]) return { tls: { mode: known[mode] } };
			const flag = get('ssl') ?? get('useSSL');
			return { tls: { mode: truthy(flag) ? 'require' : falsy(flag) ? 'disable' : 'prefer' } };
		}
		case 'sqlserver':
			if (falsy(get('encrypt'))) return { tls: { mode: 'disable' } };
			return { tls: { mode: truthy(get('trustServerCertificate')) ? 'require' : 'verify-full' } };
		case 'mongodb': {
			const on = truthy(get('tls') ?? get('ssl')) || !!get('tlsCAFile') || !!get('tlsCertificateKeyFile') || engine === 'documentdb';
			const mode: TlsMode = !on ? 'disable' : truthy(get('tlsAllowInvalidCertificates')) || truthy(get('tlsInsecure')) ? 'require' : truthy(get('tlsAllowInvalidHostnames')) ? 'verify-ca' : 'verify-full';
			const pair = get('tlsCertificateKeyFile');
			const keyPassword = get('tlsCertificateKeyFilePassword');
			return { tls: { mode, ...files(get('tlsCAFile'), pair, pair) }, ...(keyPassword ? { keyPassword } : {}) };
		}
		case 'clickhouse':
			return { tls: { mode: truthy(get('secure')) ? 'verify-full' : 'disable' } };
		case 'redis':
		case 'cassandra':
		case 'couchbase':
			return { tls: { mode: truthy(get('tls') ?? get('ssl')) ? 'verify-full' : 'disable' } };
		default: {
			// RabbitMQ, Kafka, OpenSearch: `tls` true / false / insecure (Kafka), `tlsInsecure`, `tlsCaFile`.
			const value = (get('tls') ?? get('ssl'))?.toLowerCase();
			if (value === undefined && !get('tlsInsecure') && !get('tlsCaFile')) return null;
			if (falsy(value)) return { tls: { mode: 'disable' } };
			const insecure = value === 'insecure' || truthy(get('tlsInsecure'));
			return { tls: { mode: insecure ? 'require' : 'verify-full', ...files(get('tlsCaFile')) } };
		}
	}
}
