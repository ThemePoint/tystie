import IgniteClient, { type BinaryObject, type CacheClient, type SqlFieldsCursor } from 'apache-ignite-client';
import type { ActivitySession, CellValue, Connection, QueryResult, SchemaInfo, TableChanges, TableDetails, TableIndex, TableShape } from '../../shared/ipc';
import { CLUSTER_COLUMNS, IGNITE_CACHES, isClusterCommand, parseGridCommand, type GridCommand } from '../../shared/gridCommands';
import { inlineParams, literal, qualifiedName, quoteIdent, selectAll, type TableFilter } from '../../shared/sqlNames';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, type Driver, type DriverSession, type Endpoint, type NativeTables } from './types';
import { buildStatements } from './changes';
import { nodeTls, tlsOf } from './tls';

/**
 * Apache Ignite 2.x over the thin client protocol (apache-ignite-client, the Ignite project's Node
 * client; unmaintained since 2018 but the protocol it speaks is still served by 2.17). SQL schemas are
 * schemas with their tables, SYS holds the system views (2.8+), and the caches without a table are
 * listed in `caches`, read with scan queries (read-only, emptied or destroyed with
 * `cache("name").clear()` / `.destroy()`). The console runs Ignite SQL in the connection's schema
 * (PUBLIC unless the database field names another). Saving runs one UPDATE / INSERT / DELETE per row,
 * in order and checked, but not all-or-nothing: Ignite 2 has no SQL transactions on the thin client.
 */

const ENGINE = 'ignite' as const;
const { IgniteClientConfiguration, SqlFieldsQuery, ScanQuery, BinaryObject: BinaryObjectClass } = IgniteClient;
/** Rows a scan skips at most to reach a page of a cache. */
const MAX_OFFSET = 100_000;
const PAGE = 1000;

/** Java class names of SYS.TABLE_COLUMNS as SQL type names. */
const JAVA_TYPES: Record<string, string> = {
	'java.lang.Integer': 'INT',
	'java.lang.Long': 'BIGINT',
	'java.lang.Short': 'SMALLINT',
	'java.lang.Byte': 'TINYINT',
	'java.lang.Boolean': 'BOOLEAN',
	'java.lang.Double': 'DOUBLE',
	'java.lang.Float': 'REAL',
	'java.math.BigDecimal': 'DECIMAL',
	'java.lang.String': 'VARCHAR',
	'java.sql.Timestamp': 'TIMESTAMP',
	'java.util.Date': 'TIMESTAMP',
	'java.sql.Date': 'DATE',
	'java.sql.Time': 'TIME',
	'java.time.LocalDate': 'DATE',
	'java.time.LocalDateTime': 'TIMESTAMP',
	'java.time.LocalTime': 'TIME',
	'java.util.UUID': 'UUID',
	'[B': 'BINARY',
	'java.lang.Character': 'CHAR',
};
const sqlType = (javaType: unknown): string => JAVA_TYPES[String(javaType ?? '')] ?? String(javaType ?? '').replace(/^.*\./, '');

/** 16 bytes (how the client reads a UUID) as its text. */
const uuidText = (bytes: number[]): string => {
	const hex = Buffer.from(bytes).toString('hex');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/** A value from the client as a grid cell; binary objects need their fields read first (see plain). */
function cell(value: unknown): CellValue {
	if (value === null || value === undefined) return null;
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
	if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `\\x${Buffer.from(value).toString('hex')}`;
	if (Array.isArray(value)) return JSON.stringify(value);
	if (typeof value === 'object') {
		// Decimal, Long, EnumItem: their own text.
		const own = (value as { toString?: () => string }).toString;
		if (own && own !== Object.prototype.toString) return own.call(value);
		return JSON.stringify(value);
	}
	return String(value);
}

/** Binary objects (and what they hold) as plain values for JSON. */
async function plain(value: unknown, depth: number = 0): Promise<unknown> {
	if (value instanceof BinaryObjectClass) {
		const out: Record<string, unknown> = {};
		const bo = value as BinaryObject;
		for (const field of bo.getFieldNames()) out[field] = depth > 5 ? '…' : await plain(await bo.getField(field).catch(() => null), depth + 1);
		return out;
	}
	// One after another: reading a binary object may ask the server for its type (see serialized below).
	if (Array.isArray(value) || value instanceof Set) {
		const out: unknown[] = [];
		for (const v of value) out.push(await plain(v, depth + 1));
		return out;
	}
	if (value instanceof Map) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of value) out[String(k)] = await plain(v, depth + 1);
		return out;
	}
	if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
		const own = (value as { toString?: () => string }).toString;
		if (own && own !== Object.prototype.toString) return own.call(value);
	}
	return value;
}

/**
 * Reads a cursor row by row. Its first page arrives with the query and is read on the first call;
 * `hasMore()` only knows about later ones.
 */
function reader<T>(cursor: { hasMore(): boolean; getValue(): Promise<T | null | undefined> }): () => Promise<T | undefined> {
	let first = true;
	return async () => {
		if (!first && !cursor.hasMore()) return undefined;
		first = false;
		return (await cursor.getValue()) ?? undefined;
	};
}

const isMissingTable = (err: unknown): boolean => /Table "?[\w.]+"? not found|Failed to parse query|Schema "?SYS"? not found/i.test((err as Error)?.message ?? '');

export const igniteDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = endpoint.host ?? connection.host ?? 'localhost';
		const port = endpoint.port ?? connection.port ?? 10800;
		const address = `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
		const more = endpoint.tunneled
			? []
			: (param(connection, 'nodes') ?? '')
					.split(/[\s,]+/)
					.map(s => s.trim())
					.filter(Boolean);
		const config = new IgniteClientConfiguration(address, ...more);
		if (connection.auth === 'password') config.setUserName(connection.user ?? '').setPassword(endpoint.password ?? '');
		const own = tlsOf(endpoint);
		if (own && own.mode !== 'disable') config.setConnectionOptions(true, nodeTls(own, endpoint.servername));
		const client = new IgniteClient();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				client.connect(config),
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => reject(new Error(`No answer from ${address} within ${CONNECT_TIMEOUT_MS / 1000} s`)), CONNECT_TIMEOUT_MS);
				}),
			]);
		} catch (err) {
			client.disconnect();
			throw err;
		} finally {
			clearTimeout(timer);
		}
		const readOnly = !!connection.readOnly;
		let schemaNow = connection.database?.trim() || 'PUBLIC';
		const defaultSchema = schemaNow;

		/**
		 * SQL runs "on a cache". Cache id 0 is none, which the servers accept for SQL (2.7+); older ones get
		 * the first cache there is.
		 */
		const noCache = client.getCache('tystie');
		noCache._cacheId = 0;
		let sqlCache: CacheClient = noCache;
		async function openSql(sql: string, options: { args?: unknown[]; schema?: string; pageSize?: number } = {}): Promise<SqlFieldsCursor> {
			const q = new SqlFieldsQuery(sql)
				.setSchema(options.schema ?? schemaNow)
				.setIncludeFieldNames(true)
				.setPageSize(options.pageSize ?? PAGE);
			if (options.args?.length) q.setArgs(...options.args);
			try {
				return await sqlCache.query(q);
			} catch (err) {
				if (sqlCache !== noCache || !/Cache does not exist/i.test((err as Error)?.message ?? '')) throw err;
				const first = (await client.cacheNames())[0];
				if (!first) throw new Error('Ignite runs SQL on a cache, and this cluster has none yet');
				sqlCache = client.getCache(first);
				return sqlCache.query(q);
			}
		}
		/** All rows of a statement as objects by (upper case) column name. */
		async function rowsOf(sql: string, args: unknown[] = [], schema?: string): Promise<Record<string, unknown>[]> {
			const cursor = await openSql(sql, { args, schema });
			const names = cursor.getFieldNames().map(n => n.toUpperCase());
			return (await cursor.getAll()).map(r => Object.fromEntries(names.map((n, i) => [n, r[i]])));
		}

		const version = await rowsOf('select VERSION from SYS.NODES where IS_CLIENT = false')
			.then(r => String(r[0]?.VERSION ?? '').replace(/#.*$/, ''))
			.catch(() => '');

		// ---- catalog ----

		interface TableRow {
			schema: string;
			table: string;
			cache: string;
		}
		async function tables(): Promise<TableRow[]> {
			try {
				return (await rowsOf('select SCHEMA_NAME, TABLE_NAME, CACHE_NAME from SYS.TABLES')).map(r => ({ schema: String(r.SCHEMA_NAME), table: String(r.TABLE_NAME), cache: String(r.CACHE_NAME ?? '') }));
			} catch (err) {
				// Before 2.8: H2's own catalog.
				if (!isMissingTable(err)) throw err;
				return (await rowsOf("select TABLE_SCHEMA, TABLE_NAME from INFORMATION_SCHEMA.TABLES where TABLE_TYPE = 'TABLE' and TABLE_SCHEMA <> 'INFORMATION_SCHEMA'")).map(r => ({
					schema: String(r.TABLE_SCHEMA),
					table: String(r.TABLE_NAME),
					cache: '',
				}));
			}
		}
		const sysViews = (): Promise<string[]> =>
			rowsOf('select NAME from SYS.VIEWS')
				.then(r => r.map(v => String(v.NAME)).sort())
				.catch(() => []);
		const schemaNames = (): Promise<string[]> =>
			rowsOf('select SCHEMA_NAME from SYS.SCHEMAS')
				.then(r => r.map(s => String(s.SCHEMA_NAME)))
				.catch(() => ['PUBLIC']);

		interface ColumnRow {
			schema: string;
			table: string;
			name: string;
			type: string;
			nullable: boolean;
			pk: boolean;
			hasDefault: boolean;
		}
		async function columns(schema?: string, table?: string): Promise<ColumnRow[]> {
			const where = schema !== undefined && table !== undefined ? ' where SCHEMA_NAME = ? and TABLE_NAME = ?' : '';
			const args = where ? [schema, table] : [];
			try {
				const rows = await rowsOf(`select SCHEMA_NAME, TABLE_NAME, COLUMN_NAME, TYPE, NULLABLE, PK, DEFAULT_VALUE from SYS.TABLE_COLUMNS${where}`, args);
				// _KEY and _VAL are the cache entry itself, beside the columns.
				return rows
					.filter(r => !/^_(KEY|VAL)$/.test(String(r.COLUMN_NAME)))
					.map(r => ({
						schema: String(r.SCHEMA_NAME),
						table: String(r.TABLE_NAME),
						name: String(r.COLUMN_NAME),
						type: sqlType(r.TYPE),
						nullable: r.NULLABLE !== false,
						pk: r.PK === true,
						hasDefault: r.DEFAULT_VALUE !== null && r.DEFAULT_VALUE !== undefined,
					}));
			} catch (err) {
				if (!isMissingTable(err)) throw err;
				const rows = await rowsOf(
					`select TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, TYPE_NAME, IS_NULLABLE, COLUMN_DEFAULT from INFORMATION_SCHEMA.COLUMNS${where ? ' where TABLE_SCHEMA = ? and TABLE_NAME = ?' : ''} order by ORDINAL_POSITION`,
					args,
				);
				return rows
					.filter(r => !/^_(KEY|VAL)$/.test(String(r.COLUMN_NAME)))
					.map(r => ({
						schema: String(r.TABLE_SCHEMA),
						table: String(r.TABLE_NAME),
						name: String(r.COLUMN_NAME),
						type: String(r.TYPE_NAME),
						nullable: r.IS_NULLABLE !== 'NO',
						pk: false,
						hasDefault: r.COLUMN_DEFAULT !== null && r.COLUMN_DEFAULT !== undefined,
					}));
			}
		}
		/** The column names of a table or view in their order (TABLE_COLUMNS has none), from a read of no rows. */
		async function columnOrder(schema: string, table: string): Promise<string[]> {
			const cursor = await openSql(`select * from ${qualifiedName(ENGINE, schema, table)} limit 0`, { schema });
			const names = cursor.getFieldNames();
			await cursor.close().catch(() => undefined);
			return names;
		}
		/** A table's columns in their order. */
		async function tableColumns(schema: string, table: string): Promise<ColumnRow[]> {
			const list = await columns(schema, table);
			const order = await columnOrder(schema, table).catch((): string[] => []);
			const at = (name: string): number => (order.indexOf(name) < 0 ? order.length : order.indexOf(name));
			return list.sort((a, b) => at(a.name) - at(b.name));
		}

		/** Caches without an SQL table (key-value only). */
		async function plainCaches(list?: TableRow[]): Promise<string[]> {
			const withTable = new Set((list ?? (await tables())).map(t => t.cache));
			return (await client.cacheNames()).filter(c => !withTable.has(c) && !c.startsWith('ignite-sys')).sort((a, b) => a.localeCompare(b));
		}

		// ---- caches ----

		async function cacheRows(name: string, limit: number, offset: number): Promise<{ rows: CellValue[][]; truncated: boolean }> {
			if (offset > MAX_OFFSET) throw new Error(`Scans read from the start: pages after ${MAX_OFFSET.toLocaleString('en')} entries are not shown`);
			const cursor = await client.getCache(name).query(new ScanQuery().setPageSize(Math.min(PAGE, offset + limit + 1)));
			const rows: CellValue[][] = [];
			let seen = 0;
			let truncated = false;
			const next = reader(cursor);
			try {
				for (;;) {
					const entry = await next();
					if (!entry) break;
					if (seen++ < offset) continue;
					if (rows.length >= limit) {
						truncated = true;
						break;
					}
					const key = await plain(entry.getKey());
					rows.push([cell(key), cell(await plain(entry.getValue()))]);
				}
			} finally {
				await cursor.close().catch(() => undefined);
			}
			return { rows, truncated };
		}

		// ---- SQL ----

		/** Reads up to maxRows of a statement; DML and DDL answer with their row count. */
		async function run(sql: string, maxRows: number, options: { args?: unknown[]; schema?: string } = {}): Promise<QueryResult> {
			const started = Date.now();
			const cursor = await openSql(sql, { ...options, pageSize: Math.min(Math.max(maxRows + 1, 16), PAGE) });
			stopping = false;
			try {
				const names = cursor.getFieldNames();
				const rows: CellValue[][] = [];
				let truncated = false;
				const next = reader(cursor);
				for (;;) {
					const row = await next();
					if (!row) break;
					if (rows.length >= maxRows) {
						truncated = true;
						break;
					}
					const cells: CellValue[] = [];
					for (const v of row) cells.push(cell(await plain(v)));
					rows.push(cells);
					if (stopping) break;
				}
				const reads = /^\s*(\(|select|with|explain|show|values|table)\b/i.test(sql.replace(/^(\s*--[^\n]*\n)+/, ''));
				if (!reads && names.length === 1 && names[0].toUpperCase() === 'UPDATED') return { columns: [], rows: [], truncated: false, affected: Number(rows[0]?.[0] ?? 0), durationMs: Date.now() - started };
				return { columns: names, rows, truncated, durationMs: Date.now() - started };
			} finally {
				await cursor.close().catch(() => undefined);
			}
		}
		/** Set by cancel: the read in progress stops after its current row. */
		let stopping = false;

		async function runCommand(command: GridCommand, started: number): Promise<QueryResult> {
			if (command.kind !== 'cache') throw new Error(`${command.kind}(…) is a Hazelcast command`);
			if (!(await client.cacheNames()).includes(command.name)) throw new Error(`There is no cache named ${command.name}`);
			const cache = client.getCache(command.name);
			if (command.op === 'size') return { columns: ['size'], rows: [[String(await cache.getSize())]], truncated: false, durationMs: Date.now() - started };
			if (readOnly) throw new Error('This connection is read-only');
			const before = await cache.getSize().catch(() => undefined);
			if (command.op === 'clear') await cache.clear();
			else await client.destroyCache(command.name);
			return { columns: [], rows: [], truncated: false, affected: before, durationMs: Date.now() - started };
		}

		const shapeOf = async (schema: string, table: string): Promise<Omit<TableShape, 'readOnly'>> => {
			if (schema === IGNITE_CACHES) return { kind: 'table', columns: ['key', 'value'].map(name => ({ name, type: '', nullable: true, hasDefault: false, generated: false })), primaryKey: [] };
			if (schema === 'SYS') return { kind: 'view', columns: (await columnOrder('SYS', table)).map(name => ({ name, type: '', nullable: true, hasDefault: false, generated: false })), primaryKey: [] };
			const list = await tableColumns(schema, table);
			return {
				kind: 'table',
				columns: list.map(c => ({ name: c.name, type: c.type, nullable: c.nullable && !c.pk, hasDefault: c.hasDefault, generated: false })),
				primaryKey: list.filter(c => c.pk).map(c => c.name),
			};
		};

		/**
		 * The edits as statements (changes.ts), each `?` typed after its column: Ignite takes `ID = ?`
		 * as a cache key lookup with the value as sent, so the text '7' would miss the int key 7.
		 */
		function statementsFor(schema: string, table: string, shape: TableShape, changes: TableChanges): ReturnType<typeof buildStatements> {
			const statements = buildStatements(ENGINE, schema, table, shape, changes);
			const types = new Map(shape.columns.map(c => [c.name, c.type.toUpperCase()]));
			// The columns of each statement's parameters, in the order changes.ts binds them.
			const order: string[][] = [
				...(changes.deletes ?? []).map(() => shape.primaryKey),
				...(changes.updates ?? []).filter(u => Object.keys(u.values ?? {}).length).map(u => [...Object.keys(u.values), ...shape.primaryKey]),
				...(changes.inserts ?? []).map(i => Object.keys(i.values ?? {})),
			];
			const typedAs = (type: string | undefined): string | null => {
				const t = (type ?? '').replace(/\(.*$/, '');
				return /^(INT|INTEGER|BIGINT|SMALLINT|TINYINT|DOUBLE|REAL|FLOAT|DECIMAL|BOOLEAN|DATE|TIME|TIMESTAMP|UUID)$/.test(t) ? (t === 'DECIMAL' ? 'DECIMAL(38, 10)' : t) : null;
			};
			return statements.map((st, n) => {
				let i = 0;
				const sql = st.sql.replace(/\?/g, () => {
					const as = typedAs(types.get(order[n]?.[i++] ?? ''));
					return as ? `CAST(? AS ${as})` : '?';
				});
				return { ...st, sql };
			});
		}

		const native: NativeTables = {
			async rows(schema: string, table: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
				if (schema !== IGNITE_CACHES) return run(selectAll(ENGINE, schema, table, limit, filter, offset), limit);
				if (filter.where?.trim() || filter.orderBy?.trim()) throw new Error('Caches without a table are read in key order of their partitions: no filter or sorting. Give them an SQL table (QueryEntity) for that');
				const started = Date.now();
				const r = await cacheRows(table, limit, offset);
				return { columns: ['key', 'value'], rows: r.rows, truncated: r.truncated, durationMs: Date.now() - started };
			},
			async count(schema: string, table: string, filter: TableFilter): Promise<number> {
				if (schema === IGNITE_CACHES) return client.getCache(table).getSize();
				const where = filter.where?.trim();
				const r = await run(`select count(*) from ${qualifiedName(ENGINE, schema, table)}${where ? ` where ${where}` : ''}`, 1);
				return Number(r.rows[0]?.[0] ?? 0);
			},
			preview(schema: string, table: string, shape: TableShape, changes: TableChanges): string[] {
				return statementsFor(schema, table, shape, changes).map(s => `${inlineParams(ENGINE, s.sql, s.params)};`);
			},
			...(readOnly
				? {}
				: {
						async apply(schema: string, table: string, shape: TableShape, changes: TableChanges): Promise<void> {
							if (schema === IGNITE_CACHES || schema === 'SYS') throw new Error('Only SQL tables can be edited');
							const statements = statementsFor(schema, table, shape, changes);
							let done = 0;
							for (const s of statements) {
								const result = await run(s.sql, 1, { args: s.params }).catch((err: unknown) => {
									throw new Error(`${done ? `${done} of ${statements.length} changes were saved; then ` : ''}${(err as Error).message}`);
								});
								if (s.exactlyOne && result.affected !== 1)
									throw new Error(
										`${done ? `${done} of ${statements.length} changes were saved; then ` : ''}${result.affected ? `the primary key of an edited row matched ${result.affected} rows` : 'an edited row no longer exists in the table'}`,
									);
								done++;
							}
						},
					}),
		};

		const session: DriverSession = {
			serverVersion: version ? `Apache Ignite ${version}` : 'Apache Ignite 2',
			native,

			async ping() {
				await run('select 1', 1);
			},

			async listSchemas(): Promise<SchemaInfo[]> {
				const list = await tables();
				const names = await schemaNames();
				const views = await sysViews();
				const caches = await plainCaches(list);
				const sizes = new Map<string, number>();
				for (const c of new Set([...list.map(t => t.cache).filter(Boolean), ...caches]))
					sizes.set(
						c,
						await client
							.getCache(c)
							.getSize()
							.catch(() => 0),
					);
				const map = new Map<string, SchemaInfo>(names.filter(n => n !== 'SYS').map(n => [n, { name: n, tables: [] }]));
				for (const t of list) (map.get(t.schema) ?? map.set(t.schema, { name: t.schema, tables: [] }).get(t.schema)!).tables.push({ name: t.table, kind: 'table', rowEstimate: sizes.get(t.cache) ?? 0, sizeBytes: 0 });
				const out = [...map.values()].sort((a, b) => (a.name === defaultSchema ? -1 : b.name === defaultSchema ? 1 : a.name.localeCompare(b.name)));
				for (const s of out) s.tables.sort((a, b) => a.name.localeCompare(b.name));
				if (caches.length) out.push({ name: IGNITE_CACHES, tables: caches.map(c => ({ name: c, kind: 'table' as const, rowEstimate: sizes.get(c) ?? 0, sizeBytes: 0, note: 'cache' })) });
				if (views.length) out.push({ name: 'SYS', tables: views.map(v => ({ name: v, kind: 'view' as const, rowEstimate: 0, sizeBytes: 0 })) });
				return out;
			},

			async listObjects() {
				return [];
			},

			async query(sql: string, maxRows: number = MAX_QUERY_ROWS): Promise<QueryResult> {
				const command = parseGridCommand(sql);
				if (command) return runCommand(command, Date.now());
				// Nodes with their heap and CPU (SYS views, 2.9+), see gridCommands.
				if (isClusterCommand(sql)) {
					const started = Date.now();
					const result = await run(
						`select n.CONSISTENT_ID, n.ADDRESSES, n.VERSION, case when n.IS_CLIENT then 'client' else 'server' end, m.HEAP_MEMORY_USED, m.HEAP_MEMORY_MAX, m.CUR_CPU_LOAD, m.UPTIME from SYS.NODES n left join SYS.NODE_METRICS m on m.NODE_ID = n.NODE_ID order by n.NODE_ORDER`,
						maxRows,
					);
					return { ...result, columns: [...CLUSTER_COLUMNS], durationMs: Date.now() - started };
				}
				return run(sql.trim().replace(/;\s*$/, ''), maxRows);
			},

			async cancel() {
				// The thin client protocol of this client can't stop a statement on the server: the read stops paging.
				stopping = true;
			},

			async useSchema(schema: string | null) {
				schemaNow = schema ?? defaultSchema;
			},

			tableInfo: shapeOf,

			async diagram(schema: string) {
				if (schema === IGNITE_CACHES || schema === 'SYS') return { tables: [], relations: [] };
				const byTable = new Map<string, ColumnRow[]>();
				for (const c of await columns()) if (c.schema === schema) (byTable.get(c.table) ?? byTable.set(c.table, []).get(c.table)!).push(c);
				return { tables: [...byTable].map(([name, cols]) => ({ name, kind: 'table' as const, columns: cols.map(c => ({ name: c.name, type: c.type, nullable: c.nullable, pk: c.pk })) })), relations: [] };
			},

			async tableDetails(schema: string, table: string): Promise<TableDetails> {
				const empty: TableDetails = { foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: '' };
				if (schema === IGNITE_CACHES) return { ...empty, ddl: `-- Cache ${JSON.stringify(table)} without an SQL table: created by the application (getOrCreateCache), not by DDL.` };
				if (schema === 'SYS') return { ...empty, ddl: `-- System view SYS.${table}` };
				const cols = await tableColumns(schema, table);
				const info = (await rowsOf('select CACHE_NAME, AFFINITY_KEY_COLUMN, KEY_TYPE_NAME, VALUE_TYPE_NAME from SYS.TABLES where SCHEMA_NAME = ? and TABLE_NAME = ?', [schema, table]).catch(() => []))[0];
				const indexRows = await rowsOf('select INDEX_NAME, COLUMNS, IS_PK, IS_UNIQUE, INDEX_TYPE from SYS.INDEXES where SCHEMA_NAME = ? and TABLE_NAME = ?', [schema, table]).catch(() => []);
				const q = (n: string): string => quoteIdent(ENGINE, n);
				const name = qualifiedName(ENGINE, schema, table);
				/** `"A" ASC, "B" DESC` as column names. */
				const indexColumns = (text: unknown): string[] =>
					String(text ?? '')
						.split(',')
						.map(c =>
							c
								.trim()
								.replace(/\s+(ASC|DESC)$/i, '')
								.replace(/^"(.*)"$/, '$1'),
						)
						.filter(c => c && !/^_(KEY|VAL)$/.test(c));
				const pkNames = cols.filter(c => c.pk).map(c => c.name);
				// `_key_PK` is the primary key (on _KEY); the `…_proxy` and hash indexes are Ignite's own copies.
				const indexes: TableIndex[] = indexRows
					.filter(i => !/_proxy$|_hash$/i.test(String(i.INDEX_NAME)) && String(i.INDEX_TYPE) !== 'HASH')
					.map(i => {
						const primary = i.IS_PK === true;
						return {
							name: String(i.INDEX_NAME),
							columns: primary ? pkNames : indexColumns(i.COLUMNS),
							unique: primary || i.IS_UNIQUE === true,
							primary,
							definition: primary ? `PRIMARY KEY (${pkNames.map(q).join(', ')})` : `${String(i.INDEX_TYPE ?? '')} (${String(i.COLUMNS ?? '').replace(/,?\s*"_KEY" ASC/g, '')})`,
						};
					})
					.sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
				const pk = pkNames.map(q);
				const options = [info?.CACHE_NAME ? `CACHE_NAME=${String(info.CACHE_NAME)}` : '', info?.AFFINITY_KEY_COLUMN ? `AFFINITY_KEY=${String(info.AFFINITY_KEY_COLUMN)}` : ''].filter(Boolean).join(',');
				const ddl = [
					`CREATE TABLE ${name} (\n${[...cols.map(c => `  ${q(c.name)} ${c.type}${c.nullable || c.pk ? '' : ' NOT NULL'}`), ...(pk.length ? [`  PRIMARY KEY (${pk.join(', ')})`] : [])].join(',\n')}\n)${options ? ` WITH "${options}"` : ''};`,
					...indexes.filter(i => !i.primary).map(i => `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${q(i.name)} ON ${name} (${/\((.*)\)$/.exec(i.definition ?? '')?.[1] ?? i.columns.map(q).join(', ')});`),
				].join('\n');
				return { ...empty, indexes, ddl };
			},

			async columnCatalog() {
				const catalog: Record<string, Record<string, [string, string, 0 | 1][]>> = {};
				for (const c of await columns().catch(() => [])) ((catalog[c.schema] ??= {})[c.table] ??= []).push([c.name, c.type, c.nullable ? 1 : 0]);
				return catalog;
			},

			activity: {
				// 2.9+: the statements running on the cluster, stopped with KILL QUERY (2.10+).
				async sessions(): Promise<ActivitySession[]> {
					const rows = await rowsOf('select QUERY_ID, SQL, SCHEMA_NAME, START_TIME, DURATION, ORIGIN_NODE_ID, INITIATOR_ID from SYS.SQL_QUERIES').catch((err: unknown) => {
						if (isMissingTable(err)) throw new Error('This Ignite version has no session list (SYS.SQL_QUERIES came with 2.9)');
						throw err;
					});
					return rows
						.filter(r => !/SYS\.SQL_QUERIES/i.test(String(r.SQL ?? '')))
						.map(r => ({
							id: String(r.QUERY_ID),
							user: '',
							client: Array.isArray(r.ORIGIN_NODE_ID) ? uuidText(r.ORIGIN_NODE_ID as number[]) : String(r.ORIGIN_NODE_ID ?? ''),
							database: String(r.SCHEMA_NAME ?? ''),
							application: String(r.INITIATOR_ID ?? ''),
							state: 'active',
							wait: '',
							startedAt: r.START_TIME instanceof Date ? r.START_TIME.toISOString() : null,
							durationMs: r.DURATION === null || r.DURATION === undefined ? null : Number(r.DURATION),
							query: String(r.SQL ?? '').slice(0, 20_000),
							blockedBy: [],
						}));
				},
				async stop(id: string) {
					if (!/^[\w-]+_\d+$/.test(id)) throw new Error('Invalid query id');
					await run(`KILL QUERY ${literal(ENGINE, id)}`, 1);
				},
			},

			async close() {
				client.disconnect();
			},
		};
		// The client mixes up answers when several requests are open and replies arrive while it decodes
		// one (its socket handler is async): every call of the session waits for the one before.
		let last: Promise<unknown> = Promise.resolve();
		const serialized =
			<A extends unknown[], R>(fn: (...args: A) => Promise<R> | R) =>
			(...args: A): Promise<R> => {
				const next = last.then(
					() => fn(...args),
					() => fn(...args),
				);
				last = next.catch(() => undefined);
				return next;
			};
		const wrap = <T extends object>(target: T, skip: string[] = []): void => {
			for (const [key, value] of Object.entries(target)) if (typeof value === 'function' && !skip.includes(key)) (target as Record<string, unknown>)[key] = serialized(value.bind(target) as (...args: unknown[]) => Promise<unknown>);
		};
		wrap(session, ['cancel']);
		wrap(native);
		if (session.activity) wrap(session.activity);
		return session;
	},
};
