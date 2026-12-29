import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { ColumnInfo, Connection, TableDetails } from '../../shared/ipc';
import { toSessions, type Activity } from './activity';
import { tableRows, text, toColumnNames, toDiagramTables, toGroups, type Catalog, type Row } from './catalog';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, groupSchemas, param, queryResult, toNumber, type BulkValue, type Driver, type DriverSession, type Endpoint } from './types';
import { nodeTls, tlsOf } from './tls';
import type { BindValue, BoundStatement } from '../../shared/sqlParams';

/**
 * ClickHouse over its HTTP interface: every statement is one POST. Row limits are applied by the
 * server (`max_result_rows` + `break`), read-only connections send `readonly=1`, and a running
 * statement is stopped with KILL QUERY by its query_id. No transactions: tables are not editable.
 */

const SYSTEM = ['system', 'information_schema', 'INFORMATION_SCHEMA'];
const lit = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const bt = (name: string): string => `\`${name.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``;
const VIEW_ENGINES = /^(View|MaterializedView|LiveView|WindowView)$/;

interface JsonCompact {
	meta?: { name: string; type: string }[];
	data?: unknown[][];
	rows_before_limit_at_least?: number;
	statistics?: { rows_read?: number };
}

/** Imported rows as JSONEachRow: numbers and booleans bare (exact, as read), JSON as itself, the rest as strings; left-out cells get the column's default. */
function jsonEachRow(columns: string[], rows: (BulkValue | undefined)[][]): string {
	return rows
		.map(
			r =>
				`{${columns
					.flatMap((c, i) => {
						const v = r[i];
						if (v === undefined) return [];
						const value = v === null ? 'null' : v.kind === 'integer' || v.kind === 'decimal' || v.kind === 'json' ? v.text : v.kind === 'boolean' ? (v.text === 'true' || v.text === '1' ? 'true' : 'false') : JSON.stringify(v.text);
						return [`${JSON.stringify(c)}:${value}`];
					})
					.join(',')}}`,
		)
		.join('\n');
}

/** `Enum8('open' = 1, 'paid' = 2)` (also inside Nullable / LowCardinality) → its labels. */
function enumLabels(type: string): string[] | undefined {
	const body = /Enum(?:8|16)\((.*)\)/.exec(type)?.[1];
	if (!body) return undefined;
	return [...body.matchAll(/'((?:[^'\\]|\\.)*)'\s*=\s*-?\d+/g)].map(m => m[1].replace(/\\(.)/g, '$1'));
}

/** A value in ClickHouse's escaped text format, as `param_<name>` of the HTTP interface expects it. */
function clickhouseText(value: BindValue): string {
	if (value === null) return '\\N';
	if (Array.isArray(value)) return `[${value.map(v => (typeof v === 'number' ? String(v) : `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`)).join(',')}]`;
	if (typeof value === 'boolean') return value ? 'true' : 'false';
	return String(value).replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
}

/** `{p1:Type}` values as query parameters of the request; dates in any common notation. */
function clickhouseParams(bound: BoundStatement): Record<string, string> {
	const out: Record<string, string> = { date_time_input_format: 'best_effort' };
	bound.values.forEach((v, i) => (out[`param_${bound.keys[i]}`] = clickhouseText(v)));
	return out;
}

export const clickhouseDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const own = tlsOf(endpoint);
		const secure = own ? own.mode !== 'disable' : /^(1|true|yes)$/i.test(param(connection, 'secure') ?? '');
		const agent = secure ? new https.Agent({ keepAlive: true, ...(own ? nodeTls(own, endpoint.servername) : {}) }) : new http.Agent({ keepAlive: true });
		const host = endpoint.host ?? connection.host ?? 'localhost';
		const port = endpoint.port ?? connection.port ?? (secure ? 8443 : 8123);
		const base = `${secure ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${port}/`;
		const user = endpoint.user ?? connection.user ?? '';
		const headers: Record<string, string> = { 'Content-Type': 'text/plain; charset=utf-8' };
		if (connection.auth !== 'none' && user) {
			headers['X-ClickHouse-User'] = user;
			headers['X-ClickHouse-Key'] = endpoint.password ?? '';
		}
		// The console keeps `use` / `set` / temporary tables between statements; catalog requests run alongside without it.
		const sessionId = randomUUID();
		const running = new Set<string>();

		/** One POST, through the agent that carries the TLS settings. */
		function send(url: string, body: string, timeout: number): Promise<{ status: number; body: string }> {
			return new Promise((resolve, reject) => {
				const request = (secure ? https : http).request(url, { method: 'POST', headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) }, agent }, response => {
					const chunks: Buffer[] = [];
					response.on('data', (chunk: Buffer) => chunks.push(chunk));
					response.on('end', () => {
						clearTimeout(timer);
						resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
					});
					response.on('error', reject);
				});
				const timer = setTimeout(() => request.destroy(new Error(`The server did not answer within ${Math.round(timeout / 1000)} s`)), timeout);
				request.on('error', err => {
					clearTimeout(timer);
					reject(err);
				});
				request.end(body);
			});
		}

		async function post(sql: string, settings: Record<string, string | number> = {}, options: { session?: boolean; queryId?: string; timeout?: number } = {}): Promise<JsonCompact | null> {
			const params = new URLSearchParams({ default_format: 'JSONCompact', output_format_json_quote_64bit_integers: '0', output_format_json_quote_decimals: '1', ...Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, String(v)])) });
			if (connection.database) params.set('database', connection.database);
			if (connection.readOnly) params.set('readonly', '2');
			if (options.session) params.set('session_id', sessionId);
			if (options.queryId) params.set('query_id', options.queryId);
			const response = await send(`${base}?${params}`, sql, options.timeout ?? 15 * 60_000);
			const body = response.body;
			if (response.status < 200 || response.status > 299) throw new Error(body.replace(/\s*\(version [\d.]+.*\)\s*$/s, '').trim() || `HTTP ${response.status}`);
			if (!body.trim()) return null;
			try {
				return JSON.parse(body) as JsonCompact;
			} catch {
				// A statement that sets its own FORMAT: shown as one text column.
				return {
					meta: [{ name: 'result', type: 'String' }],
					data: body
						.split('\n')
						.filter(Boolean)
						.map(l => [l]),
				};
			}
		}
		/** Catalog queries: rows as objects. */
		const run = async (sql: string): Promise<Row[]> => {
			const result = await post(sql);
			const names = result?.meta?.map(m => m.name) ?? [];
			return (result?.data ?? []).map(r => Object.fromEntries(names.map((n, i) => [n, r[i]])));
		};

		const version = await post('select version()', {}, { timeout: CONNECT_TIMEOUT_MS });
		const filter = connection.database ? `= ${lit(connection.database)}` : `not in (${SYSTEM.map(lit).join(', ')})`;

		const columnsOf = (rows: Row[]): ColumnInfo[] =>
			rows.map(r => {
				const type = text(r.type);
				const options = enumLabels(type);
				return { name: text(r.name), type, nullable: /^(LowCardinality\()?Nullable\(/.test(type), hasDefault: text(r.default_kind) !== '', generated: /^(MATERIALIZED|ALIAS)$/.test(text(r.default_kind)), ...(options ? { options } : {}) };
			});

		const catalog: Catalog = {
			async schemas() {
				const [schemas, tables, dictionaries] = await Promise.all([
					run(`select name from system.databases where name ${filter}`),
					run(`select database as schema, name, engine as type, total_rows as rows, total_bytes as size from system.tables where database ${filter} and not is_temporary and engine != 'Dictionary'`),
					run(`select database as schema, 'function' as kind, name, 'dictionary' as detail from system.dictionaries where database ${filter}`).catch(() => [] as Row[]),
				]);
				const list = groupSchemas(
					tableRows(tables.map(t => ({ ...t, type: VIEW_ENGINES.test(text(t.type)) ? 'view' : 'table' }))),
					schemas.map(r => text(r.name)),
					connection.database || 'default',
				);
				return list.map(s => {
					const groups = toGroups(dictionaries.filter(d => text(d.schema) === s.name));
					return groups.length ? { ...s, groups } : s;
				});
			},
			// Seeing users and roles needs SHOW USERS / SHOW ROLES: without it the lists stay empty.
			objects: async () =>
				toGroups((await Promise.all([run(`select 'user' as kind, name, auth_type as detail from system.users`).catch(() => [] as Row[]), run(`select 'role' as kind, name, null as detail from system.roles`).catch(() => [] as Row[])])).flat()),
			async tableInfo(schema: string, table: string) {
				const [kind, columns] = await Promise.all([
					run(`select engine from system.tables where database = ${lit(schema)} and name = ${lit(table)}`),
					run(`select name, type, default_kind, is_in_primary_key from system.columns where database = ${lit(schema)} and table = ${lit(table)} order by position`),
				]);
				return { kind: VIEW_ENGINES.test(text(kind[0]?.engine)) ? 'view' : 'table', columns: columnsOf(columns), primaryKey: columns.filter(c => toNumber(c.is_in_primary_key) > 0).map(c => text(c.name)) };
			},
			async diagram(schema: string) {
				const rows = await run(`select c.table as table, t.engine as kind, c.name as name, c.type as type, c.is_in_primary_key as pk, c.position as pos
					from system.columns c join system.tables t on t.database = c.database and t.name = c.table where c.database = ${lit(schema)}`);
				return { tables: toDiagramTables(rows.map(r => ({ ...r, kind: VIEW_ENGINES.test(text(r.kind)) ? 'view' : 'table', nullable: /^(LowCardinality\()?Nullable\(/.test(text(r.type)) }))), relations: [] };
			},
			async tableDetails(schema: string, table: string): Promise<TableDetails> {
				const [info, skipping, ddl] = await Promise.all([
					run(`select sorting_key, primary_key, partition_key, engine from system.tables where database = ${lit(schema)} and name = ${lit(table)}`),
					run(`select name, expr, type, granularity from system.data_skipping_indices where database = ${lit(schema)} and table = ${lit(table)}`).catch(() => [] as Row[]),
					run(`show create table ${bt(schema)}.${bt(table)}`),
				]);
				const t = info[0] ?? {};
				const keyColumns = (key: unknown): string[] =>
					text(key)
						.split(',')
						.map(s => s.trim())
						.filter(Boolean);
				// ClickHouse has no secondary indexes or foreign keys: the sorting / primary key and data skipping indexes are what exists.
				const indexes = [
					...(text(t.primary_key) ? [{ name: 'PRIMARY KEY', columns: keyColumns(t.primary_key), unique: false, primary: true, definition: `PRIMARY KEY (${text(t.primary_key)})` }] : []),
					...(text(t.sorting_key) && text(t.sorting_key) !== text(t.primary_key) ? [{ name: 'ORDER BY', columns: keyColumns(t.sorting_key), unique: false, primary: false, definition: `ORDER BY (${text(t.sorting_key)})` }] : []),
					...(text(t.partition_key) ? [{ name: 'PARTITION BY', columns: [text(t.partition_key)], unique: false, primary: false, definition: `PARTITION BY ${text(t.partition_key)}` }] : []),
					...skipping.map(i => ({ name: text(i.name), columns: [text(i.expr)], unique: false, primary: false, definition: `INDEX ${text(i.name)} ${text(i.expr)} TYPE ${text(i.type)} GRANULARITY ${text(i.granularity)}` })),
				];
				const statement = text(Object.values(ddl[0] ?? {})[0]);
				const constraints = [...statement.matchAll(/CONSTRAINT\s+`?([^`\s]+)`?\s+CHECK\s+(.+?)(?:,\n|\n\))/g)].map(m => ({ name: m[1], type: 'check' as const, definition: `CHECK ${m[2].trim()}` }));
				return { foreignKeys: [], referencedBy: [], indexes, constraints, triggers: [], ddl: statement };
			},
			columns: async () => toColumnNames(await run(`select database as schema, table, name, type, startsWith(type, 'Nullable(') as nullable from system.columns where database ${filter} order by database, table, position limit 200000`)),
		};

		const activity: Activity = {
			sessions: async () =>
				toSessions(
					await run(`select query_id as id, user as user_name, toString(address) as client, current_database as db, client_name as application, 'running' as state, '' as wait,
						null as started, elapsed * 1000 as duration_ms, query, null as blocked_by from system.processes where query_id not in (${[...running, 'x'].map(lit).join(', ')}) and query not like '%system.processes%' order by elapsed desc limit 1000`),
				),
			stop: async id => {
				if (!/^[\w-]{1,128}$/.test(id)) throw new Error('Invalid session id');
				await post(`kill query where query_id = ${lit(id)} async`);
			},
		};

		return {
			serverVersion: `ClickHouse ${text(version?.data?.[0]?.[0])}`.trim(),
			ping: async () => void (await post('select 1', {}, { timeout: CONNECT_TIMEOUT_MS })),
			listSchemas: () => catalog.schemas(),
			listObjects: () => catalog.objects(),
			tableInfo: (schema, table) => catalog.tableInfo(schema, table),
			diagram: schema => catalog.diagram(schema),
			tableDetails: (schema, table) => catalog.tableDetails(schema, table),
			columnCatalog: () => catalog.columns(),
			activity,
			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement) {
				const started = Date.now();
				const queryId = randomUUID();
				running.add(queryId);
				try {
					const result = await post(sql.trim().replace(/;\s*$/, ''), { max_result_rows: maxRows + 1, result_overflow_mode: 'break', ...(bound ? clickhouseParams(bound) : {}) }, { session: true, queryId });
					if (!result?.meta) return queryResult([], [], started);
					return queryResult(
						result.meta.map(m => m.name),
						result.data ?? [],
						started,
						undefined,
						maxRows,
					);
				} finally {
					running.delete(queryId);
				}
			},
			async cancel() {
				const ids = [...running];
				await Promise.all(ids.map(id => post(`kill query where query_id = ${lit(id)} async`)));
			},
			// Data import: rows as JSONEachRow in the request body; the statement is only the INSERT (see main/dataImport).
			...(connection.readOnly
				? {}
				: {
						bulk: {
							async insert(schema: string, table: string, columns: string[], rows: (BulkValue | undefined)[][]): Promise<number> {
								if (!rows.length) return 0;
								const params = new URLSearchParams({ query: `insert into ${bt(schema)}.${bt(table)} format JSONEachRow`, date_time_input_format: 'best_effort', input_format_defaults_for_omitted_fields: '1' });
								if (connection.database) params.set('database', connection.database);
								const response = await send(`${base}?${params}`, jsonEachRow(columns, rows), 15 * 60_000);
								if (response.status < 200 || response.status > 299) throw new Error(response.body.replace(/\s*\(version [\d.]+.*\)\s*$/s, '').trim() || `HTTP ${response.status}`);
								return rows.length;
							},
							async clear(schema: string, table: string): Promise<void> {
								await post(`truncate table ${bt(schema)}.${bt(table)}`);
							},
							preview: (schema: string, table: string, columns: string[], rows: (BulkValue | undefined)[][]): string => `INSERT INTO ${bt(schema)}.${bt(table)} FORMAT JSONEachRow\n${jsonEachRow(columns, rows)}`,
						},
					}),
			close: async () => agent.destroy(),
		};
	},
};
