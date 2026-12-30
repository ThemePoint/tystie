import type { CloudProviderId } from './cloud';

/**
 * How a connection logs in.
 * `password`: user + password (stored encrypted in the vault).
 * `pgpass`: PostgreSQL only — looked up in ~/.pgpass when connecting, never stored by us.
 * `google-iam`: Google account via IAM DB auth (Cloud SQL connector).
 * `aws-iam`: short-lived RDS IAM auth token, signed with an AWS profile (~/.aws).
 * `entra-id`: Microsoft Entra ID access token (Azure sign-in).
 * `none`: no login (SQLite files, trust auth).
 */
export const AUTH_METHODS = ['password', 'pgpass', 'google-iam', 'aws-iam', 'entra-id', 'none'] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number];

/** How the app reaches a server: directly over the network, or through a cloud provider's connector. */
export type Transport = 'host' | 'cloud';

/** Brand logo: a 24×24 SVG path, or none for a generic database icon in `hex`. */
export interface PlatformIcon {
	hex: string;
	path?: string;
}

export interface UrlFormat {
	/** Accepted schemes (also with `jdbc:`); the first one is used when building a URL. */
	schemes: readonly [string, ...string[]];
	/** `uri`: scheme://user@host:port/db?opt=1 · `semicolon`: scheme://host:port;databaseName=db;user=u */
	style: 'uri' | 'semicolon';
	/** Host name endings of the hosted service (`.neon.tech`): a pasted URL of the base platform picks this one. */
	hosts?: readonly string[];
}

/**
 * The SQL a platform speaks: quoting, parameters, statement splitting, editor highlighting, DDL and
 * plans follow the dialect, so a PostgreSQL-compatible database (CockroachDB, Redshift, …) shares them.
 */
export const SQL_DIALECTS = [
	'postgres',
	'mysql',
	'sqlserver',
	'sqlite',
	'clickhouse',
	'duckdb',
	'oracle',
	'snowflake',
	'bigquery',
	'databricks',
	'trino',
	'mongodb',
	'redis',
	'cassandra',
	'dynamodb',
	'couchbase',
	'cosmos',
	'firestore',
	'storage',
	'broker',
	'opensearch',
	'kafka',
	'cloudqueue',
	'nats',
	'cypher',
	'influxdb',
	'prometheus',
	'loki',
	'kvstore',
	'hazelcast',
	'ignite',
	'vector',
	'rest',
	'bigtable',
] as const;
export type SqlDialect = (typeof SQL_DIALECTS)[number];

/** Editor highlighting (CodeMirror's SQL dialects). */
/** `questdb`, `streaming`, `cratedb`, `starrocks`: PostgreSQL's or MySQL's highlighting with the product's own keywords (see renderer query/dialects). */
export type HighlightDialect = 'postgresql' | 'mysql' | 'mariadb' | 'mssql' | 'sqlite' | 'plsql' | 'cassandra' | 'standard' | 'questdb' | 'streaming' | 'cratedb' | 'starrocks';
/** Formatter language (sql-formatter). */
export type FormatterLanguage = 'postgresql' | 'mysql' | 'mariadb' | 'transactsql' | 'sqlite' | 'redshift' | 'plsql' | 'snowflake' | 'bigquery' | 'spark' | 'duckdb' | 'clickhouse' | 'n1ql' | 'trino' | 'sql';

interface PlatformBase {
	id: string;
	dialect: SqlDialect;
	/** Highlighting and formatting in the editor; default from the dialect. */
	highlight?: HighlightDialect;
	formatter?: FormatterLanguage;
	/** Product name; not translated. */
	label: string;
	icon: PlatformIcon;
	/** Speaks this platform's protocol and SQL, through its driver (TiDB: MySQL); its URLs are accepted too. */
	variantOf?: 'postgres' | 'mysql' | 'redis' | 'cassandra' | 'sqlite' | 'kafka' | 'duckdb';
	/**
	 * The same server underneath (a distribution or a hosted service of it): every feature of `variantOf`
	 * applies. Without it each feature opts the variant in on its own (see `baseOf`).
	 */
	sameServer?: true;
}

/** A connection parameter with its own field in the dialog (e.g. Snowflake's warehouse). */
export interface ExtraField {
	/** Key in the connection's params. */
	param: string;
	/** i18n key under connectionDialog.fields. */
	label: string;
	placeholder?: string;
	/** Shown only for these logins (DynamoDB's AWS profile); default: always. */
	auth?: readonly AuthMethod[];
	/** A choice instead of free text: values with i18n keys under connectionDialog.fields (the first is the default). */
	options?: readonly { value: string; label: string }[];
	/** Shown only while another parameter has one of these values (its first option counts when unset). */
	when?: { param: string; values: readonly string[] };
	/** A file path, typed or picked (main reads the file when connecting), e.g. a NATS creds file. */
	file?: boolean;
	/** A secret (a Schema Registry API secret): a password field, kept in the vault, never in the params. */
	secret?: boolean;
}

/** A choice (one of the extra fields) that changes the login fields, e.g. NATS: password, token, NKey or creds file. */
export interface LoginVariants {
	/** The extra field whose value picks the variant; its first option counts when unset. */
	param: string;
	/** Per value: whether the user field shows, and the secret field's label (i18n key under connectionDialog.fields; null: no secret field). */
	variants: Readonly<Record<string, { user: boolean; secret: string | null }>>;
}

/** How the host form reads for a platform; everything optional (defaults: host, database, password). */
export interface HostForm {
	/** i18n keys under connectionDialog.fields, replacing the default labels. */
	labels?: { host?: string; database?: string; password?: string; user?: string };
	hostPlaceholder?: string;
	databasePlaceholder?: string;
	/** Host and port are fixed (an API endpoint): the fields are hidden. */
	fixedHost?: { host: string; port: number };
	/** No user name (the login comes from elsewhere, e.g. the Google account); a list: only for those logins. */
	hideUser?: boolean | readonly AuthMethod[];
	extraFields?: readonly ExtraField[];
	/** No database field (Kafka: a cluster has no databases). */
	hideDatabase?: boolean;
	/** What a login is called here (i18n keys under authMethod), e.g. Azure's account key instead of user & password. */
	authLabels?: Partial<Record<AuthMethod, string>>;
	/** For the `password` login: fields that depend on a choice (see LoginVariants). */
	loginVariants?: LoginVariants;
}

/** A database server reached over the network. */
export interface ServerPlatform extends PlatformBase {
	form?: HostForm;
	kind: 'server';
	defaultPort: number;
	/** Logins offered for direct host connections, first = default. */
	authMethods: readonly AuthMethod[];
	/** Cloud connectors this platform can be reached through; empty = host only. */
	cloudProviders: readonly CloudProviderId[];
	url: UrlFormat;
}

/** A database in a local file. */
export interface FilePlatform extends PlatformBase {
	kind: 'file';
	/** For the file picker, without dots. */
	fileExtensions: readonly string[];
}

export type PlatformDefinition = ServerPlatform | FilePlatform;
