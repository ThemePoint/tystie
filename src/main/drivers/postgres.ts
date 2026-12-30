import pg from 'pg';
import { postgresActivity, redshiftActivity } from './activity';
import Cursor from 'pg-cursor';
import type { BoundStatement } from '../../shared/sqlParams';
import type { Connection, QueryResult } from '../../shared/ipc';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, queryResult, type Driver, type DriverCursor, type Endpoint, type DriverSession, type NativeTables } from './types';
import type { PlatformInfo } from '../../shared/platformInfo';
import { postgresCatalog, toGroups, type Catalog, type PgFlavor, type Run } from './catalog';
import { infoSchemaCatalog } from './infoSchema';
import type { Activity } from './activity';
import { cockroachPerformance, postgresPerformance, type Performance } from './performance';
import { PERF_TIMEOUT_MS } from '../../shared/performance';
import log from '../logger';
import { nodeTls, tlsOf } from './tls';
import { timescaleCatalog } from './timescale';

// int8 (bigint) as number: row counts and sizes fit comfortably.
pg.types.setTypeParser(20, value => Number(value));
// Dates and times as the server sends them: no time zone shift, no lost precision.
for (const oid of [1082, 1083, 1114, 1184, 1266]) pg.types.setTypeParser(oid, value => value);

/** libpq's sslmode → node-postgres `ssl`. */
function sslFor(mode: string | undefined): pg.ClientConfig['ssl'] {
	switch (mode?.toLowerCase()) {
		case 'require':
		case 'prefer':
		case 'allow':
			return { rejectUnauthorized: false };
		case 'verify-ca':
		case 'verify-full':
			return { rejectUnauthorized: true };
		default:
			return false;
	}
}

const dq = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** Statements that produce rows; anything else runs as a plain query (and reports affected rows). */
const RETURNS_ROWS = /^\s*(\(\s*)*(select|with|values|table|show|explain)\b/i;

/** First `limit` rows of a statement, read through a cursor that is closed afterwards. */
function readPage(client: pg.Client, sql: string, limit: number, values: unknown[] = []): Promise<{ fields: string[]; rows: unknown[][] }> {
	const cursor = client.query(new Cursor<unknown[]>(sql, values, { rowMode: 'array' }));
	return new Promise((resolve, reject) => {
		cursor.read(limit, (err, rows, result) => {
			const fields = (result as pg.QueryResult | undefined)?.fields?.map(f => f.name) ?? [];
			cursor.close(() => (err ? reject(err) : resolve({ fields, rows: rows ?? [] })));
		});
	});
}

/** Number types (int2, int4, int8, oid, float4, float8, numeric): written as numbers by exports. */
const NUMERIC_TYPES = new Set([20, 21, 23, 26, 700, 701, 1700]);
/** Cursor connections kept for the next console run, and for how long. */
const SPARE_CLIENTS = 2;
const SPARE_IDLE_MS = 60_000;
/** A broken connection may never answer (pg's end() and close() hang then). */
const within = <T>(work: Promise<T>, ms: number): Promise<T | undefined> => Promise.race([work, new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), ms))]);

/**
 * What differs between PostgreSQL and the databases that speak its protocol: catalog queries, how the
 * version reads and what the server offers. Everything else (connecting, cursors, cancel) is shared.
 */
export interface PgVariant {
	/** Version text for the header, from `select version()`. */
	version(raw: string): string;
	catalog(run: Run): Catalog;
	activity?(run: Run): Activity;
	/** The performance tab; `inspect` runs read-only with a timeout. */
	performance?(inspect: Run): Performance;
	/** Database to log in to when the connection names none. */
	defaultDatabase: string;
	/** `set session characteristics as transaction read only` is understood. */
	readOnlySession: boolean;
	/** TLS when the connection sets none (no own settings, no sslmode): hosted services that require it. */
	tls?: 'verify' | 'prefer';
	/** Read instead of `select version()` for the header, as column `v` (QuestDB's build). */
	versionSql?: string;
	/** No pg_cancel_backend: statements can not be cancelled. */
	noCancel?: true;
	/** What the product adds on the connection page (see shared/platformInfo). */
	platformInfo?(run: Run): () => Promise<PlatformInfo>;
	/**
	 * Materialize: SUBSCRIBE never ends. In the console it is read for this many seconds through a cursor
	 * (the snapshot and the changes so far, with mz_timestamp and mz_diff), then closed.
	 */
	subscribeSeconds?: number;
	/** Own reads of a table's rows (QuestDB pages with LIMIT lo, hi). */
	native?(run: Run, read: (sql: string, maxRows: number) => Promise<QueryResult>): NativeTables;
}

const pgVariant = (flavor: PgFlavor, label: string, pattern: RegExp): PgVariant => ({
	version: raw => `${label} ${pattern.exec(raw)?.[1] ?? ''}`.trim(),
	catalog: run => postgresCatalog(run, flavor),
	activity: run => postgresActivity(run, flavor),
	performance: inspect => (flavor === 'cockroach' ? cockroachPerformance(inspect) : postgresPerformance(inspect)),
	defaultDatabase: flavor === 'cockroach' ? 'defaultdb' : 'postgres',
	readOnlySession: true,
});

export const POSTGRES = pgVariant('postgres', 'PostgreSQL', /PostgreSQL ([\d.]+(?:\w+\d*)?)/);
export const COCKROACH = pgVariant('cockroach', 'CockroachDB', /CockroachDB \w+ (v[\d.]+)/);
export const GREENPLUM: PgVariant = { ...pgVariant('postgres', 'Greenplum', /Greenplum Database ([\d.]+)/) };

/** PostgreSQL itself, distributed or hosted: its version with the product's name. */
const hostedPostgres = (product: string, tls?: PgVariant['tls']): PgVariant => ({ ...POSTGRES, version: raw => `${POSTGRES.version(raw)} (${product})`, ...(tls ? { tls } : {}) });
export const TIMESCALE: PgVariant = { ...hostedPostgres('TimescaleDB'), catalog: run => timescaleCatalog(run, postgresCatalog(run)) };
/** Neon finds the endpoint by the host name it reads from TLS (SNI); its certificates are public ones. */
export const NEON = hostedPostgres('Neon', 'verify');
export const SUPABASE = hostedPostgres('Supabase', 'verify');
/** AlloyDB's server certificates come from the cluster's own CA: encrypted, checked only with a CA file. */
export const ALLOYDB = hostedPostgres('AlloyDB', 'prefer');
/**
 * YugabyteDB's YSQL: PostgreSQL's query layer (11 or 15) on DocDB. The catalog and pg_stat_activity
 * work; pg_stat_statements and the index statistics mean little there, so no performance tab.
 */
export const YUGABYTE: PgVariant = {
	...pgVariant('postgres', 'YugabyteDB', /-YB-([\d.]+)/),
	performance: undefined,
	defaultDatabase: 'yugabyte',
};

/**
 * Amazon Redshift: PostgreSQL 8.0's protocol, but its own catalog (no pg_index, identity or partitions),
 * so the standard information_schema plus Redshift's system views. Not testable locally.
 */
export const REDSHIFT: PgVariant = {
	version: raw => `Amazon Redshift ${/Redshift ([\d.]+)/.exec(raw)?.[1] ?? ''}`.trim(),
	catalog: run =>
		infoSchemaCatalog(run, {
			hidden: ['pg_catalog', 'information_schema', 'pg_internal', 'pg_automv', 'catalog_history', 'pg_auto_copy', 'pg_mv', 'pg_s3', 'pg_toast'],
			defaultSchema: 'public',
			// svv_table_info: size in 1 MB blocks.
			tableStats: () => run(`select "schema", "table" as name, coalesce(tbl_rows, 0) as rows, coalesce(size, 0) * 1048576 as size from svv_table_info`),
			ddl: async (schema, table) => {
				const rows = await run(`show table ${dq(schema)}.${dq(table)}`);
				return String(Object.values(rows[0] ?? {})[0] ?? '');
			},
			objects: async () => toGroups(await run(`select 'role' as kind, usename as name, case when usesuper then 'superuser' end as detail from pg_user`)),
		}),
	activity: run => redshiftActivity(run),
	defaultDatabase: 'dev',
	readOnlySession: false,
};

export const postgresDriver: Driver = pgDriver(POSTGRES);

export function pgDriver(variant: PgVariant): Driver {
	return {
		async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
			const own = tlsOf(endpoint);
			/** `prefer` found a server without TLS: plain from then on (also for the cancelling connection). */
			let plain = false;
			const ssl = (): pg.ClientConfig['ssl'] => {
				// The Cloud SQL connector's socket is TLS already.
				if (endpoint.stream) return false;
				if (!own) {
					const sslmode = param(connection, 'sslmode');
					if (sslmode || !variant.tls || plain) return sslFor(sslmode);
					return nodeTls({ mode: variant.tls === 'verify' ? 'verify-full' : 'require' }, endpoint.servername);
				}
				return own.mode === 'disable' || plain ? false : nodeTls(own, endpoint.servername);
			};
			const config = (): pg.ClientConfig => ({
				host: endpoint.host ?? connection.host,
				port: endpoint.port ?? connection.port,
				user: endpoint.user ?? (connection.user || undefined),
				// Without a password node-postgres falls back to ~/.pgpass (auth `pgpass`) or trust auth.
				password: endpoint.password,
				database: connection.database || variant.defaultDatabase,
				stream: endpoint.stream,
				ssl: ssl(),
				connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
				application_name: 'tystie',
			});
			const connectClient = async (): Promise<pg.Client> => {
				const c = new pg.Client(config());
				// A dropped connection must not crash main; the next call reports the error.
				c.on('error', () => undefined);
				await c.connect();
				return c;
			};
			let client: pg.Client;
			try {
				client = await connectClient();
			} catch (err) {
				const prefers = own ? own.mode === 'prefer' : variant.tls === 'prefer' && !param(connection, 'sslmode');
				if (!prefers || !/does not support SSL/i.test((err as Error).message)) throw err;
				plain = true;
				client = await connectClient();
			}
			// A product's own version query may be missing in older releases: then version() as everywhere.
			const version = variant.versionSql ? await client.query<{ v: string }>(variant.versionSql).catch(() => client.query<{ v: string }>('select version() as v')) : await client.query<{ v: string }>('select version() as v');
			// Read-only connections: the server refuses writes too, not only tystie (where it can).
			if (connection.readOnly && variant.readOnlySession) await client.query('set session characteristics as transaction read only');
			else if (connection.readOnly) log.warn('Read-only: this server has no read-only sessions; only tystie blocks writes');
			// One client runs one query at a time; the catalog's parallel queries are queued.
			let queue: Promise<unknown> = Promise.resolve();
			const serial = <T>(task: () => Promise<T>): Promise<T> => {
				const next = queue.then(task, task);
				queue = next.catch(() => undefined);
				return next;
			};
			const run = (sql: string): Promise<Record<string, unknown>[]> => serial(async () => (await client.query(sql)).rows);
			/**
			 * The performance tab's reads: in a read-only transaction with a statement timeout. A console's open
			 * transaction is left as it was: the read runs in a savepoint that is rolled back afterwards
			 * (also undoing the timeout), so a failing read can not abort the user's transaction.
			 */
			const inspect = (sql: string): Promise<Record<string, unknown>[]> =>
				serial(async () => {
					const status = client.getTransactionStatus();
					if (status === 'E') throw new Error('A console has a failed transaction open. Roll it back first');
					const inTransaction = status === 'T';
					await client.query(inTransaction ? 'savepoint tystie_inspect' : 'begin transaction read only');
					try {
						await client.query(`set local statement_timeout = ${PERF_TIMEOUT_MS}`);
						return (await client.query(sql)).rows;
					} finally {
						await client.query(inTransaction ? 'rollback to savepoint tystie_inspect; release savepoint tystie_inspect' : 'rollback').catch(() => undefined);
					}
				});
			/** Asks the server to stop what backend `pid` runs, from a second, short-lived connection (as psql does). */
			const cancelBackend = async (pid: number | undefined): Promise<void> => {
				if (!pid) return;
				const canceller = new pg.Client(config());
				canceller.on('error', () => undefined);
				await canceller.connect();
				try {
					await canceller.query('select pg_cancel_backend($1)', [pid]);
				} finally {
					await canceller.end().catch(() => undefined);
				}
			};
			/**
			 * Console cursors read on connections of their own: an open cursor holds its connection (and, outside
			 * a transaction, a snapshot) until it is closed, so on the shared client it would hold up every other
			 * statement. A few are kept for the next run, with the search_path they were opened with.
			 */
			let ended = false;
			const spare: { client: pg.Client; timer: ReturnType<typeof setTimeout> }[] = [];
			const searchPaths = new WeakMap<pg.Client, { own: string; schema: string | null }>();
			const cursorClient = async (): Promise<pg.Client> => {
				const kept = spare.pop();
				if (kept) {
					clearTimeout(kept.timer);
					return kept.client;
				}
				const c = await connectClient();
				try {
					if (connection.readOnly && variant.readOnlySession) await c.query('set session characteristics as transaction read only');
					const shown = await c.query('show search_path');
					searchPaths.set(c, { own: String(Object.values(shown.rows[0] ?? {})[0] ?? '').trim(), schema: null });
				} catch (err) {
					void c.end().catch(() => undefined);
					throw err;
				}
				return c;
			};
			const release = (c: pg.Client, healthy: boolean): void => {
				if (!healthy || ended || spare.length >= SPARE_CLIENTS || c.getTransactionStatus() !== 'I')
					return void within(
						c.end().catch(() => undefined),
						2000,
					);
				const entry = {
					client: c,
					timer: setTimeout(() => {
						spare.splice(spare.indexOf(entry), 1);
						void within(
							c.end().catch(() => undefined),
							2000,
						);
					}, SPARE_IDLE_MS),
				};
				entry.timer.unref?.();
				spare.push(entry);
			};
			const openCursor = async (sql: string, options: { bound?: BoundStatement; schema: string | null }): Promise<DriverCursor | null> => {
				if (!RETURNS_ROWS.test(sql)) return null;
				const c = await cursorClient();
				let healthy = true;
				try {
					const path = searchPaths.get(c);
					if (path && path.schema !== options.schema) {
						await c.query(`set search_path to ${options.schema ? [dq(options.schema), path.own].filter(Boolean).join(', ') : path.own || 'default'}`);
						path.schema = options.schema;
					}
				} catch (err) {
					release(c, false);
					throw err;
				}
				const notices: string[] = [];
				const onNotice = (n: { severity?: string; message?: string }): void => void (notices.length < 200 && notices.push(`${n.severity ?? 'NOTICE'}: ${n.message ?? ''}`));
				c.on('notice', onNotice);
				const cursor = c.query(new Cursor<unknown[]>(sql, options.bound?.values ?? [], { rowMode: 'array' }));
				let columns: string[] = [];
				let numeric: boolean[] = [];
				let closed = false;
				const close = async (): Promise<void> => {
					if (closed) return;
					closed = true;
					c.removeListener('notice', onNotice);
					const done = await within(new Promise<boolean>(resolve => cursor.close(err => resolve(!err))), 2000);
					release(c, healthy && done === true);
				};
				return {
					read: n =>
						new Promise((resolve, reject) => {
							cursor.read(n, (err, rows, result) => {
								if (err) {
									// The read failed (or was cancelled): this connection is not kept.
									healthy = false;
									return reject(err);
								}
								const fields = (result as pg.QueryResult | undefined)?.fields ?? [];
								if (fields.length) {
									columns = fields.map(f => f.name);
									numeric = fields.map(f => NUMERIC_TYPES.has(f.dataTypeID));
								}
								resolve({ columns, numeric, rows: rows ?? [], ...(notices.length ? { notices: notices.splice(0) } : {}) });
							});
						}),
					cancel: variant.noCancel ? async () => undefined : () => cancelBackend((c as unknown as { processID?: number }).processID),
					close,
				};
			};
			const catalog = variant.catalog(run);
			// NOTICE, WARNING, … sent while a console statement runs; handed back with its result.
			const notices: string[] = [];
			client.on('notice', n => void (notices.length < 200 && notices.push(`${n.severity ?? 'NOTICE'}: ${n.message ?? ''}`)));
			const withNotices = (result: QueryResult): QueryResult => (notices.length ? { ...result, notices: notices.splice(0) } : result);
			/** search_path before a console switched it, restored for statements without schema. */
			let ownSearchPath: string | undefined;
			return {
				serverVersion: variant.version(version.rows[0]?.v ?? ''),
				ping: async () => void (await serial(() => client.query('select 1'))),
				listSchemas: () => catalog.schemas(),
				listObjects: () => catalog.objects(),
				tableInfo: (schema, table) => catalog.tableInfo(schema, table),
				diagram: schema => catalog.diagram(schema),
				tableDetails: (schema, table) => catalog.tableDetails(schema, table),
				columnCatalog: () => catalog.columns(),
				activity: variant.activity?.(run),
				performance: variant.performance?.(inspect),
				...(variant.platformInfo ? { platformInfo: variant.platformInfo(run) } : {}),
				...(variant.native
					? {
							native: variant.native(run, (sql, maxRows) =>
								serial(async () => {
									const started = Date.now();
									const { fields, rows } = await readPage(client, sql, maxRows + 1);
									return queryResult(fields, rows, started, undefined, maxRows);
								}),
							),
						}
					: {}),
				transaction: work =>
					serial(async () => {
						await client.query('begin');
						try {
							await work(async (sql, params) => (await client.query(sql, params)).rowCount ?? 0);
							await client.query('commit');
						} catch (err) {
							await client.query('rollback').catch(() => undefined);
							throw err;
						}
					}),
				useSchema: schema =>
					serial(async () => {
						if (ownSearchPath === undefined) {
							if (schema === null) return;
							const shown = await client.query('show search_path');
							ownSearchPath = String(Object.values(shown.rows[0] ?? {})[0] ?? '').trim();
						}
						const path = schema === null ? ownSearchPath : [dq(schema), ownSearchPath].filter(Boolean).join(', ');
						await client.query(`set search_path to ${path || 'default'}`);
					}),
				bindsParams: true,
				async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement) {
					const started = Date.now();
					// Bound values go as parameters of the extended protocol (pg sends arrays as array literals).
					const values = bound?.values;
					if (variant.subscribeSeconds && /^\s*subscribe\b/i.test(sql)) {
						const seconds = variant.subscribeSeconds;
						return serial(async () => {
							// Inside the console's own transaction the cursor stays in it; else in one of its own.
							const own = client.getTransactionStatus() === 'I';
							if (own) await client.query('begin');
							try {
								await client.query(`declare tystie_subscribe cursor for ${sql.trim().replace(/;\s*$/, '')}`);
								const fetched = (await client.query({ text: `fetch ${Math.floor(maxRows) + 1} tystie_subscribe with (timeout = '${seconds}s')`, rowMode: 'array' })) as unknown as pg.QueryArrayResult;
								await client.query('close tystie_subscribe').catch(() => undefined);
								const result = queryResult(
									fetched.fields.map(f => f.name),
									fetched.rows,
									started,
									undefined,
									maxRows,
								);
								return { ...result, notices: [`SUBSCRIBE read for ${seconds} s: the snapshot and the changes so far (mz_diff +1 added, -1 removed)`] };
							} finally {
								if (own) await client.query('commit').catch(() => client.query('rollback').catch(() => undefined));
							}
						});
					}
					// Reads go through a cursor, so `select * from huge_table` fetches one page, not everything.
					if (RETURNS_ROWS.test(sql)) {
						try {
							const { fields, rows } = await serial(() => {
								notices.length = 0;
								return readPage(client, sql, maxRows + 1, values);
							});
							return withNotices(queryResult(fields, rows, started, undefined, maxRows));
						} catch (err) {
							// Several statements can't be prepared; they run as a plain query below.
							if (values || !/multiple commands/i.test((err as Error).message)) throw err;
						}
					}
					const results = (await serial(() => {
						notices.length = 0;
						return client.query({ text: sql, rowMode: 'array', ...(values ? { values } : {}) });
					})) as unknown as pg.QueryArrayResult | pg.QueryArrayResult[];
					// Several statements give one result each; the last one is what the user wants to see.
					const last = Array.isArray(results) ? results[results.length - 1] : results;
					const fields = (last?.fields ?? []).map(f => f.name);
					return withNotices(queryResult(fields, last?.rows ?? [], started, fields.length === 0 && typeof last?.rowCount === 'number' ? last.rowCount : undefined, maxRows));
				},
				openCursor,
				// The running statement is cancelled from a second, short-lived connection (as psql does).
				...(variant.noCancel ? {} : { cancel: () => cancelBackend((client as unknown as { processID?: number }).processID) }),
				close: async () => {
					ended = true;
					for (const { client: c, timer } of spare.splice(0)) {
						clearTimeout(timer);
						void within(
							c.end().catch(() => undefined),
							2000,
						);
					}
					await client.end();
				},
			};
		},
	};
}
