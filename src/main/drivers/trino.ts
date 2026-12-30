import type { ColumnInfo, Connection, QueryResult, SchemaInfo, TableDetails } from '../../shared/ipc';
import type { BoundStatement } from '../../shared/sqlParams';
import { toSessions, type Activity } from './activity';
import { text, toColumnNames, toDiagramTables, type Row } from './catalog';
import { HttpApi, parseHeaders, type HttpReply } from './httpApi';
import { boundLiterals, eachLimit, lit, qi, qualified, splitSchema } from './trinoCommon';
import { MAX_QUERY_ROWS, param, queryResult, toNumber, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Trino and Presto through the HTTP client protocol, no client library: a statement is POSTed to
 * /v1/statement, its rows come in pages that are followed by `nextUri` until there is none, DELETE on
 * the `nextUri` stops it. Both speak the same protocol, Presto's headers start with X-Presto-.
 *
 * The protocol has no session on the server: catalog, schema, session properties and an open
 * transaction are sent with every request, and the answers' X-…-Set-… headers change them (USE,
 * SET SESSION, START TRANSACTION in the console work that way). `nextUri` names the server's own
 * address, so only its path is followed (through a tunnel the address would be unreachable).
 *
 * The explorer's schemas are `catalog.schema` (every catalog but `system`, or only the connection's
 * catalog when one is set). Trino tables have no primary keys, so rows are not edited in the grid.
 */

type Flavor = 'trino' | 'presto';

interface TrinoColumn {
	name: string;
	type: string;
}
interface TrinoError {
	message?: string;
	errorName?: string;
	errorType?: string;
	errorLocation?: { lineNumber?: number; columnNumber?: number };
}
interface TrinoReply {
	id?: string;
	nextUri?: string;
	columns?: TrinoColumn[];
	data?: unknown[][];
	stats?: { state?: string };
	error?: TrinoError;
	updateType?: string;
	updateCount?: number;
	warnings?: { message?: string }[];
}

/** Hosts that only speak HTTPS (Starburst Galaxy). */
const CLOUDS = /\.galaxy\.starburst\.io$|\.trino\.galaxy\.starburst\.io$/i;
/** Trino query ids (`20240101_101500_00012_abcde`): checked before they go into SQL. */
const QUERY_ID = /^[0-9a-z_]{1,64}$/i;

/**
 * JSON with integers beyond 2^53 kept as their digits (bigint columns come as JSON numbers). Uses the
 * reviver's source text where the runtime offers it (Node 22+), otherwise plain JSON.parse.
 */
export function parseTrinoJson(body: string): unknown {
	return JSON.parse(body, function (this: unknown, _key: string, value: unknown, context?: { source?: string }) {
		if (typeof value === 'number' && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source)) return context.source;
		return value;
	} as (this: unknown, key: string, value: unknown) => unknown);
}

/** The server's error as one line, with its position. */
function errorText(error: TrinoError): string {
	const at = error.errorLocation?.lineNumber && !/^line \d+:\d+/.test(error.message ?? '') ? ` (line ${error.errorLocation.lineNumber}, column ${error.errorLocation.columnNumber ?? 1})` : '';
	return `${error.message ?? error.errorName ?? 'The statement failed'}${at}`;
}

export function trinoDriverFor(flavor: Flavor): Driver {
	const H = flavor === 'trino' ? 'X-Trino-' : 'X-Presto-';
	const product = flavor === 'trino' ? 'Trino' : 'Presto';
	return {
		async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
			const user = (endpoint.user ?? connection.user ?? '').trim() || 'tystie';
			const secret = endpoint.password ?? '';
			const jwt = connection.auth === 'password' && param(connection, 'login') === 'jwt';
			if (connection.auth === 'password' && !secret) throw new Error(jwt ? 'Enter the JWT in the token field' : 'Enter the password (or choose the login without password)');
			const auth: Record<string, string> = connection.auth !== 'password' ? {} : jwt ? { authorization: `Bearer ${secret.trim()}` } : { authorization: `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}` };
			const extra = parseHeaders(param(connection, 'headers'));
			delete extra.authorization;
			const http = new HttpApi(connection, endpoint, { defaultPort: 8080, clouds: CLOUDS, headers: () => ({ ...extra, ...auth }) });
			const filterCatalog = connection.database.trim();

			// Session state the protocol carries in headers.
			// A schema needs a catalog (the server refuses it alone): `catalog.schema` in the schema field names both.
			const schemaParam = param(connection, 'schema')?.trim() ?? '';
			const dotted = !filterCatalog && schemaParam.includes('.') ? splitSchema(schemaParam) : null;
			const initial = { catalog: filterCatalog || dotted?.catalog || undefined, schema: (dotted ? dotted.schema : schemaParam) || undefined };
			let context: { catalog?: string; schema?: string } = { ...initial };
			const properties = new Map<string, string>();
			let transactionId: string | null = null;

			function headersFor(options: { prepared?: string; console?: boolean }): Record<string, string> {
				const h: Record<string, string> = { [`${H}User`]: user, [`${H}Source`]: 'tystie', [`${H}Client-Info`]: 'tystie' };
				if (context.catalog) h[`${H}Catalog`] = context.catalog;
				if (context.catalog && context.schema) h[`${H}Schema`] = context.schema;
				if (properties.size) h[`${H}Session`] = [...properties].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join(',');
				if (options.console) h[`${H}Transaction-Id`] = transactionId ?? 'NONE';
				if (options.prepared) h[`${H}Prepared-Statement`] = `tystie_bound=${encodeURIComponent(options.prepared)}`;
				return h;
			}
			/** USE, SET SESSION, START TRANSACTION …: what the answer asks the client to remember. */
			function remember(reply: HttpReply): void {
				const get = (name: string): string | undefined => {
					const v = reply.headers[`${H}${name}`.toLowerCase()];
					return Array.isArray(v) ? v.join(',') : v;
				};
				const catalog = get('Set-Catalog');
				const schema = get('Set-Schema');
				if (catalog !== undefined) context = { ...context, catalog };
				if (schema !== undefined) context = { ...context, schema };
				for (const pair of (get('Set-Session') ?? '').split(',').filter(Boolean)) {
					const at = pair.indexOf('=');
					if (at > 0) properties.set(pair.slice(0, at).trim(), decodeURIComponent(pair.slice(at + 1).trim()));
				}
				for (const name of (get('Clear-Session') ?? '').split(',').filter(Boolean)) properties.delete(name.trim());
				const started = get('Started-Transaction-Id');
				if (started) transactionId = started;
				if (get('Clear-Transaction-Id') !== undefined) transactionId = null;
			}

			async function call(path: string, method: 'GET' | 'POST' | 'DELETE', options: { body?: string; console?: boolean; prepared?: string; timeoutMs?: number }): Promise<TrinoReply> {
				for (let attempt = 0; ; attempt++) {
					const reply = await http.request(path, {
						method,
						...(options.body !== undefined ? { body: options.body, contentType: 'text/plain; charset=utf-8' } : {}),
						headers: headersFor(options),
						console: options.console,
						timeoutMs: options.timeoutMs,
					});
					// Busy: the protocol says to try the same request again.
					if ((reply.status === 502 || reply.status === 503 || reply.status === 504) && attempt < 20) {
						await new Promise(resolve => setTimeout(resolve, Math.min(1000, 50 * 2 ** attempt)));
						continue;
					}
					if (reply.status === 401) throw new Error(`${product} refused the login: ${reply.text.trim().slice(0, 200) || 'check user and password (or the token)'}`);
					if (reply.status === 403) throw new Error(`Permission denied: ${reply.text.trim().slice(0, 200)}`);
					if (reply.status === 404 && method !== 'DELETE') throw new Error(`No ${product} coordinator at ${http.base.toString()} (HTTP 404). Check host and port.`);
					if (reply.status < 200 || reply.status >= 300) throw new Error(reply.text.trim().slice(0, 300) || `HTTP ${reply.status}`);
					remember(reply);
					if (method === 'DELETE' || !reply.text.trim()) return {};
					try {
						return parseTrinoJson(reply.text) as TrinoReply;
					} catch {
						throw new Error(`The server did not answer like a ${product} coordinator: ${reply.text.trim().slice(0, 200)}`);
					}
				}
			}
			/** `nextUri` as a path below our base (its host is the server's own idea of its address). */
			const pathOf = (uri: string): string => {
				const u = new URL(uri, http.base);
				return `${u.pathname.replace(/^\/+/, '')}${u.search}`;
			};

			/** Statements running from the console: the `nextUri` to DELETE when cancelled. */
			const running = new Map<symbol, string>();
			/** Stops the console's statements: their requests end here, the queries on the server by DELETE. */
			async function stopRunning(): Promise<void> {
				const next = [...running.values()];
				running.clear();
				http.cancel();
				await Promise.all(next.map(uri => call(pathOf(uri), 'DELETE', { timeoutMs: 10_000 }).catch(() => undefined)));
			}

			interface StatementResult {
				columns: TrinoColumn[];
				rows: unknown[][];
				truncated: boolean;
				updateType?: string;
				updateCount?: number;
				warnings: string[];
			}
			/** Runs one statement and reads up to `limit` rows; the rest is not fetched (the query is stopped). */
			async function statement(sql: string, limit: number, options: { console?: boolean; prepared?: string; timeoutMs?: number } = {}): Promise<StatementResult> {
				const key = Symbol('statement');
				const deadline = options.timeoutMs ? Date.now() + options.timeoutMs : Infinity;
				let reply = await call('v1/statement', 'POST', { body: sql, ...options });
				const out: StatementResult = { columns: [], rows: [], truncated: false, warnings: [] };
				try {
					for (;;) {
						if (reply.columns && !out.columns.length) out.columns = reply.columns;
						for (const row of reply.data ?? []) {
							if (out.rows.length >= limit) {
								out.truncated = true;
								break;
							}
							out.rows.push(row);
						}
						if (reply.error) throw new Error(errorText(reply.error));
						if (reply.updateType) out.updateType = reply.updateType;
						if (reply.updateCount !== undefined) out.updateCount = reply.updateCount;
						for (const w of reply.warnings ?? []) if (w.message && !out.warnings.includes(w.message)) out.warnings.push(w.message);
						if (!reply.nextUri) break;
						if (out.truncated || Date.now() > deadline) {
							await call(pathOf(reply.nextUri), 'DELETE', { timeoutMs: 10_000 }).catch(() => undefined);
							if (!out.truncated) throw new Error('The statement took too long and was cancelled');
							break;
						}
						if (options.console) running.set(key, reply.nextUri);
						reply = await call(pathOf(reply.nextUri), 'GET', { console: options.console, timeoutMs: options.timeoutMs });
					}
				} finally {
					running.delete(key);
				}
				return out;
			}

			// Catalog reads: rows as objects with lower-case keys.
			const run = async (sql: string): Promise<Row[]> => {
				const { columns, rows } = await statement(sql, 500_000, { timeoutMs: 180_000 });
				return rows.map(r => Object.fromEntries(columns.map((c, i) => [c.name.toLowerCase(), r[i]])));
			};
			const optional = (sql: string): Promise<Row[]> => run(sql).catch(() => [] as Row[]);

			async function catalogs(): Promise<string[]> {
				if (filterCatalog) return [filterCatalog];
				return (await run('show catalogs')).map(r => text(Object.values(r)[0])).filter(c => c && c !== 'system');
			}
			const info = (catalog: string, view: string): string => `${qi(catalog)}.information_schema.${view}`;
			const oneTable = (schema: string, table: string): { from: (view: string) => string; where: string } => {
				const s = splitSchema(schema);
				return { from: (view: string) => info(s.catalog || context.catalog || '', view), where: `table_schema = ${lit(s.schema)} and table_name = ${lit(table)}` };
			};
			const toColumn = (r: Row): ColumnInfo => ({ name: text(r.column_name), type: text(r.data_type), nullable: /^y/i.test(text(r.is_nullable)), hasDefault: r.column_default !== null && r.column_default !== undefined, generated: false });

			// The coordinator's version (no login needed for /v1/info), then the login with a first statement.
			const infoReply = await http.request('v1/info', { timeoutMs: 15_000 });
			let version = '';
			try {
				const body = JSON.parse(infoReply.text) as { nodeVersion?: { version?: string } };
				version = body.nodeVersion?.version ?? '';
			} catch {
				// Not JSON: the statement below says what is wrong.
			}
			await statement('select 1', 1, { timeoutMs: 60_000 });

			const activity: Activity = {
				sessions: async () =>
					toSessions(
						await run(`select query_id as id, "user" as user_name, source as application, coalesce(source, '') as client, '' as db, lower(state) as state,
							case when state = 'QUEUED' then 'queued' when state = 'BLOCKED' then 'blocked' else '' end as wait,
							to_iso8601(created) as started, date_diff('millisecond', created, now()) as duration_ms, query
							from system.runtime.queries where state not in ('FINISHED', 'FAILED') and query not like '%tystie:activity%' order by created limit 1000 /* tystie:activity */`),
					),
				stop: async (id: string) => {
					if (!QUERY_ID.test(id)) throw new Error('Invalid query id');
					await run(`call system.runtime.kill_query(query_id => ${lit(id)}, message => 'Stopped in tystie')`);
				},
			};

			return {
				serverVersion: `${product} ${version}`.trim(),
				ping: async () => {
					const reply = await http.request('v1/info', { timeoutMs: 15_000 });
					if (reply.status >= 400) throw new Error(`HTTP ${reply.status}`);
				},
				async listSchemas(): Promise<SchemaInfo[]> {
					const lists = await eachLimit(await catalogs(), 4, async catalog => {
						const [schemas, tables] = await Promise.all([
							optional(`select schema_name from ${info(catalog, 'schemata')} where schema_name <> 'information_schema'`),
							optional(`select table_schema, table_name, table_type from ${info(catalog, 'tables')} where table_schema <> 'information_schema'`),
						]);
						const map = new Map<string, SchemaInfo>(schemas.map(r => [`${catalog}.${text(r.schema_name)}`, { name: `${catalog}.${text(r.schema_name)}`, tables: [] }]));
						for (const r of tables) {
							const name = `${catalog}.${text(r.table_schema)}`;
							if (!map.has(name)) map.set(name, { name, tables: [] });
							map.get(name)?.tables.push({ name: text(r.table_name), kind: /VIEW/i.test(text(r.table_type)) ? 'view' : 'table', rowEstimate: 0, sizeBytes: 0 });
						}
						return [...map.values()];
					});
					const list = lists.flat();
					for (const s of list) s.tables.sort((a, b) => a.name.localeCompare(b.name));
					const first = initial.catalog && initial.schema ? `${initial.catalog}.${initial.schema}` : '';
					return list.sort((a, b) => (a.name === first ? -1 : b.name === first ? 1 : a.name.localeCompare(b.name)));
				},
				listObjects: async () => [],
				async tableInfo(schema: string, table: string) {
					const t = oneTable(schema, table);
					const [kind, columns] = await Promise.all([
						run(`select table_type from ${t.from('tables')} where ${t.where}`),
						run(`select column_name, data_type, is_nullable, column_default from ${t.from('columns')} where ${t.where} order by ordinal_position`),
					]);
					return { kind: /VIEW/i.test(text(kind[0]?.table_type)) ? 'view' : 'table', columns: columns.map(toColumn), primaryKey: [] };
				},
				async diagram(schema: string) {
					const s = splitSchema(schema);
					const [columns, kinds] = await Promise.all([
						run(`select table_name, column_name, data_type, is_nullable, ordinal_position from ${info(s.catalog, 'columns')} where table_schema = ${lit(s.schema)}`),
						run(`select table_name, table_type from ${info(s.catalog, 'tables')} where table_schema = ${lit(s.schema)}`),
					]);
					const kindOf = new Map(kinds.map(r => [text(r.table_name), /VIEW/i.test(text(r.table_type)) ? 'view' : 'table']));
					const tables = toDiagramTables(
						columns.map(r => ({ table: r.table_name, kind: kindOf.get(text(r.table_name)) ?? 'table', name: r.column_name, type: r.data_type, nullable: /^y/i.test(text(r.is_nullable)), pk: false, pos: r.ordinal_position })),
					);
					return { tables, relations: [] };
				},
				async tableDetails(schema: string, table: string): Promise<TableDetails> {
					const name = qualified(schema, table);
					const ddl = await statement(`show create table ${name}`, 1, { timeoutMs: 60_000 })
						.catch(() => statement(`show create view ${name}`, 1, { timeoutMs: 60_000 }))
						.catch(() => statement(`show create materialized view ${name}`, 1, { timeoutMs: 60_000 }))
						.catch(() => null);
					return { foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: text(ddl?.rows[0]?.[0]) };
				},
				async columnCatalog() {
					const lists = await eachLimit(await catalogs(), 4, async catalog =>
						(await optional(`select table_schema, table_name, column_name, data_type, is_nullable from ${info(catalog, 'columns')} where table_schema <> 'information_schema' order by table_schema, table_name, ordinal_position`)).map(
							r => ({
								schema: `${catalog}.${text(r.table_schema)}`,
								table: r.table_name,
								name: r.column_name,
								type: r.data_type,
								nullable: /^y/i.test(text(r.is_nullable)),
							}),
						),
					);
					return toColumnNames(lists.flat());
				},
				async useSchema(schema: string | null) {
					if (schema === null) context = { ...initial };
					else {
						const s = splitSchema(schema);
						context = { catalog: s.catalog || context.catalog, schema: s.schema };
					}
				},
				bindsParams: true,
				async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement): Promise<QueryResult> {
					const started = Date.now();
					const plain = sql.trim().replace(/;\s*$/, '');
					const literals = bound ? boundLiterals(bound) : [];
					// Bound values: the statement is prepared (in a header) and executed with the values as literals.
					const result = literals.length
						? await statement(`execute tystie_bound using ${literals.join(', ')}`, maxRows, { console: true, prepared: bound?.sql.trim().replace(/;\s*$/, '') })
						: await statement(bound ? bound.sql.trim().replace(/;\s*$/, '') : plain, maxRows, { console: true });
					const notices = result.warnings;
					// INSERT, DELETE, CREATE TABLE AS …: one row with the row count.
					if (result.updateType && result.updateCount !== undefined && result.columns.length <= 1) return { ...queryResult([], [], started, toNumber(result.updateCount)), ...(notices.length ? { notices } : {}) };
					if (!result.columns.length) return { ...queryResult([], [], started), ...(notices.length ? { notices } : {}) };
					return {
						...queryResult(
							result.columns.map(c => c.name),
							result.rows,
							started,
							undefined,
							maxRows,
							result.truncated,
						),
						...(notices.length ? { notices } : {}),
					};
				},
				cancel: stopRunning,
				activity,
				close: async () => {
					await stopRunning();
					http.close();
				},
			};
		},
	};
}

export const trinoDriver = trinoDriverFor('trino');
export const prestoDriver = trinoDriverFor('presto');
