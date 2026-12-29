import { auth, Client, policies, types, type ClientOptions } from 'cassandra-driver';
import type { ActivitySession, CellValue, ColumnInfo, Connection, DiagramTable, ObjectGroup, QueryResult, SchemaInfo, TableChanges, TableDetails, TableShape } from '../../shared/ipc';
import { qualifiedName, quoteIdent, type TableFilter } from '../../shared/sqlNames';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, toCell, type Driver, type DriverSession, type Endpoint, type NativeTables } from './types';
import { nodeTls, tlsOf } from './tls';
import type { BoundStatement } from '../../shared/sqlParams';

/**
 * Apache Cassandra (and ScyllaDB) over CQL. Keyspaces are schemas. CQL has no OFFSET, so pages are read
 * with the driver's paging state; filters on other columns than the key get ALLOW FILTERING. Edits are
 * written as one logged BATCH (atomic, though not isolated), with values typed after their column.
 */

const SYSTEM_KEYSPACES = new Set(['system', 'system_auth', 'system_schema', 'system_distributed', 'system_traces', 'system_views', 'system_virtual_schema', 'dse_system', 'dse_security', 'dse_leases', 'dse_insights', 'dse_perf', 'solr_admin']);
/** Rows skipped at most to reach a page (CQL reads them; there is no OFFSET). */
const MAX_OFFSET = 100_000;
/** Rows read per round trip. */
const FETCH_SIZE = 500;

const ENGINE = 'cassandra' as const;
const q = (name: string): string => quoteIdent(ENGINE, name);

/** A CQL value as a grid cell: driver types (Long, Uuid, BigDecimal, LocalDate, …) as text, collections as JSON. */
function cell(value: unknown): CellValue {
	if (value === null || value === undefined) return null;
	if (value instanceof Date || Buffer.isBuffer(value) || typeof value !== 'object') return toCell(value);
	if (value instanceof Map) return JSON.stringify(Object.fromEntries([...value].map(([k, v]) => [String(plain(k)), plain(v)])));
	if (Array.isArray(value) || value instanceof Set || value instanceof types.Tuple) return JSON.stringify(plain(value));
	if (value.constructor && value.constructor !== Object) return String(value);
	return JSON.stringify(plain(value));
}

/** Driver values inside collections and UDTs, as JSON-friendly values. */
function plain(value: unknown): unknown {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) return value.toISOString();
	if (Buffer.isBuffer(value)) return `0x${value.toString('hex')}`;
	if (value instanceof Set || Array.isArray(value)) return [...value].map(plain);
	if (value instanceof types.Tuple) return value.values().map(plain);
	if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [String(plain(k)), plain(v)]));
	if (typeof value === 'object' && value.constructor === Object) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
	if (typeof value === 'object') {
		const n = Number(String(value));
		// Long, Integer and BigDecimal stay text when a JS number would round them.
		return typeof value === 'object' && /^-?\d+(\.\d+)?$/.test(String(value)) && String(n) === String(value) ? n : String(value);
	}
	return value;
}

/** A cell's text as the JS value the driver writes for a CQL type (prepared statements are typed). */
function typed(text: CellValue, type: string): unknown {
	if (text === null) return null;
	const t = type.toLowerCase().replace(/^frozen<(.*)>$/, '$1');
	const fail = (): never => {
		throw new Error(`"${text}" is not a valid ${type}`);
	};
	switch (t) {
		case 'int':
		case 'smallint':
		case 'tinyint':
		case 'float':
		case 'double': {
			const n = Number(text);
			return text.trim() !== '' && Number.isFinite(n) ? n : fail();
		}
		case 'bigint':
		case 'counter':
			return /^-?\d+$/.test(text.trim()) ? types.Long.fromString(text.trim()) : fail();
		case 'varint':
			return /^-?\d+$/.test(text.trim()) ? types.Integer.fromString(text.trim()) : fail();
		case 'decimal':
			return /^-?\d+(\.\d+)?$/.test(text.trim()) ? types.BigDecimal.fromString(text.trim()) : fail();
		case 'boolean':
			return /^(true|false)$/i.test(text.trim()) ? text.trim().toLowerCase() === 'true' : fail();
		case 'uuid':
			return types.Uuid.fromString(text.trim());
		case 'timeuuid':
			return types.TimeUuid.fromString(text.trim());
		case 'timestamp': {
			const d = new Date(text.trim());
			return Number.isNaN(d.getTime()) ? fail() : d;
		}
		case 'date':
			return types.LocalDate.fromString(text.trim());
		case 'time':
			return types.LocalTime.fromString(text.trim());
		case 'inet':
			return types.InetAddress.fromString(text.trim());
		case 'blob':
			return Buffer.from(text.trim().replace(/^0x/i, ''), 'hex');
		case 'text':
		case 'varchar':
		case 'ascii':
			return text;
		default:
			// Collections, tuples and UDTs are typed as JSON; the driver converts by the prepared types.
			try {
				return JSON.parse(text);
			} catch {
				return fail();
			}
	}
}

/** A typed value written into CQL text (previews only; saving binds parameters). */
function literal(value: unknown): string {
	if (value === null || value === undefined) return 'null';
	if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	if (value instanceof Date) return `'${value.toISOString()}'`;
	if (Buffer.isBuffer(value)) return `0x${value.toString('hex')}`;
	if (value instanceof types.LocalDate || value instanceof types.LocalTime || value instanceof types.InetAddress) return `'${String(value)}'`;
	if (Array.isArray(value)) return `[${value.map(literal).join(', ')}]`;
	if (typeof value === 'object' && value.constructor === Object)
		return `{${Object.entries(value)
			.map(([k, v]) => `${literal(k)}: ${literal(v)}`)
			.join(', ')}}`;
	return String(value);
}

interface Column {
	name: string;
	type: string;
	kind: 'partition_key' | 'clustering' | 'regular' | 'static';
	position: number;
	order: string;
}

export const cassandraDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = endpoint.host ?? connection.host ?? 'localhost';
		const port = endpoint.port ?? connection.port ?? 9042;
		const dataCenter = param(connection, 'localDataCenter');
		const user = endpoint.user ?? connection.user;
		const own = tlsOf(endpoint);
		const tls = own ? own.mode !== 'disable' : /^(1|true|yes)$/i.test(param(connection, 'ssl') ?? param(connection, 'tls') ?? '');
		const options: ClientOptions = {
			contactPoints: [`${host.includes(':') ? `[${host}]` : host}:${port}`],
			// Without a data center every node is used in turn: fine for a client like this one.
			...(dataCenter ? { localDataCenter: dataCenter } : { policies: { loadBalancing: new policies.loadBalancing.RoundRobinPolicy() } }),
			...(connection.database ? { keyspace: connection.database } : {}),
			...(connection.auth !== 'none' && user ? { authProvider: new auth.PlainTextAuthProvider(user, endpoint.password ?? '') } : {}),
			...(tls ? { sslOptions: (own ? nodeTls(own, endpoint.servername ?? host) : {}) as ClientOptions['sslOptions'] } : {}),
			socketOptions: { connectTimeout: CONNECT_TIMEOUT_MS, readTimeout: 120_000 },
		};
		const client = new Client(options);
		await client.connect();
		const run = async (cql: string, params: unknown[] = []): Promise<types.Row[]> => (await client.execute(cql, params, { prepare: params.length > 0 })).rows;
		const [local] = await run('select release_version from system.local');
		const scylla = await run('select * from system.versions')
			.then(r => String(r[0]?.version ?? ''))
			.catch(() => '');
		const readOnly = !!connection.readOnly;

		const keyspaces = async (): Promise<string[]> =>
			(await run('select keyspace_name from system_schema.keyspaces'))
				.map(r => String(r.keyspace_name))
				.filter(k => !SYSTEM_KEYSPACES.has(k))
				.sort();

		const columnsOf = async (keyspace: string, table: string): Promise<Column[]> =>
			(await run('select column_name, type, kind, position, clustering_order from system_schema.columns where keyspace_name = ? and table_name = ?', [keyspace, table]))
				.map(r => ({ name: String(r.column_name), type: String(r.type), kind: r.kind as Column['kind'], position: Number(r.position), order: String(r.clustering_order ?? 'none') }))
				.sort((a, b) => {
					const rank = { partition_key: 0, clustering: 1, static: 2, regular: 3 };
					return rank[a.kind] - rank[b.kind] || (a.kind === 'regular' || a.kind === 'static' ? a.name.localeCompare(b.name) : a.position - b.position);
				});

		const isView = async (keyspace: string, table: string): Promise<boolean> => (await run('select view_name from system_schema.views where keyspace_name = ? and view_name = ?', [keyspace, table]).catch(() => [])).length > 0;

		const shapeOf = async (keyspace: string, table: string): Promise<{ shape: Omit<TableShape, 'readOnly'>; columns: Column[] }> => {
			const columns = await columnsOf(keyspace, table);
			const key = columns.filter(c => c.kind === 'partition_key' || c.kind === 'clustering').map(c => c.name);
			const view = await isView(keyspace, table);
			const counter = columns.some(c => c.type === 'counter');
			return {
				columns,
				shape: {
					kind: view ? 'view' : 'table',
					columns: columns.map((c): ColumnInfo => ({ name: c.name, type: c.type, nullable: c.kind === 'regular' || c.kind === 'static', hasDefault: false, generated: false })),
					// Counter tables only take UPDATE … SET c = c + n; they are not edited in the grid.
					primaryKey: counter ? [] : key,
				},
			};
		};

		/** CQL for a page: the filter as typed, ALLOW FILTERING when it is not only the key. */
		const selectFor = (keyspace: string, table: string, filter: TableFilter, limit?: number): string => {
			const where = filter.where?.trim();
			const orderBy = filter.orderBy?.trim();
			return `select * from ${qualifiedName(ENGINE, keyspace, table)}${where ? ` where ${where}` : ''}${orderBy ? ` order by ${orderBy}` : ''}${limit ? ` limit ${limit}` : ''}${where && !/\ballow\s+filtering\b/i.test(where) ? ' allow filtering' : ''}`;
		};

		/** Reads up to `limit` rows after skipping `offset` (paging state; CQL can't skip). */
		async function page(cql: string, limit: number, offset: number): Promise<QueryResult> {
			const started = Date.now();
			if (offset > MAX_OFFSET) throw new Error(`Cassandra can't skip more than ${MAX_OFFSET.toLocaleString('en')} rows; narrow the filter`);
			const rows: types.Row[] = [];
			let columns: string[] = [];
			let pageState: string | undefined;
			let skipped = 0;
			do {
				const result = await client.execute(cql, [], { prepare: false, fetchSize: FETCH_SIZE, pageState });
				columns = result.columns?.map(c => c.name) ?? columns;
				for (const row of result.rows) {
					if (skipped < offset) skipped++;
					else rows.push(row);
				}
				pageState = result.pageState ?? undefined;
			} while (pageState && rows.length <= limit);
			return { columns, rows: rows.slice(0, limit).map(r => columns.map(c => cell(r[c]))), truncated: rows.length > limit, durationMs: Date.now() - started };
		}

		/** The edits as typed CQL statements (shared by preview and save). */
		async function statementsFor(keyspace: string, table: string, changes: TableChanges): Promise<{ cql: string; params: unknown[] }[]> {
			const { columns } = await shapeOf(keyspace, table);
			const types = new Map(columns.map(c => [c.name, c.type]));
			const key = columns.filter(c => c.kind === 'partition_key' || c.kind === 'clustering');
			const name = qualifiedName(ENGINE, keyspace, table);
			const value = (column: string, text: CellValue): unknown => {
				const type = types.get(column);
				if (!type) throw new Error(`Unknown column ${column}`);
				return typed(text, type);
			};
			const where = (k: Record<string, CellValue>, params: unknown[]): string =>
				key
					.map(c => {
						if (k?.[c.name] === undefined || k[c.name] === null) throw new Error('A row is not identified by its primary key');
						params.push(value(c.name, k[c.name]));
						return `${q(c.name)} = ?`;
					})
					.join(' and ');
			const out: { cql: string; params: unknown[] }[] = [];
			for (const d of changes.deletes ?? []) {
				const params: unknown[] = [];
				out.push({ cql: `delete from ${name} where ${where(d.key, params)}`, params });
			}
			for (const u of changes.updates ?? []) {
				const entries = Object.entries(u.values ?? {});
				if (!entries.length) continue;
				if (entries.some(([c]) => key.some(k => k.name === c))) throw new Error("Key columns can't be changed in Cassandra; add a new row instead");
				const params: unknown[] = entries.map(([c, v]) => value(c, v));
				const set = entries.map(([c]) => `${q(c)} = ?`).join(', ');
				// IF EXISTS is a lightweight transaction, not allowed in batches; an UPDATE would otherwise create the row.
				out.push({ cql: `update ${name} set ${set} where ${where(u.key, params)}`, params });
			}
			for (const i of changes.inserts ?? []) {
				const entries = Object.entries(i.values ?? {}).filter(([, v]) => v !== undefined);
				for (const k of key) if (!entries.some(([c, v]) => c === k.name && v !== null)) throw new Error(`A new row needs ${k.name} (part of the primary key)`);
				out.push({ cql: `insert into ${name} (${entries.map(([c]) => q(c)).join(', ')}) values (${entries.map(() => '?').join(', ')})`, params: entries.map(([c, v]) => value(c, v)) });
			}
			return out;
		}

		const native: NativeTables = {
			rows: (keyspace: string, table: string, filter: TableFilter, limit: number, offset: number) => page(selectFor(keyspace, table, filter), limit, offset),
			async count(keyspace: string, table: string, filter: TableFilter): Promise<number> {
				const where = filter.where?.trim();
				const rows = await run(`select count(*) as total from ${qualifiedName(ENGINE, keyspace, table)}${where ? ` where ${where}` : ''}${where && !/\ballow\s+filtering\b/i.test(where) ? ' allow filtering' : ''}`);
				return Number(String(rows[0]?.total ?? 0));
			},
			async preview(keyspace: string, table: string, _shape: TableShape, changes: TableChanges): Promise<string[]> {
				const statements = await statementsFor(keyspace, table, changes);
				const lines = statements.map(s => {
					let i = 0;
					return `  ${s.cql.replace(/\?/g, () => literal(s.params[i++]))};`;
				});
				return lines.length > 1 ? ['begin batch', ...lines, 'apply batch;'] : lines.map(l => l.trim());
			},
			...(readOnly
				? {}
				: {
						async apply(keyspace: string, table: string, _shape: TableShape, changes: TableChanges): Promise<void> {
							const statements = await statementsFor(keyspace, table, changes);
							if (statements.length === 0) return;
							// One logged batch: all of it is applied or none (Cassandra has no rollback, but batches are atomic).
							await client.batch(
								statements.map(s => ({ query: s.cql, params: s.params })),
								{ prepare: true, logged: true },
							);
						},
					}),
		};

		const session: DriverSession = {
			serverVersion: scylla ? `ScyllaDB ${scylla}` : `Apache Cassandra ${String(local?.release_version ?? '')}`,
			native,

			async ping() {
				await run('select now() from system.local');
			},

			async listSchemas(): Promise<SchemaInfo[]> {
				const spaces = await keyspaces();
				const tables = await run('select keyspace_name, table_name from system_schema.tables');
				const views = await run('select keyspace_name, view_name from system_schema.views').catch(() => []);
				// Size estimates exist since 4.0 (table_estimates), before in size_estimates; both are rough.
				const estimates = new Map<string, { rows: number; size: number }>();
				const est = await run("select keyspace_name, table_name, partitions_count, mean_partition_size from system.table_estimates where range_type = 'local' allow filtering").catch(() =>
					run('select keyspace_name, table_name, partitions_count, mean_partition_size from system.size_estimates').catch(() => []),
				);
				for (const r of est) {
					const k = `${r.keyspace_name}.${r.table_name}`;
					const e = estimates.get(k) ?? { rows: 0, size: 0 };
					const partitions = Number(String(r.partitions_count ?? 0));
					e.rows += partitions;
					e.size += partitions * Number(String(r.mean_partition_size ?? 0));
					estimates.set(k, e);
				}
				return spaces.map(name => ({
					name,
					tables: [
						...tables.filter(t => t.keyspace_name === name).map(t => ({ name: String(t.table_name), kind: 'table' as const })),
						...views.filter(v => v.keyspace_name === name).map(v => ({ name: String(v.view_name), kind: 'view' as const })),
					]
						.map(t => ({ ...t, rowEstimate: estimates.get(`${name}.${t.name}`)?.rows ?? 0, sizeBytes: estimates.get(`${name}.${t.name}`)?.size ?? 0 }))
						.sort((a, b) => a.name.localeCompare(b.name)),
				}));
			},

			async listObjects(): Promise<ObjectGroup[]> {
				const groups: ObjectGroup[] = [];
				const spaces = new Set(await keyspaces());
				const udts = (await run('select keyspace_name, type_name from system_schema.types').catch(() => [])).filter(r => spaces.has(String(r.keyspace_name)));
				if (udts.length) groups.push({ kind: 'type', items: udts.map(r => ({ name: `${r.keyspace_name}.${r.type_name}` })) });
				const functions = (await run('select keyspace_name, function_name, return_type from system_schema.functions').catch(() => [])).filter(r => spaces.has(String(r.keyspace_name)));
				if (functions.length) groups.push({ kind: 'function', items: functions.map(r => ({ name: `${r.keyspace_name}.${r.function_name}`, detail: String(r.return_type) })) });
				const roles = await run('select role, is_superuser from system_auth.roles').catch(() => []);
				if (roles.length) groups.push({ kind: 'role', items: roles.map(r => ({ name: String(r.role), detail: r.is_superuser ? 'superuser' : undefined })) });
				return groups;
			},

			bindsParams: true,
			async query(cql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement): Promise<QueryResult> {
				const started = Date.now();
				const statement = cql.trim().replace(/;\s*$/, '');
				// With values: prepared, so the driver encodes them by the columns' types (dates as Date).
				const values = bound ? bound.values.map((v, i) => (bound.types[i] === 'datetime' && typeof v === 'string' ? new Date(v.replace(' ', 'T')) : v)) : [];
				const prepare = !!bound;
				// USE changes the session's keyspace for every later statement.
				const result = await client.execute(statement, values, { prepare, fetchSize: Math.min(maxRows + 1, 5000) });
				const columns = result.columns?.map(c => c.name) ?? [];
				// Schema changes and writes come back without rows.
				const rows: types.Row[] = [...(result.rows ?? [])];
				let pageState = result.pageState;
				while (pageState && rows.length <= maxRows) {
					const next = await client.execute(statement, values, { prepare, fetchSize: Math.min(maxRows + 1 - rows.length, 5000), pageState });
					rows.push(...next.rows);
					pageState = next.pageState;
				}
				if (!columns.length) return { columns: [], rows: [], truncated: false, durationMs: Date.now() - started };
				return { columns, rows: rows.slice(0, maxRows).map(r => columns.map(c => cell(r[c]))), truncated: rows.length > maxRows, durationMs: Date.now() - started };
			},

			async tableInfo(keyspace: string, table: string) {
				return (await shapeOf(keyspace, table)).shape;
			},

			async diagram(keyspace: string) {
				const tables = (await run('select table_name from system_schema.tables where keyspace_name = ?', [keyspace])).map(r => String(r.table_name));
				const diagramTables: DiagramTable[] = await Promise.all(
					tables.map(async name => {
						const columns = await columnsOf(keyspace, name);
						return { name, kind: 'table' as const, columns: columns.map(c => ({ name: c.name, type: c.type, nullable: c.kind === 'regular', pk: c.kind !== 'regular' && c.kind !== 'static' })) };
					}),
				);
				return { tables: diagramTables, relations: [] };
			},

			async tableDetails(keyspace: string, table: string): Promise<TableDetails> {
				const columns = await columnsOf(keyspace, table);
				const partition = columns.filter(c => c.kind === 'partition_key').map(c => q(c.name));
				const clustering = columns.filter(c => c.kind === 'clustering');
				const key = `primary key (${partition.length > 1 ? `(${partition.join(', ')})` : partition[0]}${clustering.length ? `, ${clustering.map(c => q(c.name)).join(', ')}` : ''})`;
				const indexes = (await run('select index_name, options from system_schema.indexes where keyspace_name = ? and table_name = ?', [keyspace, table]).catch(() => [])).map(r => {
					const target = String((r.options as Record<string, string> | null)?.target ?? '');
					return {
						name: String(r.index_name),
						columns: [target.replace(/^(keys|values|entries|full)\((.*)\)$/, '$2').replace(/^"|"$/g, '')],
						unique: false,
						primary: false,
						definition: `create index ${q(String(r.index_name))} on ${qualifiedName(ENGINE, keyspace, table)} (${target})`,
					};
				});
				const view = await isView(keyspace, table);
				const order = clustering.filter(c => c.order !== 'none').map(c => `${q(c.name)} ${c.order}`);
				const ddl = view
					? `-- materialized view ${keyspace}.${table}\n${key};`
					: [
							`create table ${qualifiedName(ENGINE, keyspace, table)} (`,
							...columns.map(c => `  ${q(c.name)} ${c.type}${c.kind === 'static' ? ' static' : ''},`),
							`  ${key}`,
							`)${order.length ? ` with clustering order by (${order.join(', ')})` : ''};`,
							...indexes.map(i => `${i.definition};`),
						].join('\n');
				return {
					foreignKeys: [],
					referencedBy: [],
					indexes: [{ name: 'primary key', columns: [...columns.filter(c => c.kind === 'partition_key'), ...clustering].map(c => c.name), unique: true, primary: true, definition: key }, ...indexes],
					constraints: [{ name: 'primary key', type: 'primary', definition: key }],
					triggers: [],
					ddl,
				};
			},

			async columnCatalog() {
				const spaces = new Set(await keyspaces());
				const catalog: Record<string, Record<string, [string, string, 0 | 1][]>> = {};
				for (const r of await run('select keyspace_name, table_name, column_name, type, kind from system_schema.columns'))
					if (spaces.has(String(r.keyspace_name))) ((catalog[String(r.keyspace_name)] ??= {})[String(r.table_name)] ??= []).push([String(r.column_name), String(r.type), r.kind === 'regular' ? 1 : 0]);
				return catalog;
			},

			activity: {
				// Clients connected to the node tystie talks to (system_views, Cassandra 4.0+; ScyllaDB: system.clients,
				// without keyspace and request count).
				async sessions(): Promise<ActivitySession[]> {
					const rows = scylla
						? await run('select address, port, username, driver_name, connection_stage from system.clients')
						: await run('select address, port, username, keyspace_name, driver_name, request_count, connection_stage from system_views.clients').catch(() => {
								throw new Error('Needs Cassandra 4.0 or later (system_views.clients)');
							});
					return rows.map(r => ({
						id: `${String(r.address)}:${String(r.port)}`,
						user: String(r.username ?? ''),
						client: `${String(r.address)}:${String(r.port)}`,
						database: String(r.keyspace_name ?? ''),
						application: String(r.driver_name ?? ''),
						state: String(r.connection_stage ?? ''),
						wait: '',
						startedAt: null,
						durationMs: null,
						query: r.request_count === undefined ? '' : `${String(r.request_count ?? 0)} requests`,
						blockedBy: [],
					}));
				},
				async stop() {
					throw new Error("Cassandra can't end other clients' connections");
				},
			},

			async close() {
				await client.shutdown();
			},
		};
		return session;
	},
};
