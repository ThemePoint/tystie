import net from 'node:net';
import mysql from 'mysql2/promise';
import { mysqlActivity } from './activity';
import { mysqlPerformance } from './performance';
import { PERF_TIMEOUT_MS } from '../../shared/performance';
import type { Connection as CoreConnection, FieldPacket } from 'mysql2';
import type { Connection, QueryResult } from '../../shared/ipc';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, type Driver, type Endpoint, type DriverSession, type Exec, queryResult } from './types';
import { mysqlCatalog, type Catalog, type Run } from './catalog';
import type { PlatformInfo } from '../../shared/platformInfo';
import { DORIS, STARROCKS, VITESS } from './mysqlCompatible';
import { tlsOf } from './tls';
import type { BoundStatement } from '../../shared/sqlParams';
import { isReadStatement } from '../../shared/sqlStatements';

/**
 * Like the mysql CLI: `sslMode` DISABLED | PREFERRED (default) | REQUIRED | VERIFY_CA | VERIFY_IDENTITY;
 * `ssl=true` / `useSSL=true` mean REQUIRED, `ssl=false` / `useSSL=false` DISABLED.
 * PREFERRED encrypts when the server offers TLS (MySQL 8 always does) and falls back otherwise.
 */
function sslModeOf(connection: Connection): 'DISABLED' | 'PREFERRED' | 'REQUIRED' | 'VERIFY' {
	const mode = param(connection, 'sslMode')?.toUpperCase();
	if (mode === 'VERIFY_CA' || mode === 'VERIFY_IDENTITY') return 'VERIFY';
	if (mode === 'REQUIRED') return 'REQUIRED';
	if (mode === 'DISABLED') return 'DISABLED';
	const flag = (param(connection, 'ssl') ?? param(connection, 'useSSL'))?.toLowerCase();
	if (flag === 'true' || flag === '1') return 'REQUIRED';
	if (flag === 'false' || flag === '0') return 'DISABLED';
	return 'PREFERRED';
}

/** The URL sets TLS (sslMode, ssl, useSSL). */
const hasTlsParams = (connection: Connection): boolean => ['sslMode', 'ssl', 'useSSL'].some(name => param(connection, name) !== undefined);

/** The connection's own SSL modes in the words of the mysql CLI. */
const OWN_MODES = { disable: 'DISABLED', prefer: 'PREFERRED', require: 'REQUIRED', 'verify-ca': 'VERIFY_CA', 'verify-full': 'VERIFY_IDENTITY' } as const;

/**
 * What differs between MySQL and the databases that speak its protocol (shared/platforms: variantOf
 * mysql). `readOnlySession`: `set session transaction read only` is understood. `tls`: the mode when
 * the connection sets none (default PREFERRED). `activity`: the session list (processlist, KILL).
 */
export interface MysqlVariant {
	version(raw: string): string;
	readOnlySession: boolean;
	tls?(host: string): 'DISABLED' | 'PREFERRED' | 'VERIFY_IDENTITY';
	activity: boolean;
	performance: boolean;
	/** Read instead of `select version()` for the header, as column `v` (StarRocks: current_version()). */
	versionSql?: string;
	/** A catalog of its own (StarRocks' catalogs, Vitess' keyspaces); default mysqlCatalog. */
	catalog?(run: Run, database: string | undefined): Catalog;
	/** What the product adds on the connection page (see shared/platformInfo). */
	platformInfo?(run: Run, connection: Connection, endpoint: Endpoint): () => Promise<PlatformInfo>;
	/**
	 * Names the server gives for databases that are not the ones to query (Vitess: the shard's backing
	 * database `vt_<keyspace>_<shard>` in information_schema and database()), mapped back to those
	 * (the keyspace). Applied to schema columns of every result, so foreign keys, structure and the
	 * console's catalog queries name the keyspace too. Read once on connect.
	 */
	schemaAlias?(run: Run, connection: Connection): Promise<(name: string) => string>;
}

/** Result columns that hold a database name (information_schema's *_schema, database(), SHOW's Db). */
const SCHEMA_COLUMN = /(^|_)(schema|db|database)$|^database\(\)$/i;
const MYSQL: MysqlVariant = {
	version: raw => `${/mariadb/i.test(raw) ? 'MariaDB' : 'MySQL'} ${raw.replace(/-MariaDB.*$/i, '')}`.trim(),
	readOnlySession: true,
	activity: true,
	performance: true,
};
const MYSQL_VARIANTS: Partial<Record<Connection['engine'], MysqlVariant>> = {
	// `8.0.11-TiDB-v7.5.1`: TiDB's processlist and KILL work (global kill since 6.1), performance_schema is mostly empty.
	// TiDB Cloud requires TLS (public certificates); a self-hosted TiDB has none by default, and asking a
	// server without TLS for it makes mysql2 trip over TiDB's answer (an uncaught packet error).
	tidb: {
		version: raw => `TiDB ${/-TiDB-(v[\w.-]+)/.exec(raw)?.[1] ?? raw}`,
		readOnlySession: false,
		tls: host => (/\.tidbcloud\.com$/i.test(host) ? 'VERIFY_IDENTITY' : 'DISABLED'),
		activity: true,
		performance: false,
	},
	// Vitess: the session list is vtgate's, not the database's; TLS is required (public certificates).
	planetscale: { version: raw => `PlanetScale (MySQL ${raw.replace(/-.*$/, '')})`, readOnlySession: false, tls: () => 'VERIFY_IDENTITY', activity: false, performance: false },
	// SingleStore Cloud (*.svc.singlestore.com) requires TLS with public certificates; self-hosted: TLS if offered.
	singlestore: { version: raw => `SingleStore (MySQL ${raw})`, readOnlySession: false, tls: host => (/\.svc\.singlestore\.com$/i.test(host) ? 'VERIFY_IDENTITY' : 'PREFERRED'), activity: false, performance: false },
	starrocks: STARROCKS,
	doris: DORIS,
	vitess: VITESS,
};

const noTlsOnServer = (err: unknown): boolean => /does not support secure connection|HANDSHAKE_NO_SSL_SUPPORT/i.test(`${(err as { code?: string }).code ?? ''} ${(err as Error).message ?? ''}`);

interface Streamed {
	fields: string[] | null;
	rows: unknown[][];
	truncated: boolean;
	affected?: number;
}

/** Runs a statement row by row: the first `maxRows` rows are kept (reads are limited by the server, see `query`). */
function streamQuery(core: CoreConnection, sql: string, maxRows: number, bound?: BoundStatement): Promise<Streamed> {
	return new Promise((resolve, reject) => {
		const out: Streamed = { fields: null, rows: [], truncated: false };
		// With values: a server-side prepared statement (COM_STMT_EXECUTE), the values never become SQL text.
		const query = bound ? core.execute({ sql, values: mysqlValues(bound), rowsAsArray: true }) : core.query({ sql, rowsAsArray: true });
		// Statements without a result set report `fields` as undefined.
		query.on('fields', (fields: FieldPacket[] | undefined) => {
			if (fields) Object.assign(out, { fields: fields.map(f => f.name), rows: [], truncated: false });
		});
		query.on('result', (row: unknown) => {
			if (!Array.isArray(row)) out.affected = (row as { affectedRows?: number }).affectedRows;
			else if (out.rows.length < maxRows) out.rows.push(row);
			else out.truncated = true;
		});
		query.on('error', reject);
		query.on('end', () => resolve(out));
	});
}

/** Values for a prepared statement. MySQL binds no lists, and integers as text so `LIMIT ?` works. */
function mysqlValues(bound: BoundStatement): (string | number | boolean | null)[] {
	return bound.values.map(v => {
		if (Array.isArray(v)) throw new Error('MySQL cannot bind a list. Use one parameter per value, e.g. in (:a, :b)');
		return typeof v === 'number' && Number.isInteger(v) ? String(v) : v;
	});
}

export const mysqlDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const variant = MYSQL_VARIANTS[connection.engine] ?? MYSQL;
		const own = tlsOf(endpoint);
		const mode = own ? OWN_MODES[own.mode] : variant.tls && !hasTlsParams(connection) ? variant.tls(endpoint.servername ?? connection.host ?? '') : sslModeOf(connection);
		const verify = mode === 'VERIFY' || mode === 'VERIFY_CA' || mode === 'VERIFY_IDENTITY';
		type Ssl = Exclude<mysql.ConnectionOptions['ssl'], string | undefined>;
		const ssl = (): Ssl =>
			({
				...(own?.ca ? { ca: own.ca } : {}),
				...(own?.cert ? { cert: own.cert } : {}),
				...(own?.key ? { key: own.key } : {}),
				...(own?.passphrase ? { passphrase: own.passphrase } : {}),
				rejectUnauthorized: verify,
				// mysql2 checks the host name only when told to.
				...(mode === 'VERIFY_IDENTITY' ? { verifyIdentity: true } : {}),
			}) as Ssl;
		// mysql2 checks the certificate against `host`: through a tunnel that is the database's own name,
		// while the socket goes to the tunnel's local end.
		const tunnelName = endpoint.tunneled && endpoint.servername && !net.isIP(endpoint.servername) && mode === 'VERIFY_IDENTITY' ? endpoint.servername : undefined;
		const options = (withTls: boolean): mysql.ConnectionOptions => ({
			host: tunnelName ?? endpoint.host ?? connection.host,
			// Dates and times as the server sends them, without a time zone shift.
			dateStrings: true,
			port: endpoint.port ?? connection.port,
			user: endpoint.user ?? (connection.user || undefined),
			password: endpoint.password,
			database: connection.database || undefined,
			stream: endpoint.stream ?? (tunnelName ? () => net.connect({ host: endpoint.host ?? '127.0.0.1', port: endpoint.port ?? 3306 }) : undefined),
			ssl: endpoint.stream || !withTls ? undefined : ssl(),
			allowPublicKeyRetrieval: param(connection, 'allowPublicKeyRetrieval')?.toLowerCase() === 'true',
			// IAM / Entra tokens are sent as clear-text password (inside TLS, see `ssl`).
			...(endpoint.cleartextPassword ? { authPlugins: { mysql_clear_password: () => () => Buffer.from(`${endpoint.password ?? ''}\0`) } } : {}),
			connectTimeout: CONNECT_TIMEOUT_MS,
			supportBigNumbers: true,
			// Shown in the server's session list (performance_schema.session_connect_attrs), like the mysql client's own.
			connectAttributes: { program_name: 'tystie' },
		});
		// The options that worked, for the second connection that cancels a statement.
		let used = options(false);
		const connectWith = async (): Promise<mysql.Connection> => {
			if (mode === 'DISABLED' || endpoint.stream) return mysql.createConnection(used);
			try {
				used = options(true);
				return await mysql.createConnection(used);
			} catch (err) {
				if (mode === 'PREFERRED' && noTlsOnServer(err)) return mysql.createConnection((used = options(false)));
				throw err;
			}
		};
		const conn = await connectWith();
		conn.on('error', () => undefined);
		const versionOf = async (sql: string): Promise<mysql.RowDataPacket | undefined> => (await conn.query<mysql.RowDataPacket[]>(sql))[0][0];
		// A product's own version query may be missing in older releases: then version() as everywhere.
		const version = variant.versionSql ? await versionOf(variant.versionSql).catch(() => versionOf('select version() as v')) : await versionOf('select version() as v');
		const isMaria = /mariadb/i.test(String(version?.v));
		if (connection.readOnly && variant.readOnlySession) await conn.query('set session transaction read only');
		const rawRun = async (sql: string): Promise<Record<string, unknown>[]> => (await conn.query<mysql.RowDataPacket[]>(sql))[0];
		const alias = variant.schemaAlias ? await variant.schemaAlias(rawRun, connection).catch(() => undefined) : undefined;
		const run = !alias
			? rawRun
			: async (sql: string): Promise<Record<string, unknown>[]> => {
					const rows = await rawRun(sql);
					return Array.isArray(rows) ? rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'string' && SCHEMA_COLUMN.test(k) ? alias(v) : v]))) : rows;
				};
		/** The same in a statement's result (the console, the data page's helpers that go through query). */
		const aliased = (out: Streamed): Streamed => {
			if (!alias || !out.fields) return out;
			const at = out.fields.flatMap((f, i) => (SCHEMA_COLUMN.test(f) ? [i] : []));
			if (!at.length) return out;
			return { ...out, rows: out.rows.map(r => r.map((v, i) => (typeof v === 'string' && at.includes(i) ? alias(v) : v))) };
		};
		/** The performance tab's reads (fixed SELECTs and SHOWs), SELECTs stopped by the server after the timeout. */
		const inspect = (sql: string): Promise<Record<string, unknown>[]> =>
			run(!/^\s*select\b/i.test(sql) ? sql : isMaria ? `set statement max_statement_time = ${PERF_TIMEOUT_MS / 1000} for ${sql}` : sql.replace(/^\s*select\b/i, `select /*+ MAX_EXECUTION_TIME(${PERF_TIMEOUT_MS}) */`));
		const catalog = (variant.catalog ?? mysqlCatalog)(run, connection.database || undefined);
		return {
			serverVersion: variant.version(String(version?.v ?? '')),
			ping: () => conn.ping(),
			listSchemas: () => catalog.schemas(),
			listObjects: () => catalog.objects(),
			tableInfo: (schema, table) => catalog.tableInfo(schema, table),
			diagram: schema => catalog.diagram(schema),
			tableDetails: (schema, table) => catalog.tableDetails(schema, table),
			columnCatalog: () => catalog.columns(),
			...(variant.activity ? { activity: mysqlActivity(run) } : {}),
			...(variant.performance ? { performance: mysqlPerformance(inspect) } : {}),
			...(variant.platformInfo ? { platformInfo: variant.platformInfo(run, connection, endpoint) } : {}),
			async transaction(work: (exec: Exec) => Promise<void>) {
				await conn.beginTransaction();
				try {
					await work(async (sql, params) => (await conn.query<mysql.ResultSetHeader>(sql, params))[0].affectedRows);
					await conn.commit();
				} catch (err) {
					await conn.rollback().catch(() => undefined);
					throw err;
				}
			},
			async useSchema(schema: string | null) {
				// MySQL's schemas are its databases; USE can not go back to "none", so the login's database stays.
				const target = schema ?? (connection.database || null);
				if (target) await conn.query(`use \`${target.replace(/`/g, '``')}\``);
			},
			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement) {
				const started = Date.now();
				const core = (conn as unknown as { connection: CoreConnection }).connection;
				// A read is limited by the server (sql_select_limit), so a big table is not sent whole just to be
				// cut here. The three commands are queued back to back on the connection, so nothing else runs
				// between them; a LIMIT in the statement itself still wins.
				if (!isReadStatement(sql, 'mysql')) return result(aliased(await streamQuery(core, sql, maxRows, bound)));
				const limit = conn.query(`set session sql_select_limit = ${Math.floor(maxRows) + 1}`);
				const read = streamQuery(core, sql, maxRows, bound);
				const reset = conn.query('set session sql_select_limit = default');
				await limit.catch(() => undefined);
				try {
					return result(aliased(await read));
				} finally {
					await reset.catch(() => undefined);
				}
				function result(out: Streamed): QueryResult {
					// Statements without a result set (insert, update, …) only report affected rows.
					return out.fields ? queryResult(out.fields, out.rows, started, undefined, maxRows, out.truncated) : queryResult([], [], started, out.affected);
				}
			},
			// Like the mysql CLI's Ctrl+C: KILL QUERY from a second connection.
			async cancel() {
				const killer = await mysql.createConnection(used);
				killer.on('error', () => undefined);
				try {
					await killer.query('kill query ?', [conn.threadId]);
				} finally {
					await killer.end().catch(() => undefined);
				}
			},
			close: () => conn.end(),
		};
	},
};
