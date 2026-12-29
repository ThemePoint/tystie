import mssql from 'mssql';
import { sqlServerActivity } from './activity';
import { sqlServerPerformance } from './performance';
import { PERF_TIMEOUT_MS } from '../../shared/performance';
import type { Connection } from '../../shared/ipc';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, type Driver, type Endpoint, type DriverSession, type Exec, queryResult } from './types';
import { sqlServerCatalog } from './catalog';
import { tlsOf } from './tls';
import type { BoundStatement } from '../../shared/sqlParams';
import { isReadStatement } from '../../shared/sqlStatements';

const flag = (value: string | undefined, fallback: boolean): boolean => (value === undefined ? fallback : ['true', 'yes', '1'].includes(value.toLowerCase()));

interface Streamed {
	columns: string[] | null;
	rows: unknown[][];
	truncated: boolean;
	affected?: number;
}

/**
 * Runs a statement row by row: the first `maxRows` rows of the last result set are kept. `stop`: a
 * single read, cancelled once a row past `maxRows` came, so the server does not send the rest.
 */
function streamRequest(request: mssql.Request, sql: string, maxRows: number, stop: boolean): Promise<Streamed> {
	return new Promise((resolve, reject) => {
		const out: Streamed = { columns: null, rows: [], truncated: false };
		let failed: Error | null = null;
		let stopped = false;
		request.stream = true;
		request.on('recordset', (columns: Record<string, { index: number; name: string }>) => {
			const names = Object.values(columns)
				.sort((a, b) => a.index - b.index)
				.map(c => c.name);
			Object.assign(out, { columns: names, rows: [], truncated: false });
		});
		request.on('row', (row: Record<string, unknown>) => {
			if (out.rows.length < maxRows) out.rows.push((out.columns ?? []).map(c => row[c]));
			else {
				out.truncated = true;
				if (stop && !stopped) {
					stopped = true;
					request.cancel();
				}
			}
		});
		request.on('rowsaffected', (n: number) => (out.affected = (out.affected ?? 0) + n));
		// The cancel above ends the request with an error: the rows read so far are the result.
		request.on('error', (err: Error) => (stopped ? undefined : (failed ??= err)));
		request.on('done', () => (failed ? reject(failed) : resolve(out)));
		void request.query(sql);
	});
}

export const sqlserverDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const own = tlsOf(endpoint);
		const pool = new mssql.ConnectionPool({
			server: endpoint.host ?? connection.host ?? '',
			port: endpoint.port ?? connection.port,
			...(endpoint.accessToken ? { authentication: { type: 'azure-active-directory-access-token', options: { token: endpoint.accessToken } } } : { user: connection.user || undefined, password: endpoint.password }),
			database: connection.database || undefined,
			connectionTimeout: CONNECT_TIMEOUT_MS,
			pool: { max: 2, min: 0 },
			options: {
				// Same defaults as the JDBC driver: encrypted, certificate checked unless told otherwise.
				encrypt: own ? own.mode !== 'disable' : flag(param(connection, 'encrypt'), true),
				trustServerCertificate: own ? own.mode === 'require' : flag(param(connection, 'trustServerCertificate'), false),
				...(own?.ca ? { cryptoCredentialsDetails: { ca: own.ca } } : {}),
				// Through a tunnel the certificate is checked against the database's own name.
				...(endpoint.servername ? { serverName: endpoint.servername } : {}),
				appName: 'tystie',
			},
		});
		pool.on('error', () => undefined);
		await pool.connect();
		const version = await pool.request().query<{ v: string; edition: string }>(`select cast(serverproperty('ProductVersion') as nvarchar(64)) as v, cast(serverproperty('Edition') as nvarchar(128)) as edition`);
		const row = version.recordset[0];
		let running: mssql.Request | null = null;
		const run = async (sql: string): Promise<Record<string, unknown>[]> => (await pool.request().query(sql)).recordset as unknown as Record<string, unknown>[];
		const catalog = sqlServerCatalog(run);
		/** The performance tab's reads: their own pooled request (never a console's transaction), cancelled after the timeout. */
		// mssql takes per-request overrides; its types do not know them yet.
		const TimedRequest = mssql.Request as unknown as new (parent: mssql.ConnectionPool, overrides: { requestTimeout: number }) => mssql.Request;
		const inspect = async (sql: string): Promise<Record<string, unknown>[]> => (await new TimedRequest(pool, { requestTimeout: PERF_TIMEOUT_MS }).query(sql)).recordset as unknown as Record<string, unknown>[];
		return {
			serverVersion: `SQL Server ${row?.v ?? ''}${row?.edition ? ` (${row.edition})` : ''}`.trim(),
			ping: async () => void (await pool.request().query('select 1')),
			listSchemas: () => catalog.schemas(),
			listObjects: () => catalog.objects(),
			tableInfo: (schema, table) => catalog.tableInfo(schema, table),
			diagram: schema => catalog.diagram(schema),
			tableDetails: (schema, table) => catalog.tableDetails(schema, table),
			columnCatalog: () => catalog.columns(),
			activity: sqlServerActivity(run),
			performance: sqlServerPerformance(inspect),
			async transaction(work: (exec: Exec) => Promise<void>) {
				const tx = new mssql.Transaction(pool);
				await tx.begin();
				try {
					await work(async (sql, params) => {
						const request = new mssql.Request(tx);
						params.forEach((value, i) => request.input(`p${i + 1}`, value));
						const result = await request.query(sql);
						// The first count is the statement's own; triggers add theirs after it.
						return result.rowsAffected[0] ?? 0;
					});
					await tx.commit();
				} catch (err) {
					await tx.rollback().catch(() => undefined);
					throw err;
				}
			},
			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement) {
				const started = Date.now();
				const request = pool.request();
				// @p1, @p2 … as parameters of sp_executesql; the type follows the value (nvarchar, int, float, bit).
				bound?.values.forEach((value, i) => {
					if (Array.isArray(value)) throw new Error('SQL Server cannot bind a list. Use one parameter per value, e.g. in (:a, :b)');
					request.input(`p${i + 1}`, value);
				});
				running = request;
				try {
					const out = await streamRequest(request, sql, maxRows, isReadStatement(sql, 'sqlserver'));
					return out.columns ? queryResult(out.columns, out.rows, started, undefined, maxRows, out.truncated) : queryResult([], [], started, out.affected);
				} finally {
					if (running === request) running = null;
				}
			},
			cancel: async () => running?.cancel(),
			close: () => pool.close(),
		};
	},
};
