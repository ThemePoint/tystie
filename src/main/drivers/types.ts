import type { BrokerRequest, BrokerResponse } from '../../shared/broker';
import type { KafkaRequest, KafkaResponse } from '../../shared/kafka';
import type { NatsRequest, NatsResponse } from '../../shared/nats';
import type { NatsUi } from './nats';
import type { CloudQueueRequest, CloudQueueResponse } from '../../shared/cloudQueue';
import type { DocumentsRequest, DocumentsResponse } from '../../shared/documents';
import type { MongoAdminRequest, MongoAdminResponse } from '../../shared/mongoAdmin';
import type { SearchAdminRequest, SearchAdminResponse } from '../../shared/searchAdmin';
import type { RedisRequest, RedisResponse } from '../../shared/redisBrowser';
import type { KvRequest, KvResponse } from '../../shared/kvStore';
import type { BigtableRequest, BigtableResponse } from '../../shared/bigtable';
import type { QueueAction, QueueStatus, SchedulerRequest, SchedulerResponse, QueueMetrics, LimitsRequest, JobLookup } from '../../shared/bullmq';
import type { Duplex } from 'node:stream';
import type { Activity } from './activity';
import type { Performance } from './performance';
import type { CellValue, Connection, ObjectDefinition, ObjectGroup, ObjectKind, QueryResult, SchemaDiagram, SchemaInfo, TableChanges, TableShape, TableDetails, ColumnCatalog } from '../../shared/ipc';
import type { TableFilter } from '../../shared/sqlNames';
import type { StorageRequest, StorageResponse } from '../../shared/objectStorage';
import type { StorageUi } from '../objectStorage/store';
import type { LoadedTls } from './tls';
import type { ValueKind } from '../../shared/dataImport';
import type { BoundStatement } from '../../shared/sqlParams';
import type { TimeSeriesRequest, TimeSeriesResponse } from '../../shared/timeseries';
import type { PlatformInfo } from '../../shared/platformInfo';

/**
 * Where and how to log in, resolved before connecting: from the vault for direct connections, from a
 * cloud provider (main/cloud) otherwise. Unset fields fall back to the connection's own values.
 */
export interface Endpoint {
	host?: string;
	port?: number;
	user?: string;
	/** `undefined`: let the driver look elsewhere (e.g. ~/.pgpass) or log in without one. */
	password?: string;
	/** Password is a short-lived token sent in clear text inside TLS (MySQL needs `mysql_clear_password`). */
	cleartextPassword?: boolean;
	/** Forces TLS: `verify` checks the certificate, `require` only encrypts. Cloud logins always set one. */
	tls?: 'require' | 'verify';
	/** The connection's own SSL/TLS settings with their files read (see tls.ts); unset: driver defaults and URL options. */
	tlsSettings?: LoadedTls;
	/** `host` is the local end of a tunnel: the name the server's certificate is for, if known. */
	servername?: string;
	/** Set when `host` is the local end of a tunnel (kubectl, SSH). */
	tunneled?: boolean;
	/** Why the tunnel could not reach the database lately, if it said so (a better error than the driver's). */
	tunnelError?: () => string | undefined;
	/** Secret extra fields of the connection (shared/platforms ExtraField.secret), from the vault: param → value. */
	paramSecrets?: Record<string, string>;
	/** Ready-made socket (Cloud SQL connector, which does TLS itself). */
	stream?: () => Duplex;
	/** SQL Server: Entra ID access token instead of user/password. */
	accessToken?: string;
	/** Talks to the database some other way than its wire protocol (e.g. the Cloud SQL Data API over HTTPS). */
	driver?: Driver;
	/** Frees what resolving created (e.g. the Cloud SQL connector). */
	dispose?: () => void;
}

/** An open connection. */
export interface DriverSession {
	serverVersion: string;
	/** Cheap round trip, used to measure latency. */
	ping(): Promise<void>;
	listSchemas(): Promise<SchemaInfo[]>;
	/** Objects outside the schemas (extensions, roles, users, …); empty where the platform has none. */
	listObjects(): Promise<ObjectGroup[]>;
	/** A user's or role's definition, read by drivers without SQL (see shared ipc ObjectDefinition); null: no such object. */
	objectDefinition?(kind: ObjectKind, name: string, detail?: string): Promise<ObjectDefinition | null>;
	/**
	 * Runs one statement; at most `maxRows` rows (default MAX_QUERY_ROWS) are kept, the rest is read and dropped.
	 * `bound`: the statement is `bound.sql` with the driver's placeholders, its values bound (see shared/sqlParams).
	 */
	query(sql: string, maxRows?: number, bound?: BoundStatement): Promise<QueryResult>;
	/** `query` binds parameters; missing: statements with parameters are refused (see sessions.query). */
	bindsParams?: boolean;
	/**
	 * Opens a read that stays open for paging (console results, streamed exports; see cursors.ts). It must
	 * not hold up the session's other statements, so drivers read on a connection of their own.
	 * `bound` as for `query`; null: this statement can not be read through a cursor (it runs as a plain query then).
	 */
	openCursor?(sql: string, options: { bound?: BoundStatement; schema: string | null }): Promise<DriverCursor | null>;
	/** Asks the server to stop the running statement. */
	cancel?(): Promise<void>;
	/**
	 * Makes `schema` the default for unqualified names (search_path, USE, current_schema); null goes back
	 * to what the session had before. Missing where the platform has no session default to change.
	 */
	useSchema?(schema: string | null): Promise<void>;
	tableInfo(schema: string, table: string): Promise<Omit<TableShape, 'readOnly'>>;
	diagram(schema: string): Promise<SchemaDiagram>;
	tableDetails(schema: string, table: string): Promise<TableDetails>;
	/** Redis: pause, resume or retry a BullMQ queue (see shared/bullmq). */
	queueAction?(schema: string, table: string, action: QueueAction): Promise<QueueStatus>;
	/** BullMQ: a queue's global concurrency and rate limit. */
	queueLimits?(schema: string, table: string, request: LimitsRequest): Promise<QueueStatus>;
	/** BullMQ: one job with its flow (parent and children). */
	queueJob?(schema: string, table: string, id: string): Promise<JobLookup>;
	/** BullMQ: jobs completed and failed per minute. */
	queueMetrics?(schema: string, table: string, minutes: number): Promise<QueueMetrics>;
	/** BullMQ: a queue's job schedulers (crons, repeating jobs). */
	queueSchedulers?(schema: string, table: string, request: SchedulerRequest): Promise<SchedulerResponse>;
	/** Redis: the key browser (see shared/redisBrowser). */
	redis?(request: RedisRequest): Promise<RedisResponse>;
	/** Memcached, etcd, Consul: the key/value browser, overview and statistics (see shared/kvStore). */
	kv?(request: KvRequest): Promise<KvResponse>;
	/** Bigtable: the row browser and the overview (see shared/bigtable). */
	bigtable?(request: BigtableRequest): Promise<BigtableResponse>;
	/** Object storage: the bucket browser (see shared/objectStorage). */
	storage?(request: StorageRequest, ui: StorageUi): Promise<StorageResponse>;
	/** Message brokers: the queue and exchange pages (see shared/broker). */
	broker?(request: BrokerRequest): Promise<BrokerResponse>;
	/** Kafka: the topic and consumer group dashboard (see shared/kafka). */
	kafka?(request: KafkaRequest): Promise<KafkaResponse>;
	/** NATS: core tools, streams, key/value buckets and object stores (see shared/nats). */
	nats?(request: NatsRequest, ui: NatsUi): Promise<NatsResponse>;
	/** Time-series platforms (InfluxDB, Prometheus): ranged queries, writes and status (see shared/timeseries). */
	timeseries?(request: TimeSeriesRequest): Promise<TimeSeriesResponse>;
	/** SQS, Pub/Sub and Service Bus: the cloud queue dashboard (see shared/cloudQueue). */
	cloudQueue?(request: CloudQueueRequest): Promise<CloudQueueResponse>;
	/** Document databases: the document view (see shared/documents). */
	documents?(request: DocumentsRequest): Promise<DocumentsResponse>;
	/** Meilisearch, Typesense, Solr, CouchDB: the overview and a table's settings (see shared/searchAdmin). */
	searchAdmin?(request: SearchAdminRequest): Promise<SearchAdminResponse>;
	/** MongoDB: collections, indexes and validators (see shared/mongoAdmin). */
	mongoAdmin?(request: MongoAdminRequest): Promise<MongoAdminResponse>;
	columnCatalog(): Promise<ColumnCatalog>;
	/** Sessions on the server; servers only (not SQLite). */
	activity?: Activity;
	/** What the product adds on the connection page (QuestDB's partitions, Redpanda's health, …; see shared/platformInfo). */
	platformInfo?(): Promise<PlatformInfo>;
	/** The performance tab (statement statistics, indexes, locks); PostgreSQL, MySQL and SQL Server. */
	performance?: Performance;
	/**
	 * Runs `work` in a transaction: committed when it resolves, rolled back when it throws. `exec` runs one
	 * statement with bind parameters (see sqlNames.placeholder) and returns the rows it changed.
	 * Missing where the route can't bind parameters or hold a transaction (Cloud SQL Data API).
	 */
	transaction?(work: (exec: Exec) => Promise<void>): Promise<void>;
	/** Platforms without SQL (MongoDB): table reads and edits in their own language instead of generated SQL. */
	native?: NativeTables;
	/** Platforms without SQL transactions (ClickHouse, MongoDB): the data import writes rows through their bulk API. */
	bulk?: BulkWriter;
	close(): Promise<void>;
}

/**
 * A driver's own table access, used instead of generated SQL for what it implements: platforms without SQL
 * (filters in their own syntax), or CQL, which can't page with OFFSET or write in a transaction.
 */
export interface NativeTables {
	rows?(schema: string, table: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult>;
	count?(schema: string, table: string, filter: TableFilter): Promise<number>;
	/** What saving would run, in the platform's own syntax (for the preview). */
	preview?(schema: string, table: string, shape: TableShape, changes: TableChanges): string[] | Promise<string[]>;
	/** Saves the edits; missing where the platform can't write rows (tables are read-only then). */
	apply?(schema: string, table: string, shape: TableShape, changes: TableChanges): Promise<void>;
}

export type Exec = (sql: string, params: CellValue[]) => Promise<number>;

/** An open read from DriverSession.openCursor. Reads come one after another (cursors.ts queues them). */
export interface DriverCursor {
	/** Up to `n` further rows, fewer (or none) at the end. `numeric`: columns of a number type (for exports). */
	read(n: number): Promise<{ columns: string[]; numeric: boolean[]; rows: unknown[][]; notices?: string[] }>;
	/** Stops a read that is running (the cursor is closed afterwards). */
	cancel(): Promise<void>;
	/** Ends the read and frees its connection. */
	close(): Promise<void>;
}

/** A value for a bulk write, with the kind the import read it as (see shared/dataImport). */
export type BulkValue = { kind: ValueKind; text: string } | null;

/** The data import's way into platforms whose rows are not written with INSERT … VALUES and bind parameters. */
export interface BulkWriter {
	/** Writes rows (`undefined`: left out, the column's default); resolves with how many were written. */
	insert(schema: string, table: string, columns: string[], rows: (BulkValue | undefined)[][]): Promise<number>;
	/** Removes all rows. */
	clear(schema: string, table: string): Promise<void>;
	/** What `insert` sends, in the platform's own syntax, for the preview. */
	preview(schema: string, table: string, columns: string[], rows: (BulkValue | undefined)[][]): string;
}

/**
 * One per platform (see index.ts). Drivers only talk to the database; credentials, sessions and
 * error reporting are handled around them.
 */
export interface Driver {
	open(connection: Connection, endpoint: Endpoint): Promise<DriverSession>;
}

/** Seconds to wait for a server before giving up. */
export const CONNECT_TIMEOUT_MS = 10_000;

/** Lowercased param lookup (`sslmode`, `SSLMode`, …). */
export function param(connection: Connection, name: string): string | undefined {
	const entry = Object.entries(connection.params ?? {}).find(([k]) => k.toLowerCase() === name.toLowerCase());
	return entry?.[1];
}

/** Driver numbers come back as number, bigint or numeric string depending on the driver. */
export const toNumber = (value: unknown): number => {
	const n = Number(value ?? 0);
	return Number.isFinite(n) && n > 0 ? n : 0;
};

/** Groups rows into schemas; `schemas` adds empty ones; `first` is sorted to the top. */
export function groupSchemas(rows: { schema: string; name: string; kind: 'table' | 'view'; rows: number; size: number }[], schemas: string[], first?: string): SchemaInfo[] {
	const map = new Map<string, SchemaInfo>(schemas.map(name => [name, { name, tables: [] }]));
	for (const r of rows) {
		if (!map.has(r.schema)) map.set(r.schema, { name: r.schema, tables: [] });
		map.get(r.schema)?.tables.push({ name: r.name, kind: r.kind, rowEstimate: r.rows, sizeBytes: r.size });
	}
	const list = [...map.values()];
	for (const s of list) s.tables.sort((a, b) => a.name.localeCompare(b.name));
	return list.sort((a, b) => (a.name === first ? -1 : b.name === first ? 1 : a.name.localeCompare(b.name)));
}

/** Rows a query returns at most; the rest is reported as truncated. */
export const MAX_QUERY_ROWS = 1000;
/** Most rows a single result may keep ("load more" in steps up to this). */
export const MAX_RESULT_ROWS = 100_000;

/** One result cell as text, the way a grid shows it. */
export function toCell(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
	if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
		const hex = Buffer.from(value).toString('hex');
		return `\\x${hex.length > 64 ? `${hex.slice(0, 64)}…` : hex}`;
	}
	if (typeof value === 'object') return JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
	return String(value);
}

/** Builds a QueryResult from column names and row arrays. */
export function queryResult(columns: string[], rows: unknown[][], started: number, affected?: number, maxRows: number = MAX_QUERY_ROWS, truncated: boolean = false): QueryResult {
	return { columns, rows: rows.slice(0, maxRows).map(r => r.map(toCell)), truncated: truncated || rows.length > maxRows, durationMs: Date.now() - started, affected };
}
