import type { PlatformInfo } from '../../shared/platformInfo';
import type { BrokerRequest, BrokerResponse } from '../../shared/broker';
import { KAFKA_WRITES, type KafkaRequest, type KafkaResponse } from '../../shared/kafka';
import { cqNode, isCloudQueueWrite, type CloudQueueRequest, type CloudQueueResponse } from '../../shared/cloudQueue';
import { NATS_WRITES, type NatsRequest, type NatsResponse } from '../../shared/nats';
import type { NatsUi } from './nats';
import type { DocumentsRequest, DocumentsResponse } from '../../shared/documents';
import { isTimeSeriesRead, tsDialect, type TimeSeriesRequest, type TimeSeriesResponse } from '../../shared/timeseries';
import type { RedisRequest, RedisResponse } from '../../shared/redisBrowser';
import { KV_WRITES, type KvRequest, type KvResponse } from '../../shared/kvStore';
import { SEARCH_ADMIN_WRITES, type SearchAdminRequest, type SearchAdminResponse } from '../../shared/searchAdmin';
import { BIGTABLE_WRITES, type BigtableRequest, type BigtableResponse } from '../../shared/bigtable';
import type { StorageRequest, StorageResponse } from '../../shared/objectStorage';
import type { StorageUi } from '../objectStorage/store';
import { type QueueAction, type QueueStatus, type SchedulerRequest, type SchedulerResponse, type QueueMetrics, type LimitsRequest, type JobLookup } from '../../shared/bullmq';
import { openProxy } from '../cloud/proxy';
import { describeProxy, forwardsToHost } from '../../shared/proxies';
import { HostKeyError } from '../cloud/ssh';
import { loadTls } from './tls';
import type {
	HostKeyQuestion,
	Connection,
	ConnectionProxy,
	ConnectResult,
	ObjectDefinition,
	ObjectGroup,
	ObjectKind,
	QueryResult,
	SchemaInfo,
	SchemaDiagram,
	TableChanges,
	TableDetails,
	TableShape,
	ColumnCatalog,
	ActivitySession,
} from '../../shared/ipc';
import type { PerformanceReport, PerformanceRequest } from '../../shared/performance';
import { getVaultData, secretKeys } from '../storage/vaultStore';
import { attemptLog, connectionLog, type AttemptLog } from '../logger';
import { resolveCloud } from '../cloud';
import { diagnose } from './diagnose';
import { getCloudProvider, getPlatform, dialectOf, isSqlPlatform, secretFieldsOf } from '../../shared/platforms';
import { DRIVERS, type DriverSession, type Endpoint } from '.';
import { MAX_QUERY_ROWS, MAX_RESULT_ROWS, type NativeTables } from './types';
import { isReadStatement } from '../../shared/sqlStatements';
import { bindParams, canBindParams, findParams, ParamError, type BoundStatement, type QueryParams } from '../../shared/sqlParams';
import { columnKey, columnsNeeded, identifierParams, substituteIdentifiers, type IdentCatalog } from '../../shared/paramSpecs';
import { inlineParams, literal, selectAll, selectCount, type TableFilter } from '../../shared/sqlNames';
import { ddlStatement, type DdlAction } from '../../shared/ddl';
import { z } from 'zod';
import { buildStatements, runStatements } from './changes';
import { designPlan, designSupport, type DesignPlan, type DesignRequest, type DesignResponse } from '../../shared/tableDesign';
import { readStructure } from './tableStructure';
import { MONGO_KEY_TYPES, type MongoAction, type MongoAdminRequest, type MongoAdminResponse } from '../../shared/mongoAdmin';

/** Open connections by connection id. Lives in main only; the renderer just sees ids and results. */
const sessions = new Map<string, OpenSession>();
/** A connection's open session and the endpoint it reached the server through (held transactions open one more there, see transactions.ts). */
export const openSessionOf = (id: string): Pick<OpenSession, 'session' | 'endpoint'> | undefined => sessions.get(id);
/** Run before a connection is closed (held transactions roll back, see transactions.ts). */
const beforeDisconnect: ((id: string) => Promise<void>)[] = [];
export const onBeforeDisconnect = (hook: (id: string) => Promise<void>): void => void beforeDisconnect.push(hook);
/** Connect attempts still running, by connection id; disconnecting (also on a settings change) aborts them. */
const attempts = new Map<string, AbortController>();

class AttemptAborted extends Error {
	constructor() {
		super('Connecting was cancelled');
	}
}

/**
 * Waits for `work` unless the attempt is aborted first. Something `work` still delivers after that is
 * handed to `cleanup`, so a late connection or tunnel does not stay open.
 */
function unlessAborted<T>(signal: AbortSignal, work: Promise<T>, cleanup?: (value: T) => void): Promise<T> {
	if (signal.aborted) {
		void work.then(cleanup, () => undefined);
		return Promise.reject(new AttemptAborted());
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => {
			void work.then(cleanup, () => undefined);
			reject(new AttemptAborted());
		};
		signal.addEventListener('abort', onAbort, { once: true });
		work.then(
			value => {
				signal.removeEventListener('abort', onAbort);
				if (signal.aborted) cleanup?.(value);
				else resolve(value);
			},
			err => {
				signal.removeEventListener('abort', onAbort);
				reject(signal.aborted ? new AttemptAborted() : err);
			},
		);
	});
}

/** The connection's own SSL/TLS settings with their files read; logged without paths or secrets. */
async function tlsEndpoint(connection: Connection, step: AttemptLog): Promise<Endpoint> {
	if (!connection.tls) return {};
	const tlsSettings = await loadTls(connection.tls, getVaultData().secrets[secretKeys.tlsKeyPassword(connection.id)]);
	const files = [tlsSettings.ca && 'CA file', tlsSettings.cert && 'client certificate'].filter(Boolean).join(', ');
	step.ok(`SSL/TLS ${tlsSettings.mode}${files ? ` with ${files}` : ''}`);
	return { tlsSettings };
}

async function endpointFor(connection: Connection, step: AttemptLog, signal: AbortSignal): Promise<Endpoint> {
	if (connection.cloud) return resolveCloud(connection, connection.cloud, step);
	const login: Endpoint = connection.auth === 'password' ? { password: getVaultData().secrets[secretKeys.connectionPassword(connection.id)] ?? '' } : {};
	// Secret extra fields (Confluent's Schema Registry secret), next to the password.
	const secretParams = secretFieldsOf(connection).flatMap(param => {
		const value = getVaultData().secrets[secretKeys.paramSecret(connection.id, param)];
		return value ? [[param, value] as const] : [];
	});
	if (secretParams.length) login.paramSecrets = Object.fromEntries(secretParams);
	// Files first: a missing certificate fails before a tunnel is opened.
	const tls = await tlsEndpoint(connection, step);
	if (!connection.proxy) return { ...login, ...tls };
	// Through the tunnel: the database answers on 127.0.0.1, the login stays the connection's own.
	const log = connectionLog(connection.id);
	const toHost = forwardsToHost(connection.proxy);
	const what = TUNNEL_NAMES[connection.proxy.kind];
	const forward = await openProxy(connection, step, signal, {
		lost: reason => log.warn(`${what} broke (${reason}). Opening it again`),
		restored: () => log.info(`${what} is open again`),
		failed: reason => log.error(`${what} could not be opened again: ${reason}`),
		forwardFailed: reason => log.warn(reason),
	});
	return {
		...login,
		...tls,
		// A login from a Kubernetes Secret replaces the stored one.
		...(forward.credentials ? { password: forward.credentials.password, ...(forward.credentials.user !== undefined ? { user: forward.credentials.user } : {}) } : {}),
		host: '127.0.0.1',
		port: forward.port,
		dispose: forward.stop,
		tunneled: true,
		// The certificate is for the database's own name, not for the tunnel's end.
		...(toHost && connection.host ? { servername: connection.host } : {}),
		...(forward.lastError ? { tunnelError: forward.lastError } : {}),
	};
}

/** How the log calls each tunnel. */
const TUNNEL_NAMES: Record<ConnectionProxy['kind'], string> = {
	ssh: 'The SSH tunnel',
	kubectl: 'kubectl port-forward',
	ssm: 'The SSM session',
	iap: 'The IAP tunnel',
	socks5: 'The SOCKS5 tunnel',
	http: 'The HTTP proxy tunnel',
};

/** Host keys the last connect attempt of a connection asked about, until the user trusts one. */
const hostKeyQuestions = new Map<string, HostKeyQuestion>();
export const hostKeyQuestion = (id: string): HostKeyQuestion | undefined => hostKeyQuestions.get(id);
export const forgetHostKeyQuestion = (id: string): boolean => hostKeyQuestions.delete(id);

interface OpenSession {
	session: DriverSession;
	endpoint: Endpoint;
	/** What connecting reported, so a reloaded window can show the connection as it is. */
	result?: ConnectResult;
	/** Schema a console made the session's default (useSchema); null: the session's own. */
	schema?: string | null;
	/** Statements that switch the schema run one after another, so no other statement slips in between. */
	queue?: Promise<unknown>;
}

/** Driver errors are often bare codes (ECONNREFUSED) or nested (AggregateError); make them readable. */
function describe(err: unknown): string {
	if (err instanceof AggregateError && err.errors.length > 0) return describe(err.errors[0]);
	const e = err as { message?: string; code?: string; address?: string; port?: number };
	if (e?.code === 'ECONNREFUSED') return `Connection refused (${e.address ?? ''}${e.port ? `:${e.port}` : ''}). Is the server running and reachable?`;
	if (e?.code === 'ENOTFOUND') return `Host not found: ${e.message?.split(' ').pop() ?? ''}`;
	if (e?.code === 'ETIMEDOUT' || /timeout/i.test(e?.message ?? '')) return `The server did not answer in time (${e?.message || e?.code}).`;
	// PostgreSQL says where in the statement it stopped (1-based character).
	const position = (err as { position?: unknown }).position;
	return (e?.message || String(err)) + (typeof position === 'string' && /^\d+$/.test(position) ? ` (at character ${position})` : '');
}

/** Where a connection goes, for the log (never credentials). */
function whereTo(c: Connection): string {
	if (c.cloud) return `${getCloudProvider(c.cloud.provider).label} ${getCloudProvider(c.cloud.provider).describe(c.cloud)}`;
	if (c.filePath) return c.filePath;
	if (c.proxy?.kind === 'ssh') return `${c.host ?? ''}:${c.port ?? ''}${c.database ? `/${c.database}` : ''} via SSH ${c.proxy.user}@${c.proxy.host}:${c.proxy.port} (${c.proxy.auth}) as ${c.user || '(no user)'} · auth ${c.auth}`;
	if (c.proxy && c.proxy.kind !== 'kubectl') return `${c.host || (c.proxy.kind === 'iap' ? 'instance' : '')}:${c.port ?? ''}${c.database ? `/${c.database}` : ''} via ${describeProxy(c.proxy)} as ${c.user || '(no user)'} · auth ${c.auth}`;
	if (c.proxy?.selector) return `-l ${c.proxy.selector}:${c.proxy.port ?? ''} via kubectl${c.database ? `/${c.database}` : ''} as ${c.proxy.secret ? '(user from Secret)' : c.user || '(no user)'} · auth ${c.auth}`;
	if (c.proxy?.target) return `${c.proxy.target}:${c.proxy.port ?? ''} via kubectl${c.database ? `/${c.database}` : ''} as ${c.proxy.secret?.userKey ? '(user from Secret)' : c.user || '(no user)'} · auth ${c.auth}`;
	return `${c.host ?? ''}:${c.port ?? ''}${c.database ? `/${c.database}` : ''} as ${c.user || '(no user)'} · auth ${c.auth}`;
}

/** Connections that are open right now (after a window reload the renderer asks for them). */
export const active = (): Record<string, ConnectResult> => Object.fromEntries([...sessions].map(([id, open]) => [id, open.result ?? { status: 'connected', serverVersion: open.session.serverVersion }]));

/** The open session's endpoint (tunnel end, login, TLS) and server version; backup tools connect the same way. */
export function openEndpoint(id: string): { endpoint: Endpoint; serverVersion: string } | undefined {
	const open = sessions.get(id);
	return open ? { endpoint: open.endpoint, serverVersion: open.session.serverVersion } : undefined;
}

export async function connect(connection: Connection): Promise<ConnectResult> {
	await disconnect(connection.id);
	const controller = new AbortController();
	const { signal } = controller;
	attempts.set(connection.id, controller);
	const started = Date.now();
	const step = attemptLog(connection.id);
	step.start(`connecting to ${whereTo(connection)}`);
	let endpoint: Endpoint | undefined;
	let session: DriverSession | undefined;
	const closeLate = (s: DriverSession): void => void s.close().catch(() => undefined);
	try {
		endpoint = await unlessAborted(signal, endpointFor(connection, step, signal), e => e.dispose?.());
		if (connection.cloud) step.ok(`${getCloudProvider(connection.cloud.provider).label}: signed in and resolved (${Date.now() - started} ms)`);
		session = await unlessAborted(signal, (endpoint.driver ?? DRIVERS[connection.engine]).open(connection, endpoint), closeLate);
		const pingStart = Date.now();
		await unlessAborted(signal, session.ping());
		step.done(`connected in ${Date.now() - started} ms · ${session.serverVersion}`);
		const result: ConnectResult = { status: 'connected', serverVersion: session.serverVersion, latencyMs: Date.now() - pingStart };
		sessions.set(connection.id, { session, endpoint, result });
		return result;
	} catch (err) {
		if (session) closeLate(session);
		endpoint?.dispose?.();
		if (err instanceof AttemptAborted) {
			step.fail(`cancelled after ${Date.now() - started} ms (disconnected or settings changed)`);
			return { status: 'disconnected' };
		}
		// Never log the error object as a whole: some drivers attach the connection config, password included.
		// A tunnel that could not reach the database says why better than the driver's closed socket.
		const message = endpoint?.tunnelError?.() ?? describe(err);
		const code = (err as { code?: string }).code;
		step.fail(`failed after ${Date.now() - started} ms: ${message}${code && !message.includes(code) ? ` (${code})` : ''}`);
		if (err instanceof HostKeyError) {
			if (err.question) hostKeyQuestions.set(connection.id, err.question);
			return { status: 'error', error: message, ...(err.question ? { hostKey: err.question } : {}) };
		}
		// Find out where it got stuck; runs in the background, its steps join this attempt in the log.
		if (!connection.filePath) void diagnose(connection, step, message);
		return { status: 'error', error: message };
	} finally {
		if (attempts.get(connection.id) === controller) attempts.delete(connection.id);
	}
}

export async function listSchemas(id: string): Promise<SchemaInfo[]> {
	const open = sessions.get(id);
	if (!open) throw new Error('Not connected');
	try {
		return await open.session.listSchemas();
	} catch (err) {
		throw new Error(describe(err));
	}
}

/** The open session's own table access (MongoDB, Redis, Cassandra paging); undefined: generated SQL. */
const nativeOf = (id: string): NativeTables | undefined => sessions.get(id)?.session.native;

export async function withSession<T>(id: string, use: (session: DriverSession) => Promise<T>): Promise<T> {
	const open = sessions.get(id);
	if (!open) throw new Error('Not connected');
	try {
		return await use(open.session);
	} catch (err) {
		throw new Error(describe(err));
	}
}

export const listObjects = (id: string): Promise<ObjectGroup[]> => withSession(id, s => s.listObjects());

/** A user's or role's definition from drivers that read it themselves (RabbitMQ, MongoDB, Redis). */
export const objectDefinition = (id: string, kind: ObjectKind, name: string, detail?: string): Promise<ObjectDefinition | null> =>
	withSession(id, async s => {
		if (!s.objectDefinition) throw new Error('This database can not show definitions');
		return s.objectDefinition(kind, name, detail);
	});

const connectionOf = (id: string): Connection | undefined => getVaultData().connections.find(c => c.id === id);

/** Read-only connections refuse anything that is not clearly a read, before it reaches the server. */
function guardWrite(id: string, sql: string): void {
	const connection = connectionOf(id);
	// Platforms without SQL check reads themselves (the driver knows its own commands).
	if (connection && !isSqlPlatform(connection.engine)) return;
	if (connection?.readOnly && !isReadStatement(sql, connection.engine)) throw new Error('This connection is read-only. Only statements that read are allowed');
}

/**
 * Runs `sql` with `schema` as the default schema where the driver can set one. The session is shared by
 * every console and the explorer, so the schema is switched only when it differs from the last one used,
 * and a statement without schema switches back to the session's own.
 */
function inSchema(open: OpenSession, schema: string | null, run: () => Promise<QueryResult>): Promise<QueryResult> {
	const { session } = open;
	// Drivers that can switch run on one connection anyway, so queueing here costs nothing.
	if (!session.useSchema) return run();
	const task = async (): Promise<QueryResult> => {
		if ((open.schema ?? null) !== schema) {
			try {
				await session.useSchema!(schema);
				open.schema = schema;
			} catch {
				// E.g. inside a failed transaction: the statement runs as it is and reports what is wrong.
			}
		}
		return run();
	};
	const next = (open.queue ?? Promise.resolve()).then(task, task);
	open.queue = next.catch(() => undefined);
	return next;
}

/** `sql` rewritten for the driver with its parameters' values; undefined when it has none. */
function bindFor(id: string, sql: string, params: QueryParams): BoundStatement | undefined {
	const connection = connectionOf(id);
	const open = sessions.get(id);
	if (!connection || !open) throw new Error('Not connected');
	if (!findParams(sql, connection.engine).length) return undefined;
	if (!canBindParams(connection.engine) || !open.session.bindsParams) throw new Error(`${getPlatform(connection.engine).label} cannot bind parameters on this connection. Write the values into the statement instead`);
	return bindParams(connection.engine, sql, params);
}

/** Schemas and tables per connection for checking name parameters, read again after a short while. */
const identCatalogs = new Map<string, { at: number; tables: Record<string, string[]> }>();
const IDENT_CATALOG_MS = 30_000;

/**
 * `sql` with its schema, table and column parameters put in as quoted names, each checked against the
 * connection's catalog first (a name the catalog does not know is refused), and the values left to bind.
 * Every path that sends a console's statement goes through here (query, cursors, held transactions).
 */
export async function withIdentifiers(id: string, sql: string, params: QueryParams | undefined): Promise<{ sql: string; params: QueryParams | undefined }> {
	const connection = connectionOf(id);
	if (!params || !connection) return { sql, params };
	const names = identifierParams(sql, connection.engine, params);
	if (!names.length) return { sql, params };
	if (!sessions.get(id)) throw new Error('Not connected');
	const read = async (fresh: boolean): Promise<IdentCatalog> => {
		let cached = identCatalogs.get(id);
		if (fresh || !cached || Date.now() - cached.at > IDENT_CATALOG_MS) {
			const schemas = await listSchemas(id);
			cached = { at: Date.now(), tables: Object.fromEntries(schemas.map(s => [s.name, s.tables.map(t => t.name)])) };
			identCatalogs.set(id, cached);
		}
		const columns: Record<string, string[]> = {};
		for (const { schema, table } of columnsNeeded(names, params)) {
			if (!cached.tables[schema]?.includes(table)) continue;
			const shape = await withSession(id, s => s.tableInfo(schema, table));
			columns[columnKey(schema, table)] = shape.columns.map(c => c.name);
		}
		return { tables: cached.tables, columns };
	};
	try {
		return substituteIdentifiers(connection.engine, sql, params, await read(false));
	} catch (err) {
		// A table made a moment ago: read the catalog again once.
		if (!(err instanceof ParamError)) throw err;
		return substituteIdentifiers(connection.engine, sql, params, await read(true));
	}
}

/** Runs a statement. Failures are logged for the connection, without the statement or the message, which may hold data. */
export async function query(id: string, sql: string, maxRows: number = MAX_QUERY_ROWS, schema?: string, params?: QueryParams): Promise<QueryResult> {
	try {
		// The statement as written is checked: bound values never change what it does.
		guardWrite(id, sql);
		const limit = Math.max(1, Math.min(Math.floor(maxRows), MAX_RESULT_ROWS));
		const open = sessions.get(id);
		// Names first (quoted, checked against the catalog), then the values are bound.
		const named = await withIdentifiers(id, sql, params);
		if (named.sql !== sql) guardWrite(id, named.sql);
		const bound = named.params ? bindFor(id, named.sql, named.params) : undefined;
		const run = (s: DriverSession): Promise<QueryResult> => (bound ? s.query(bound.sql, limit, bound) : s.query(named.sql, limit));
		return await withSession(id, s => (open ? inSchema(open, schema || null, () => run(s)) : run(s)));
	} catch (err) {
		// Only the error's code: database messages often quote values (duplicate keys, failing rows), which stay out of the log.
		const code = (err as { code?: unknown }).code;
		connectionLog(id).warn(typeof code === 'string' || typeof code === 'number' ? `Query failed (code ${code})` : 'Query failed');
		throw err;
	}
}

/** The first rows of a table or view, for the data view. */
export const tableRows = (id: string, engine: Connection['engine'], schema: string, table: string, filter: TableFilter = {}, limit: number = MAX_QUERY_ROWS, offset: number = 0): Promise<QueryResult> => {
	const rows = Math.max(1, Math.min(Math.floor(limit), MAX_RESULT_ROWS));
	const own = nativeOf(id)?.rows;
	if (own) return withSession(id, () => own(schema, table, filter, rows, offset));
	return query(id, selectAll(engine, schema, table, rows + 1, filter, offset), rows);
};

/** How many rows the filter matches; asked for on demand, since counting a big table takes a while. */
export async function tableCount(id: string, engine: Connection['engine'], schema: string, table: string, filter: TableFilter = {}): Promise<number> {
	const own = nativeOf(id)?.count;
	if (own) return withSession(id, () => own(schema, table, filter));
	const result = await query(id, selectCount(engine, schema, table, filter), 1);
	const total = Number(result.rows[0]?.[0]);
	if (!Number.isFinite(total)) throw new Error('Could not count the rows');
	return total;
}

/** Stops the statement running on a connection. */
export async function cancel(id: string): Promise<void> {
	await withSession(id, async s => {
		if (!s.cancel) throw new Error('This connection can not cancel statements');
		await s.cancel();
	});
	connectionLog(id).info('Statement cancelled');
}

export const diagram = (id: string, schema: string): Promise<SchemaDiagram> => withSession(id, s => s.diagram(schema));

const ddlSchema = z.object({
	action: z.enum(['rename', 'truncate', 'drop']),
	schema: z.string().max(500),
	table: z.string().min(1).max(500),
	kind: z.enum(['table', 'view']),
	newName: z.string().max(128).optional(),
	cascade: z.boolean().optional(),
});

/**
 * Rename / truncate / drop a table or view. `execute: false` only returns the statement (for the
 * preview); both come from the same builder, so what was shown is what runs. Logs the action only.
 */
export async function ddl(id: string, input: unknown, execute: boolean): Promise<string> {
	const parsed = ddlSchema.parse(input);
	const engine = connectionOf(id)?.engine;
	if (!engine) throw new Error('Unknown connection');
	const action: DdlAction = { ...parsed };
	// PostgreSQL lists materialized views as views, but they need their own statements.
	if (dialectOf(engine) === 'postgres' && parsed.kind === 'view') {
		const found = await withSession(id, s => s.query(`select c.relkind::text from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = ${literal(engine, parsed.schema)} and c.relname = ${literal(engine, parsed.table)}`, 1));
		if (found.rows[0]?.[0] === 'm') action.kind = 'materialized';
	}
	const sql = ddlStatement(engine, action);
	if (!execute) return sql;
	try {
		guardWrite(id, sql);
		await withSession(id, s => s.query(sql, 1));
		connectionLog(id).info(`DDL ${parsed.action} ${action.kind} done`);
	} catch (err) {
		// The database's message may name the table; the log keeps only the action.
		connectionLog(id).warn(`DDL ${parsed.action} failed`);
		throw err;
	}
	return sql;
}

const nameField = z.string().min(1).max(128);
const designRequestSchema = (() => {
	const design = z.object({
		schema: z.string().max(500),
		table: nameField,
		columns: z
			.array(
				z.object({
					from: nameField.optional(),
					name: nameField,
					// Empty only for SQL Server's computed columns (checked in shared/tableDesign).
					type: z.string().max(200),
					nullable: z.boolean(),
					default: z.string().max(2000),
					comment: z.string().max(4000).optional(),
					generated: z.object({ expression: z.string().max(10_000), stored: z.boolean() }).optional(),
					identity: z.enum(['always', 'default']).optional(),
				}),
			)
			.min(1)
			.max(1000),
		primaryKey: z.array(nameField).max(32),
		indexes: z.array(z.object({ from: nameField.optional(), name: nameField, columns: z.array(nameField).max(32), unique: z.boolean() })).max(200),
		// Foreign keys, checks, unique constraints, triggers, comments and options (shared/tableDesign checks the rest).
		foreignKeys: z
			.array(
				z.object({
					from: nameField.optional(),
					name: nameField,
					columns: z.array(nameField).max(32),
					refSchema: z.string().max(500),
					refTable: z.string().max(500),
					refColumns: z.array(z.string().max(128)).max(32),
					onDelete: z.enum(['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT']),
					onUpdate: z.enum(['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT']),
					deferrable: z.enum(['', 'immediate', 'deferred']).optional(),
				}),
			)
			.max(200)
			.optional(),
		checks: z
			.array(z.object({ from: nameField.optional(), name: nameField, expression: z.string().max(10_000) }))
			.max(200)
			.optional(),
		uniques: z
			.array(z.object({ from: nameField.optional(), name: nameField, columns: z.array(nameField).max(32) }))
			.max(200)
			.optional(),
		triggers: z
			.array(
				z.object({
					from: nameField.optional(),
					name: nameField,
					timing: z.enum(['BEFORE', 'AFTER', 'INSTEAD OF']),
					events: z.array(z.enum(['INSERT', 'UPDATE', 'DELETE'])).max(3),
					updateOf: z.array(nameField).max(1000),
					forEachRow: z.boolean(),
					when: z.string().max(10_000),
					body: z.string().max(200_000),
					function: z.object({ schema: z.string().max(500), name: z.string().max(128) }).optional(),
					functionBody: z.string().max(200_000).optional(),
					enabled: z.boolean(),
				}),
			)
			.max(200)
			.optional(),
		comment: z.string().max(4000).optional(),
		options: z.object({ engine: z.string().max(64).optional(), charset: z.string().max(64).optional(), collation: z.string().max(64).optional() }).optional(),
	});
	return z.discriminatedUnion('op', [
		z.object({ op: z.literal('read'), schema: z.string().max(500), table: z.string().min(1).max(500) }),
		z.object({ op: z.literal('preview'), create: z.boolean(), design }),
		z.object({ op: z.literal('apply'), create: z.boolean(), design, expected: z.array(z.string().max(100_000)).max(5000) }),
	]);
})();

/** What a plan does, by kind and count (never names, types or defaults). */
function describePlan(plan: DesignPlan, create: boolean): string {
	if (create) return `Table created (${plan.steps.length} statement${plan.steps.length === 1 ? '' : 's'})`;
	const count = (risk: string): number => plan.steps.filter(s => s.risk === risk).length;
	const risky = [
		['dropColumn', 'columns dropped'],
		['changeType', 'types changed'],
		['dropIndex', 'indexes dropped'],
		['dropPrimaryKey', 'primary key dropped or replaced'],
		['dropForeignKey', 'foreign keys dropped or replaced'],
		['dropCheck', 'checks dropped or replaced'],
		['dropUnique', 'unique constraints dropped or replaced'],
		['dropTrigger', 'triggers dropped or replaced'],
		['changeEngine', 'engine changed'],
	]
		.map(([risk, label]) => (count(risk) ? `${label}: ${count(risk)}` : ''))
		.filter(Boolean);
	return `Table structure changed (${plan.steps.length} statement${plan.steps.length === 1 ? '' : 's'}${risky.length ? `; ${risky.join(', ')}` : ''})`;
}

/**
 * The structure editor (shared/tableDesign): reads a table's structure, previews and runs the statements
 * of a design. Main reads the current structure itself each time and runs only what the preview showed;
 * read-only connections can read, nothing else. Logs kinds and counts only.
 */
export async function tableDesign(id: string, input: unknown): Promise<DesignResponse> {
	const request = designRequestSchema.parse(input) as DesignRequest;
	const connection = connectionOf(id);
	if (!connection) throw new Error('Unknown connection');
	const { engine } = connection;
	const support = designSupport(engine);
	if (!support) throw new Error('Tables of this database can not be edited here');
	if (request.op === 'read') return { op: 'read', structure: await withSession(id, s => readStructure(s, engine, request.schema, request.table)) };
	if (connection.readOnly) throw new Error('This connection is read-only');
	const { design, create } = request;
	const plan = await withSession(id, async s => designPlan(engine, create ? null : await readStructure(s, engine, design.schema, design.table), design, s.serverVersion));
	// Routes without transactions (Cloud SQL Data API) run the statements one by one, like MySQL does anyway.
	const atomic = plan.transactional && !!sessions.get(id)?.session.transaction;
	if (request.op === 'preview') return { op: 'preview', plan: { ...plan, transactional: atomic } };
	if (plan.steps.length === 0) throw new Error('Nothing to change');
	const statements = plan.steps.map(s => s.sql);
	if (statements.length !== request.expected.length || statements.some((sql, i) => sql !== request.expected[i])) throw new Error('The table changed since the preview. Check the statements again');
	const log = connectionLog(id);
	let done = 0;
	try {
		await withSession(id, async s => {
			if (atomic && s.transaction)
				return s.transaction(async exec => {
					for (const sql of statements) {
						await exec(sql, []);
						done++;
					}
				});
			for (const sql of statements) {
				await s.query(sql, 1);
				done++;
			}
		});
	} catch (err) {
		log.warn(`Table ${create ? 'creation' : 'structure change'} failed at statement ${done + 1} of ${statements.length}${atomic ? ' (rolled back)' : done ? ` (${done} already applied)` : ''}`);
		const message = (err as Error).message;
		if (atomic || statements.length === 1) throw new Error(atomic && statements.length > 1 ? `${message} — nothing was changed (rolled back)` : message);
		throw new Error(`Statement ${done + 1} of ${statements.length} failed: ${message}${done ? ` — the ${done} statement${done === 1 ? '' : 's'} before it stay applied (this database can not roll back DDL)` : ' — nothing was changed'}`);
	}
	log.info(describePlan(plan, create));
	return { op: 'apply', plan: { ...plan, transactional: atomic } };
}

export const activity = (id: string): Promise<ActivitySession[]> =>
	withSession(id, s => {
		if (!s.activity) throw new Error('This database has no session list');
		return s.activity.sessions();
	});

/** What the product adds to the connection page (shared/platformInfo); read-only. */
export const platformInfo = (id: string): Promise<PlatformInfo> =>
	withSession(id, s => {
		if (!s.platformInfo) throw new Error('This database has nothing more to show');
		return s.platformInfo();
	});

/** The performance tab: read-only statistics, each section with its own error. Nothing is logged (statements are data). */
export const performance = (id: string, request: PerformanceRequest): Promise<PerformanceReport> =>
	withSession(id, s => {
		if (!s.performance) throw new Error('This database has no performance statistics');
		return s.performance.report(request);
	});

/** Ends another session or its statement; logs the action only, never ids or statements. */
export const stopSession = (id: string, sessionId: string, cancel: boolean): Promise<void> =>
	withSession(id, async s => {
		if (!s.activity) throw new Error('This database has no session list');
		await s.activity.stop(sessionId, cancel);
		connectionLog(id).info(cancel ? 'Session statement cancelled' : 'Session terminated');
	});

export const columnCatalog = (id: string): Promise<ColumnCatalog> => withSession(id, s => s.columnCatalog());

export const tableDetails = (id: string, schema: string, table: string): Promise<TableDetails> => withSession(id, s => s.tableDetails(schema, table));

/** The document view; logs changes by kind only, never documents. */
export const documents = (id: string, request: DocumentsRequest): Promise<DocumentsResponse> =>
	withSession(id, async s => {
		if (!s.documents) throw new Error('This database has no document view');
		const reads = request.op === 'find' || request.op === 'children';
		if (!reads && connectionOf(id)?.readOnly) throw new Error('This connection is read-only');
		const result = await s.documents(request);
		if (!reads) connectionLog(id).info(`Document ${request.op === 'insert' ? 'added' : request.op === 'delete' ? 'deleted' : 'replaced'}`);
		return result;
	});

const mongoAdminSchema = (() => {
	const name = z.string().min(1).max(500);
	const count = z.number().int().nullable();
	const validator = { validator: z.string().max(1_000_000), validationLevel: z.enum(['strict', 'moderate', 'off']), validationAction: z.enum(['error', 'warn']) };
	const action = z.discriminatedUnion('op', [
		z.object({
			op: z.literal('createCollection'),
			schema: name,
			spec: z.object({
				name: z.string().max(500),
				kind: z.enum(['plain', 'capped', 'timeseries']),
				cappedSize: count,
				cappedMax: count,
				timeField: z.string().max(1000),
				metaField: z.string().max(1000),
				granularity: z.enum(['seconds', 'minutes', 'hours']),
				expireAfterSeconds: count,
				collationLocale: z.string().max(100),
				collationStrength: count,
				...validator,
			}),
		}),
		z.object({
			op: z.literal('createIndex'),
			schema: name,
			table: name,
			spec: z.object({
				keys: z
					.array(z.object({ field: z.string().max(1000), type: z.enum(MONGO_KEY_TYPES as [string, ...string[]]) }))
					.min(1)
					.max(32),
				name: z.string().max(200),
				unique: z.boolean(),
				sparse: z.boolean(),
				expireAfterSeconds: count,
				partialFilter: z.string().max(100_000),
				hidden: z.boolean(),
			}),
		}),
		z.object({ op: z.literal('dropIndex'), schema: name, table: name, name: z.string().min(1).max(200) }),
		z.object({ op: z.literal('hideIndex'), schema: name, table: name, name: z.string().min(1).max(200), hidden: z.boolean() }),
		z.object({ op: z.literal('setValidator'), schema: name, table: name, validator: z.object(validator) }),
	]);
	return z.discriminatedUnion('op', [
		z.object({ op: z.literal('features') }),
		z.object({ op: z.literal('collection'), schema: name, table: name }),
		z.object({ op: z.literal('preview'), action }),
		z.object({ op: z.literal('apply'), action, expected: z.string().max(2_000_000) }),
	]);
})();

/** What an action did, by kind only (never names, fields or filters). */
function describeMongo(action: MongoAction): string {
	if (action.op === 'createCollection') return `Collection created (${action.spec.kind === 'plain' ? 'regular' : action.spec.kind === 'capped' ? 'capped' : 'time series'}${action.spec.validator.trim() ? ', with validator' : ''})`;
	if (action.op === 'createIndex') {
		const s = action.spec;
		const flags = [s.unique && 'unique', s.sparse && 'sparse', s.expireAfterSeconds !== null && 'TTL', s.partialFilter.trim() && 'partial', s.hidden && 'hidden'].filter(Boolean);
		return `Index created (${s.keys.length} field${s.keys.length === 1 ? '' : 's'}${flags.length ? `, ${flags.join(', ')}` : ''})`;
	}
	if (action.op === 'dropIndex') return 'Index dropped';
	if (action.op === 'hideIndex') return action.hidden ? 'Index hidden' : 'Index unhidden';
	return action.validator.validator.trim() ? 'Validator changed' : 'Validator removed';
}

/** MongoDB structure (shared/mongoAdmin): reading for everyone, changes not on read-only connections. Logs kinds only. */
export async function mongoAdmin(id: string, input: unknown): Promise<MongoAdminResponse> {
	const request = mongoAdminSchema.parse(input) as MongoAdminRequest;
	const connection = connectionOf(id);
	if (!connection) throw new Error('Unknown connection');
	if ((request.op === 'preview' || request.op === 'apply') && connection.readOnly) throw new Error('This connection is read-only');
	return withSession(id, async s => {
		if (!s.mongoAdmin) throw new Error('This database has no collection editor');
		if (request.op !== 'apply') return s.mongoAdmin(request);
		const log = connectionLog(id);
		try {
			const result = await s.mongoAdmin(request);
			log.info(describeMongo(request.action));
			return result;
		} catch (err) {
			const failed = { createCollection: 'Creating a collection', createIndex: 'Creating an index', dropIndex: 'Dropping an index', hideIndex: 'Hiding or showing an index', setValidator: 'Changing a validator' }[request.action.op];
			log.warn(`${failed} failed`);
			throw err;
		}
	});
}

/** The bucket browser of object storage; logs changes by kind and count, never keys or content. */
export const storageRequest = (id: string, request: StorageRequest, ui: StorageUi): Promise<StorageResponse> =>
	withSession(id, async s => {
		if (!s.storage) throw new Error('This connection has no buckets');
		const result = await s.storage(request, ui);
		if (result.op === 'delete') connectionLog(id).info(`Objects deleted (${result.deleted})`);
		else if (result.op === 'upload' && result.count) connectionLog(id).info(`Objects uploaded (${result.count})`);
		else if (result.op === 'mkdir') connectionLog(id).info('Folder created');
		else if (result.op === 'link') connectionLog(id).info(`Download link created (${request.op === 'link' ? request.seconds : 0}s)`);
		return result;
	});

/**
 * The cloud queue dashboard (SQS, Pub/Sub, Service Bus); writes are refused on read-only connections.
 * Logs what changed by kind, entity name and count, never message bodies or attributes.
 */
export const cloudQueueRequest = (id: string, request: CloudQueueRequest): Promise<CloudQueueResponse> =>
	withSession(id, async s => {
		if (!s.cloudQueue) throw new Error('This connection has no message queues');
		if (isCloudQueueWrite(request) && connectionOf(id)?.readOnly) throw new Error('This connection is read-only');
		const result = await s.cloudQueue(request);
		const log = connectionLog(id);
		const target = 'table' in request ? (cqNode(request.table)?.name ?? '') : '';
		if (request.op === 'send') log.info(`Message sent to ${target}`);
		else if (request.op === 'purge') log.info(`${request.deadLetter ? 'Dead-letter queue' : 'Messages'} purged: ${target}${result.op === 'purge' && result.removed !== null ? ` (${result.removed})` : ''}`);
		else if (request.op === 'peek' && request.ack && result.op === 'peek') log.info(`Messages pulled and acknowledged: ${target} (${result.messages.length})`);
		else if (request.op === 'redrive') log.info(`Dead-letter redrive started: ${target}`);
		else if (request.op === 'cancelRedrive') log.info(`Dead-letter redrive cancelled: ${target}`);
		else if (request.op === 'resubmit' && result.op === 'resubmit') log.info(`Dead-lettered messages resubmitted: ${target} (${result.moved}${result.failed ? `, ${result.failed} failed` : ''})`);
		else if (request.op === 'seek') log.info(`Subscription seeked: ${target} to ${new Date(request.time).toISOString()}`);
		return result;
	});

/** The Kafka dashboard; logs changes by kind and name (topic, group, partitions), never keys, values or headers. */
/**
 * InfluxDB and Prometheus (see shared/timeseries). Writes are refused on read-only connections here
 * as well as in the driver. Logs the kind of request and counts, never the query, points or token.
 */
export const timeseriesRequest = (id: string, request: TimeSeriesRequest): Promise<TimeSeriesResponse> =>
	withSession(id, async s => {
		if (!s.timeseries) throw new Error('This connection is no time-series database');
		const connection = connectionOf(id);
		const writes = request.op === 'write' || (request.op === 'query' && (request.language === 'lineProtocol' || (connection && !isTimeSeriesRead(request.text, tsDialect(dialectOf(connection.engine))))));
		if (writes && connection?.readOnly) throw new Error('This connection is read-only');
		const result = await s.timeseries(request);
		if (result.op === 'write') connectionLog(id).info(`Points written (${result.points})`);
		else if (request.op === 'query' && request.language === 'lineProtocol' && result.op === 'query') connectionLog(id).info(`Points written (${result.result.affected ?? 0})`);
		return result;
	});

export const kafkaRequest = (id: string, request: KafkaRequest): Promise<KafkaResponse> =>
	withSession(id, async s => {
		if (!s.kafka) throw new Error('This connection is no Kafka cluster');
		if (KAFKA_WRITES.includes(request.op) && connectionOf(id)?.readOnly) throw new Error('This connection is read-only');
		const result = await s.kafka(request);
		const log = connectionLog(id);
		if (request.op === 'produce' && result.op === 'produce') log.info(`Message produced to ${request.topic} (partition ${result.partition}, offset ${result.offset})`);
		else if (request.op === 'createTopic') log.info(`Topic created: ${request.name} (${request.partitions} partitions, replication ${request.replicationFactor})`);
		else if (request.op === 'deleteTopic') log.info(`Topic deleted: ${request.name}`);
		else if (request.op === 'resetOffsets' && result.op === 'resetOffsets')
			log.info(
				`Consumer group offsets reset: ${request.group}${request.topic ? ` on ${request.topic}` : ' (all its topics)'} to ${request.target.to === 'timestamp' ? new Date(request.target.timestamp).toISOString() : request.target.to} (${result.partitions} partitions)`,
			);
		return result;
	});

/** The NATS dashboard; logs changes by kind and name (stream, subject, bucket), never payloads, headers, keys' values or secrets. */
export const natsRequest = (id: string, request: NatsRequest, ui: NatsUi): Promise<NatsResponse> =>
	withSession(id, async s => {
		if (!s.nats) throw new Error('This connection is no NATS server');
		if (NATS_WRITES.includes(request.op) && connectionOf(id)?.readOnly) throw new Error('This connection is read-only');
		const result = await s.nats(request, ui);
		const log = connectionLog(id);
		if (request.op === 'publish') log.info(`Message published to ${request.subject}${result.op === 'publish' && result.stream ? ` (stream ${result.stream}, seq ${result.seq})` : ''}`);
		else if (request.op === 'request') log.info(`Request sent to ${request.subject}`);
		else if (request.op === 'deleteMessage') log.info(`Message deleted: ${request.stream} seq ${request.seq}`);
		else if (request.op === 'purge') log.info(`Stream purged: ${request.stream}${request.subject ? ` (subject ${request.subject})` : ''} (${result.op === 'purge' ? result.purged : '?'} messages)`);
		else if (request.op === 'kvPut') log.info(`Key/value put in ${request.bucket}`);
		else if (request.op === 'kvDelete') log.info(`Key/value ${request.purge ? 'purged' : 'deleted'} in ${request.bucket}`);
		else if (request.op === 'tailStart') log.info(`Subscribed to ${request.subject} (at most ${request.max})`);
		return result;
	});

/** RabbitMQ's queue and exchange pages; logs changes by kind (and queue or exchange name), never message bodies. */
export const brokerRequest = (id: string, request: BrokerRequest): Promise<BrokerResponse> =>
	withSession(id, async s => {
		if (!s.broker) throw new Error('This connection is no message broker');
		const result = await s.broker(request);
		const log = connectionLog(id);
		if (request.op === 'publish') log.info(`Message published to ${request.exchange || '(default exchange)'} (${result.op === 'publish' && result.routed ? 'routed' : 'not routed'})`);
		else if (request.op === 'purge') log.info(`Queue purged: ${request.name}`);
		else if (request.op === 'deleteQueue') log.info(`Queue deleted: ${request.name}`);
		else if (request.op === 'deleteExchange') log.info(`Exchange deleted: ${request.name}`);
		else if (request.op === 'createQueue') log.info(`Queue created: ${request.name} (${request.type})`);
		else if (request.op === 'createExchange') log.info(`Exchange created: ${request.name} (${request.type})`);
		else if (request.op === 'bind') log.info(`Binding added: ${request.source} → ${request.destination}`);
		else if (request.op === 'unbind') log.info(`Binding removed: ${request.source} → ${request.destination}`);
		else if (request.op === 'setPolicy') log.info(`Policy saved: ${request.policy.name}`);
		else if (request.op === 'deletePolicy') log.info(`Policy deleted: ${request.name}`);
		else if (request.op === 'move') log.info(`Messages moved: ${request.name} → ${request.target.name} (${result.op === 'move' ? result.moved : '?'}, ${request.method})`);
		else if (request.op === 'createShovel') log.info(`Shovel created: ${request.shovel.name}`);
		else if (request.op === 'restartShovel') log.info(`Shovel restarted: ${request.name}`);
		else if (request.op === 'deleteShovel') log.info(`Shovel deleted: ${request.name}`);
		else if (request.op === 'closeConnection') log.info(`Client connection closed: ${request.name}`);
		// Kinds and counts only: definitions hold settings and, for the whole server, password hashes.
		else if (request.op === 'exportDefinitions') log.info(`Definitions exported: ${request.server ? 'whole server' : `vhost ${request.vhost}`}`);
		else if (request.op === 'importDefinitions' && result.op === 'importDefinitions')
			log.info(
				`Definitions imported into ${request.vhost}${request.source ? ` (from vhost ${request.source} of the file)` : ''}: ${
					Object.entries(result.counts)
						.map(([k, n]) => `${n} ${k}`)
						.join(', ') || 'nothing'
				}`,
			);
		return result;
	});

/** The Redis key browser; logs changes by kind only, never keys or values. */
export const redisBrowse = (id: string, request: RedisRequest): Promise<RedisResponse> =>
	withSession(id, async s => {
		if (!s.redis) throw new Error('This database has no key browser');
		if (request.op === 'edit' && connectionOf(id)?.readOnly) throw new Error('This connection is read-only');
		const result = await s.redis(request);
		if (request.op === 'edit') connectionLog(id).info(`Key changed (${request.edit.op})`);
		return result;
	});

/** The key/value browser (Memcached, etcd, Consul); logs changes by kind and count only, never keys or values. */
export const kvRequest = (id: string, request: KvRequest): Promise<KvResponse> =>
	withSession(id, async s => {
		if (!s.kv) throw new Error('This connection has no key/value browser');
		if (KV_WRITES.includes(request.op) && connectionOf(id)?.readOnly) throw new Error('This connection is read-only');
		const result = await s.kv(request);
		const log = connectionLog(id);
		if (request.op === 'put') log.info(`Key ${request.onlyNew ? 'created' : 'written'}`);
		else if (request.op === 'touch') log.info('Key expiry changed');
		else if (request.op === 'delete') log.info('Key deleted');
		else if (request.op === 'deletePrefix') log.info(`Keys deleted by prefix (${result.op === 'deletePrefix' ? result.deleted : '?'})`);
		return result;
	});

/** Search engines' overview and index settings; logs changes by kind only, never their content. */
export const searchAdminRequest = (id: string, request: SearchAdminRequest): Promise<SearchAdminResponse> =>
	withSession(id, async s => {
		if (!s.searchAdmin) throw new Error('This connection has no search engine settings');
		if (SEARCH_ADMIN_WRITES.includes(request.op) && connectionOf(id)?.readOnly) throw new Error('This connection is read-only');
		const result = await s.searchAdmin(request);
		if (request.op === 'saveResource') connectionLog(id).info(`Search setting saved (${request.group}${request.id === null ? ', new' : ''})`);
		else if (request.op === 'deleteResource') connectionLog(id).info(`Search setting ${request.group === 'settings' ? 'reset' : 'deleted'} (${request.group})`);
		return result;
	});

/** Bigtable's row browser; logs changes by kind and count only, never keys or values. */
export const bigtableRequest = (id: string, request: BigtableRequest): Promise<BigtableResponse> =>
	withSession(id, async s => {
		if (!s.bigtable) throw new Error('This connection has no Bigtable browser');
		if (BIGTABLE_WRITES.includes(request.op) && connectionOf(id)?.readOnly) throw new Error('This connection is read-only');
		const result = await s.bigtable(request);
		const log = connectionLog(id);
		if (request.op === 'setCell') log.info('Cell written');
		else if (request.op === 'deleteCells') log.info(request.timestamp === null ? 'Column deleted' : 'Cell version deleted');
		else if (request.op === 'deleteRow') log.info('Row deleted');
		else if (request.op === 'deletePrefix') log.info(`Rows deleted by prefix (${result.op === 'deletePrefix' ? result.deleted : '?'})`);
		return result;
	});

/** Pauses, resumes or retries a queue (BullMQ in Redis); logs the action, never job data. */
export const queueAction = (id: string, schema: string, table: string, action: QueueAction): Promise<QueueStatus> =>
	withSession(id, async s => {
		if (!s.queueAction) throw new Error('This database has no queues');
		if (action !== 'status' && connectionOf(id)?.readOnly) throw new Error('This connection is read-only');
		const status = await s.queueAction(schema, table, action);
		if (action !== 'status') connectionLog(id).info(`Queue ${action}${status.affected !== undefined ? ` (${status.affected} jobs)` : ''}`);
		return status;
	});

/** Sets a queue's global limits or ends its rate limit; logs what was done. */
export const queueLimits = (id: string, schema: string, table: string, request: LimitsRequest): Promise<QueueStatus> =>
	withSession(id, async s => {
		if (!s.queueLimits) throw new Error('This database has no queues');
		if (connectionOf(id)?.readOnly) throw new Error('This connection is read-only');
		const status = await s.queueLimits(schema, table, request);
		connectionLog(id).info(
			request.op === 'unthrottle' ? 'Queue rate limit ended' : `Queue limits set (concurrency ${request.concurrency ?? 'none'}, rate ${request.rateLimit ? `${request.rateLimit.max}/${request.rateLimit.duration} ms` : 'none'})`,
		);
		return status;
	});

/** One job and its flow (reads only). */
export const queueJob = (id: string, schema: string, table: string, jobId: string): Promise<JobLookup> =>
	withSession(id, async s => {
		if (!s.queueJob) throw new Error('This database has no queues');
		return s.queueJob(schema, table, jobId);
	});

/** A queue's throughput per minute (reads only). */
export const queueMetrics = (id: string, schema: string, table: string, minutes: number): Promise<QueueMetrics> =>
	withSession(id, async s => {
		if (!s.queueMetrics) throw new Error('This database has no queues');
		return s.queueMetrics(schema, table, minutes);
	});

/** A queue's job schedulers: listed, removed, run once now; logs what was done, never job data. */
export const queueSchedulers = (id: string, schema: string, table: string, request: SchedulerRequest): Promise<SchedulerResponse> =>
	withSession(id, async s => {
		if (!s.queueSchedulers) throw new Error('This database has no queues');
		if (request.op !== 'list' && connectionOf(id)?.readOnly) throw new Error('This connection is read-only');
		const result = await s.queueSchedulers(schema, table, request);
		if (request.op !== 'list') connectionLog(id).info(`Job scheduler ${request.op === 'remove' ? 'removed' : 'run now'}`);
		return result;
	});

/** Columns and key of a table, and whether (or why not) its rows can be edited. */
export const tableShape = (id: string, schema: string, table: string): Promise<TableShape> =>
	withSession(id, async s => {
		const shape = await s.tableInfo(schema, table);
		const readOnly = connectionOf(id)?.readOnly ? 'connection' : shape.kind === 'view' ? 'view' : shape.primaryKey.length === 0 ? 'noPrimaryKey' : !s.transaction && !s.native?.apply ? 'route' : undefined;
		return { ...shape, ...(readOnly ? { readOnly } : {}) } as TableShape;
	});

/** The statements saving would run, with the values written in, for the preview. */
export async function previewChanges(id: string, engine: Connection['engine'], schema: string, table: string, changes: TableChanges): Promise<string[]> {
	const shape = await tableShape(id, schema, table);
	if (shape.readOnly) throw new Error('This table can not be edited');
	const own = nativeOf(id)?.preview;
	if (own) return withSession(id, async () => own(schema, table, shape, changes));
	return buildStatements(engine, schema, table, shape, changes).map(s => `${inlineParams(engine, s.sql, s.params)};`);
}

/** Saves edits of a table's rows in one transaction; all or nothing. */
export async function applyChanges(id: string, engine: Connection['engine'], schema: string, table: string, changes: TableChanges): Promise<void> {
	const log = connectionLog(id);
	try {
		await withSession(id, async s => {
			const shape = await tableShape(id, schema, table);
			if (s.native?.apply && !shape.readOnly) return s.native.apply(schema, table, shape, changes);
			if (shape.readOnly || !s.transaction) throw new Error('This table can not be edited');
			const statements = buildStatements(engine, schema, table, shape, changes);
			await s.transaction(exec => runStatements(exec, statements));
		});
		// Counts only: the log never holds data or statements.
		log.info(`Saved changes: ${changes.updates.length} updated, ${changes.inserts.length} added, ${changes.deletes.length} deleted`);
	} catch (err) {
		log.warn(`Saving changes failed: ${(err as Error).message}`);
		throw err;
	}
}

const CLOSE_TIMEOUT_MS = 2000;

export async function disconnect(id: string): Promise<void> {
	identCatalogs.delete(id);
	// A connect still running is aborted; it cleans up after itself.
	const attempt = attempts.get(id);
	if (attempt) {
		attempts.delete(id);
		attempt.abort();
	}
	await Promise.all(beforeDisconnect.map(hook => hook(id).catch(() => undefined)));
	const open = sessions.get(id);
	if (!open) return;
	sessions.delete(id);
	connectionLog(id).info('Disconnected');
	// A broken connection may never answer its close (pg's end() hangs then), so it gets a time limit;
	// the tunnel behind it is closed either way.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${CLOSE_TIMEOUT_MS / 1000} s`)), CLOSE_TIMEOUT_MS)));
	try {
		await Promise.race([open.session.close(), timeout]);
	} catch (err) {
		connectionLog(id).warn(`Could not close the connection cleanly: ${describe(err)}`);
	} finally {
		clearTimeout(timer);
		open.endpoint.dispose?.();
	}
}

/** On lock and quit: nothing may stay connected without an unlocked vault. */
export async function disconnectAll(): Promise<void> {
	await Promise.all([...new Set([...sessions.keys(), ...attempts.keys()])].map(disconnect));
}
