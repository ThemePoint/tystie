import type { ColumnInfo, SchemaInfo, TableIndex } from '../../shared/ipc';
import { infoTable, readSection, type InfoAttention, type InfoSection, type PlatformInfo } from '../../shared/platformInfo';
import { postgresCatalog, text, toColumnNames, toDiagramTables, type Catalog, type Row, type Run } from './catalog';
import { POSTGRES, type PgVariant } from './postgres';
import { toNumber } from './types';
import { infoSchemaCatalog } from './infoSchema';
import type { Activity } from './activity';
import type { ActivitySession } from '../../shared/ipc';

/**
 * Servers that speak PostgreSQL's protocol with catalogs of their own (shared/platforms/pgCompatible):
 * per product what the explorer lists, how the version reads and what the overview adds. Every read
 * is optional where older releases lack it, so the explorer and the overview degrade instead of failing.
 */

const lit = (value: string): string => `'${value.replace(/'/g, "''")}'`;
const dq = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const optional = (work: Promise<Row[]>): Promise<Row[]> => work.catch(() => [] as Row[]);
const num = (v: unknown): number => Number(v ?? 0) || 0;

// ---------------------------------------------------------------- QuestDB

/**
 * QuestDB: one schema (public), tables from tables() (7.x calls the column `name`, 8.x `table_name`),
 * sizes from table_storage() (8.2+), columns from table_columns(). No keys, triggers or pg_index; its
 * DDL from SHOW CREATE TABLE (8.1+), else built from the columns.
 */
const qdbName = (r: Row): string => text(r.table_name ?? r.name);

async function qdbTables(run: Run): Promise<Row[]> {
	return run('select * from tables()');
}

function questdbCatalog(run: Run): Catalog {
	const columnsOf = (table: string): Promise<Row[]> => run(`select * from table_columns(${lit(table)})`);
	const toColumn = (r: Row): ColumnInfo => ({ name: text(r.column), type: text(r.type).toLowerCase(), nullable: !r.designated, hasDefault: false, generated: false });
	return {
		async schemas(): Promise<SchemaInfo[]> {
			const [tables, storage] = await Promise.all([qdbTables(run), optional(run('select * from table_storage()'))]);
			const stats = new Map(storage.map(r => [text(r.tableName), r]));
			return [
				{
					name: 'public',
					tables: tables
						.map(r => {
							const s = stats.get(qdbName(r));
							const partition = text(r.partitionBy);
							const note = [partition && partition !== 'NONE' ? partition.toLowerCase() : '', r.walEnabled ? 'WAL' : '', r.matView ? 'materialized' : ''].filter(Boolean).join(' · ');
							return { name: qdbName(r), kind: r.matView ? ('view' as const) : ('table' as const), rowEstimate: num(s?.rowCount), sizeBytes: num(s?.diskSize), ...(note ? { note } : {}) };
						})
						.sort((a, b) => a.name.localeCompare(b.name)),
				},
			];
		},
		objects: async () => [],
		async tableInfo(_schema: string, table: string) {
			const [columns, tables] = await Promise.all([columnsOf(table), qdbTables(run)]);
			const view = tables.some(r => qdbName(r) === table && r.matView);
			// No primary keys: rows are appended, the grid reads them only.
			return { kind: view ? 'view' : 'table', columns: columns.map(toColumn), primaryKey: [] };
		},
		async diagram() {
			const tables = await qdbTables(run);
			const rows = (
				await Promise.all(
					tables.map(async t =>
						(await optional(columnsOf(qdbName(t)))).map((c, i) => ({ table: qdbName(t), kind: t.matView ? 'view' : 'table', name: c.column, type: text(c.type).toLowerCase(), nullable: !c.designated, pk: false, pos: i })),
					),
				)
			).flat();
			return { tables: toDiagramTables(rows), relations: [] };
		},
		async tableDetails(_schema: string, table: string) {
			const [columns, ddl] = await Promise.all([columnsOf(table), optional(run(`show create table ${dq(table)}`))]);
			const indexes: TableIndex[] = columns
				.filter(c => c.indexed)
				.map(c => ({ name: `${text(c.column)} (symbol index)`, columns: [text(c.column)], unique: false, primary: false, definition: `ALTER TABLE ${dq(table)} ALTER COLUMN ${dq(text(c.column))} ADD INDEX` }));
			const keys = columns.filter(c => c.upsertKey).map(c => text(c.column));
			const designated = columns.find(c => c.designated);
			const built = `CREATE TABLE ${dq(table)} (\n\t${columns.map(c => `${dq(text(c.column))} ${text(c.type)}`).join(',\n\t')}\n)${designated ? ` TIMESTAMP(${dq(text(designated.column))})` : ''};`;
			return {
				foreignKeys: [],
				referencedBy: [],
				indexes,
				constraints: keys.length ? [{ name: 'dedup', type: 'unique' as const, definition: `DEDUP UPSERT KEYS(${keys.join(', ')})` }] : [],
				triggers: [],
				ddl: text(Object.values(ddl[0] ?? {})[0]) || built,
			};
		},
		async columns() {
			return toColumnNames(
				await run(`select 'public' as schema, table_name as "table", column_name as name, data_type as type, true as nullable from information_schema.columns`).catch(async () => {
					const tables = await qdbTables(run);
					return (await Promise.all(tables.map(async t => (await optional(columnsOf(qdbName(t)))).map(c => ({ schema: 'public', table: qdbName(t), name: c.column, type: text(c.type).toLowerCase(), nullable: true }))))).flat();
				}),
			);
		},
	};
}

/** The overview: time series tables (designated timestamp, partitions, WAL, dedup, TTL) and the WAL apply state. */
function questdbInfo(run: Run): () => Promise<PlatformInfo> {
	return async () => {
		const attention: InfoAttention[] = [];
		const [tables, storage, wal] = await Promise.all([qdbTables(run).catch(() => null), optional(run('select * from table_storage()')), run('select * from wal_tables()').catch(() => null)]);
		const stats = new Map(storage.map(r => [text(r.tableName), r]));
		const sections: InfoSection[] = [];
		sections.push(
			await readSection('tables', 'timeSeriesTables', async () => {
				if (!tables) throw new Error('tables() is not available');
				const rows = tables.map(r => {
					const s = stats.get(qdbName(r));
					const ttl = num(r.ttlValue) ? `${num(r.ttlValue)} ${text(r.ttlUnit).toLowerCase()}` : '';
					return {
						name: qdbName(r),
						ts: text(r.designatedTimestamp),
						partition: text(r.partitionBy),
						wal: r.walEnabled ? 'WAL' : 'no WAL',
						dedup: r.dedup ? 'dedup' : '',
						ttl,
						partitions: s ? num(s.partitionCount) : null,
						rows: s ? num(s.rowCount) : null,
						size: s ? num(s.diskSize) : null,
					};
				});
				return {
					stats: [
						{ label: 'tables', value: rows.length, format: 'count' },
						{ label: 'rows', value: rows.reduce((n, r) => n + (r.rows ?? 0), 0), format: 'count' },
						{ label: 'diskSize', value: rows.reduce((n, r) => n + (r.size ?? 0), 0), format: 'bytes' },
						{ label: 'walTables', value: rows.filter(r => r.wal === 'WAL').length, format: 'count' },
					],
					table: infoTable(
						['table', 'designatedTimestamp', 'partitionBy', 'wal', 'dedup', 'ttl', 'partitions', 'rows', 'diskSize'],
						rows,
						['name', 'ts', 'partition', 'wal', 'dedup', 'ttl', 'partitions', 'rows', 'size'],
						['mono', 'mono', 'text', 'text', 'text', 'text', 'count', 'count', 'bytes'],
					),
				};
			}),
		);
		if (wal) {
			const rows = wal.map(r => ({
				name: text(r.name),
				suspended: r.suspended === true,
				writer: num(r.writerTxn),
				sequencer: num(r.sequencerTxn),
				pending: Math.max(0, num(r.sequencerTxn) - num(r.writerTxn)),
				error: [text(r.errorTag), text(r.errorMessage)].filter(Boolean).join(': '),
			}));
			const suspended = rows.filter(r => r.suspended);
			const behind = rows.filter(r => !r.suspended && r.pending >= 10);
			if (suspended.length) attention.push({ kind: 'walSuspended', tone: 'danger', n: suspended.length, detail: suspended.map(r => r.name).join(', '), section: 'wal' });
			if (behind.length) attention.push({ kind: 'walBehind', tone: 'warn', n: behind.length, detail: behind.map(r => `${r.name} (${r.pending})`).join(', '), section: 'wal' });
			sections.push({
				id: 'wal',
				title: 'wal',
				status: suspended.length ? { tone: 'danger', text: 'walSuspended' } : behind.length ? { tone: 'warn', text: 'walBehind' } : { tone: 'quiet', text: 'walApplied' },
				table: infoTable(
					['table', 'state', 'writerTxn', 'sequencerTxn', 'pendingTxn', 'error'],
					rows.map(r => ({ ...r, state: r.suspended ? 'suspended' : 'running' })),
					['name', 'state', 'writer', 'sequencer', 'pending', 'error'],
					['mono', 'text', 'count', 'count', 'count', 'text'],
				),
			});
		}
		return { sections, attention };
	};
}

export const QUESTDB: PgVariant = {
	versionSql: 'select build as v',
	version: raw => `QuestDB ${/QuestDB ([\d.]+)/.exec(raw)?.[1] ?? ''}`.trim(),
	catalog: questdbCatalog,
	defaultDatabase: 'qdb',
	readOnlySession: false,
	noCancel: true,
	platformInfo: questdbInfo,
	// LIMIT lo, hi instead of OFFSET; the filter and order as typed (QuestDB's SQL).
	native: (_run, read) => ({
		rows: (_schema, table, filter, limit, offset) => {
			const where = filter.where?.trim() ? ` where ${filter.where.trim()}` : '';
			const order = filter.orderBy?.trim() ? ` order by ${filter.orderBy.trim()}` : '';
			const skip = Math.max(0, Math.floor(offset));
			return read(`select * from ${dq(table)}${where}${order} limit ${skip}, ${skip + limit + 1}`, limit);
		},
		count: async (_schema, table, filter) => {
			const where = filter.where?.trim() ? ` where ${filter.where.trim()}` : '';
			return toNumber((await read(`select count(*) from ${dq(table)}${where}`, 1)).rows[0]?.[0]);
		},
	}),
};

// ---------------------------------------------------------------- CrateDB

/**
 * CrateDB: information_schema for tables, columns and keys, sizes and documents from sys.shards
 * (primaries), its own SHOW CREATE TABLE. Partitions and shard counts go into the tree's note.
 */
function crateCatalog(run: Run): Catalog {
	const base = infoSchemaCatalog(run, {
		hidden: ['sys', 'information_schema', 'pg_catalog', 'blob'],
		defaultSchema: 'doc',
		tableStats: () => run(`select schema_name as "schema", table_name as name, sum(num_docs) as rows, sum(size) as size from sys.shards where primary group by 1, 2`),
		ddl: async (schema, table) => text(Object.values((await run(`show create table ${dq(schema)}.${dq(table)}`))[0] ?? {})[0]),
		objects: async () => {
			const users = await optional(run(`select name, superuser from sys.users`));
			return users.length ? [{ kind: 'user' as const, items: users.map(u => ({ name: text(u.name), ...(u.superuser ? { detail: 'superuser' } : {}) })) }] : [];
		},
	});
	return {
		...base,
		async schemas() {
			const [schemas, shape] = await Promise.all([
				base.schemas(),
				optional(run(`select table_schema as "schema", table_name as name, number_of_shards as shards, number_of_replicas as replicas, partitioned_by from information_schema.tables where table_type = 'BASE TABLE'`)),
			]);
			const byName = new Map(shape.map(r => [`${text(r.schema)}.${text(r.name)}`, r]));
			return schemas.map(s => ({
				...s,
				tables: s.tables.map(t => {
					const r = byName.get(`${s.name}.${t.name}`);
					if (!r || r.shards === null || r.shards === undefined) return t;
					const parts = Array.isArray(r.partitioned_by) && r.partitioned_by.length ? `, by ${(r.partitioned_by as unknown[]).join(', ')}` : '';
					return { ...t, note: `${num(r.shards)} shards × ${text(r.replicas)}${parts}` };
				}),
			}));
		},
	};
}

/** Running statements (sys.jobs) as sessions; KILL ends one. */
function crateActivity(run: Run): Activity {
	return {
		async sessions(): Promise<ActivitySession[]> {
			const rows = await run(`select id, username, stmt, started, node['name'] as node from sys.jobs where stmt not like '%sys.jobs%' order by started limit 500`);
			const now = Date.now();
			return rows.map(r => {
				const started = r.started ? new Date(text(r.started)) : null;
				const startedAt = started && !Number.isNaN(started.getTime()) ? started.toISOString() : null;
				return {
					id: text(r.id),
					user: text(r.username),
					client: text(r.node),
					database: '',
					application: '',
					state: 'active',
					wait: '',
					startedAt,
					durationMs: started ? Math.max(0, now - started.getTime()) : null,
					query: text(r.stmt),
					blockedBy: [],
				};
			});
		},
		async stop(id: string) {
			if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Unknown job');
			await run(`kill ${lit(id)}`);
		},
	};
}

/** The overview: cluster health and checks, nodes (heap, disk, load), shards and their allocation. */
function crateInfo(run: Run): () => Promise<PlatformInfo> {
	return async () => {
		const attention: InfoAttention[] = [];
		const cluster = await readSection('cluster', 'cluster', async () => {
			const [health, shards, info, checks] = await Promise.all([
				optional(run(`select health, count(*) as n from sys.health group by 1`)),
				run(`select state, "primary", count(*) as n from sys.shards group by 1, 2`),
				optional(run(`select name, master_node from sys.cluster`)),
				optional(run(`select description, severity from sys.checks where not passed`)),
			]);
			const count = (state: string, primary?: boolean): number => shards.filter(r => text(r.state) === state && (primary === undefined || r.primary === primary)).reduce((n, r) => n + num(r.n), 0);
			const worst = health.some(r => text(r.health) === 'RED') ? 'RED' : health.some(r => text(r.health) === 'YELLOW') ? 'YELLOW' : health.length ? 'GREEN' : '';
			const unassigned = count('UNASSIGNED');
			const moving = count('RELOCATING') + count('INITIALIZING') + count('RECOVERING');
			if (worst === 'RED') attention.push({ kind: 'clusterRed', tone: 'danger', n: 1, section: 'cluster' });
			if (unassigned) attention.push({ kind: 'unassignedShards', tone: worst === 'RED' ? 'danger' : 'warn', n: unassigned, section: 'cluster' });
			for (const c of checks) attention.push({ kind: 'failedCheck', tone: num(c.severity) >= 3 ? 'danger' : 'warn', n: 1, detail: text(c.description).slice(0, 200), section: 'cluster' });
			return {
				status: { tone: worst === 'RED' ? 'danger' : worst === 'YELLOW' ? 'warn' : 'quiet', text: `health${worst || 'Unknown'}` },
				stats: [
					{ label: 'clusterName', value: text(info[0]?.name) || null },
					{ label: 'primaryShards', value: count('STARTED', true), format: 'count' },
					{ label: 'replicaShards', value: count('STARTED', false), format: 'count' },
					{ label: 'unassignedShards', value: unassigned, format: 'count', ...(unassigned ? { tone: 'warn' as const } : {}) },
					{ label: 'movingShards', value: moving, format: 'count' },
					{ label: 'failedChecks', value: checks.length, format: 'count', ...(checks.length ? { tone: 'warn' as const } : {}) },
				],
			};
		});
		const nodes = await readSection('nodes', 'nodes', async () => {
			const rows = await run(
				`select name, hostname, version['number'] as version, heap['used'] as heap_used, heap['max'] as heap_max, fs['total']['used'] as disk_used, fs['total']['size'] as disk_size, load['1'] as load1 from sys.nodes order by name`,
			);
			const full = rows.filter(r => num(r.disk_size) && num(r.disk_used) / num(r.disk_size) > 0.85);
			if (full.length) attention.push({ kind: 'diskWatermark', tone: 'warn', n: full.length, detail: full.map(r => text(r.name)).join(', '), section: 'nodes' });
			const pct = (a: unknown, b: unknown): string => (num(b) ? `${Math.round((num(a) / num(b)) * 100)} %` : '');
			return {
				table: infoTable(
					['node', 'host', 'version', 'heap', 'disk', 'load'],
					rows.map(r => ({ ...r, heap: pct(r.heap_used, r.heap_max), disk: pct(r.disk_used, r.disk_size), load: r.load1 === null || r.load1 === undefined ? '' : Number(r.load1).toFixed(2) })),
					['name', 'hostname', 'version', 'heap', 'disk', 'load'],
					['mono', 'mono', 'text', 'text', 'text', 'text'],
				),
			};
		});
		const tables = await readSection('tables', 'shardedTables', async () => {
			const [shape, stats, partitions] = await Promise.all([
				run(
					`select table_schema as "schema", table_name as name, number_of_shards as shards, number_of_replicas as replicas, partitioned_by, clustered_by from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('sys', 'information_schema', 'pg_catalog', 'blob') order by 1, 2`,
				),
				optional(run(`select schema_name as "schema", table_name as name, sum(num_docs) as docs, sum(size) as size from sys.shards where primary group by 1, 2`)),
				optional(run(`select table_schema as "schema", table_name as name, count(*) as n from information_schema.table_partitions group by 1, 2`)),
			]);
			const key = (r: Row): string => `${text(r.schema)}.${text(r.name)}`;
			const statsOf = new Map(stats.map(r => [key(r), r]));
			const partsOf = new Map(partitions.map(r => [key(r), num(r.n)]));
			const rows = shape.map(r => ({
				table: key(r),
				shards: num(r.shards),
				replicas: text(r.replicas),
				clustered: text(r.clustered_by),
				partitions: partsOf.get(key(r)) ?? null,
				docs: num(statsOf.get(key(r))?.docs),
				size: num(statsOf.get(key(r))?.size),
			}));
			return {
				table: infoTable(
					['table', 'shards', 'replicas', 'clusteredBy', 'partitions', 'documents', 'size'],
					rows,
					['table', 'shards', 'replicas', 'clustered', 'partitions', 'docs', 'size'],
					['mono', 'count', 'text', 'mono', 'count', 'count', 'bytes'],
				),
			};
		});
		return { sections: [cluster, nodes, tables], attention };
	};
}

export const CRATEDB: PgVariant = {
	version: raw => `CrateDB ${/CrateDB ([\d.]+)/.exec(raw)?.[1] ?? ''}`.trim(),
	catalog: crateCatalog,
	activity: crateActivity,
	defaultDatabase: 'doc',
	readOnlySession: false,
	noCancel: true,
	platformInfo: crateInfo,
};

// ---------------------------------------------------------------- Materialize

/** Readable relations of mz_objects and what the explorer calls them. */
const MZ_RELATIONS = `('table', 'source', 'view', 'materialized-view')`;
const mzInDatabase = `join mz_schemas s on s.id = o.schema_id join mz_databases d on d.id = s.database_id where d.name = current_database()`;
/** SHOW CREATE's word per mz_objects type. */
const MZ_SHOW: Record<string, string> = { table: 'table', source: 'source', view: 'view', 'materialized-view': 'materialized view', sink: 'sink', index: 'index', connection: 'connection' };

/**
 * Materialize: mz_catalog instead of pg_catalog. Tables, sources (readable like tables) and views,
 * materialized views marked; sinks, indexes, secrets and connections in each schema's folders;
 * clusters with their replicas under the database objects. Sizes from mz_recent_storage_usage.
 */
function materializeCatalog(run: Run): Catalog {
	const objectOf = async (schema: string, name: string): Promise<Row | undefined> => (await run(`select o.id, o.type from mz_objects o ${mzInDatabase} and s.name = ${lit(schema)} and o.name = ${lit(name)}`))[0];
	const columnsOf = (where: string): Promise<Row[]> =>
		run(`select s.name as "schema", o.name as "table", o.type as kind, c.name, c.type, c.nullable, c.position as pos, c.default is not null as has_default
			from mz_columns c join mz_objects o on o.id = c.id ${mzInDatabase} and o.type in ${MZ_RELATIONS} ${where} order by 1, 2, c.position`);
	return {
		async schemas() {
			const [schemas, objects, sizes, sources] = await Promise.all([
				run(`select s.name from mz_schemas s join mz_databases d on d.id = s.database_id where d.name = current_database()`),
				run(`select s.name as "schema", o.id, o.name, o.type from mz_objects o ${mzInDatabase} and o.type in ('table', 'source', 'view', 'materialized-view', 'sink', 'index', 'secret', 'connection')`),
				optional(run(`select object_id as id, size_bytes as size from mz_recent_storage_usage`)),
				optional(run(`select id, type from mz_sources`)),
			]);
			const sizeOf = new Map(sizes.map(r => [text(r.id), num(r.size)]));
			const sourceType = new Map(sources.map(r => [text(r.id), text(r.type)]));
			const list: SchemaInfo[] = schemas.map(r => ({ name: text(r.name), tables: [] }));
			const byName = new Map(list.map(s => [s.name, s]));
			for (const o of objects) {
				const schema = byName.get(text(o.schema));
				if (!schema) continue;
				const type = text(o.type);
				if (type === 'table' || type === 'source' || type === 'view' || type === 'materialized-view') {
					const note = type === 'materialized-view' ? 'materialized' : type === 'source' ? ['source', sourceType.get(text(o.id))].filter(Boolean).join(' · ') : '';
					schema.tables.push({ name: text(o.name), kind: type === 'view' || type === 'materialized-view' ? 'view' : 'table', rowEstimate: 0, sizeBytes: sizeOf.get(text(o.id)) ?? 0, ...(note ? { note } : {}) });
				} else {
					const kind = type as 'sink' | 'index' | 'secret' | 'connection';
					const groups = (schema.groups ??= []);
					let group = groups.find(g => g.kind === kind);
					if (!group) groups.push((group = { kind, items: [] }));
					group.items.push({ name: text(o.name) });
				}
			}
			for (const s of list) s.tables.sort((a, b) => a.name.localeCompare(b.name));
			return list.sort((a, b) => (a.name === 'public' ? -1 : b.name === 'public' ? 1 : a.name.localeCompare(b.name)));
		},
		async objects() {
			const [clusters, roles] = await Promise.all([
				optional(
					run(`select c.name, string_agg(r.name || ' ' || coalesce(r.size, ''), ', ' order by r.name) as replicas from mz_clusters c left join mz_cluster_replicas r on r.cluster_id = c.id where c.name not like 'mz\\_%' group by c.name`),
				),
				optional(run(`select name from mz_roles where name not like 'mz_%'`)),
			]);
			return [
				...(clusters.length ? [{ kind: 'cluster' as const, items: clusters.map(c => ({ name: text(c.name), ...(c.replicas ? { detail: text(c.replicas) } : {}) })) }] : []),
				...(roles.length ? [{ kind: 'role' as const, items: roles.map(r => ({ name: text(r.name) })) }] : []),
			];
		},
		async tableInfo(schema: string, table: string) {
			const rows = await columnsOf(`and s.name = ${lit(schema)} and o.name = ${lit(table)}`);
			const kind = text(rows[0]?.kind);
			return {
				kind: kind === 'view' || kind === 'materialized-view' ? 'view' : 'table',
				columns: rows.map(r => ({ name: text(r.name), type: text(r.type), nullable: r.nullable !== false, hasDefault: r.has_default === true, generated: false })),
				// No primary keys in Materialize: tables can be written with INSERT, UPDATE and DELETE by value only.
				primaryKey: [],
			};
		},
		async diagram(schema: string) {
			const rows = await columnsOf(`and s.name = ${lit(schema)}`);
			return { tables: toDiagramTables(rows.map(r => ({ ...r, kind: text(r.kind) === 'table' || text(r.kind) === 'source' ? 'table' : 'view', pk: false }))), relations: [] };
		},
		async tableDetails(schema: string, table: string) {
			const object = await objectOf(schema, table);
			const [ddl, indexes] = await Promise.all([
				object ? optional(run(`show create ${MZ_SHOW[text(object.type)] ?? 'table'} ${dq(schema)}.${dq(table)}`)) : Promise.resolve([] as Row[]),
				object
					? optional(
							run(`select i.name, c.name as cluster, string_agg(coalesce(oc.name, ic.on_expression), ', ' order by ic.index_position) as columns
						from mz_indexes i left join mz_clusters c on c.id = i.cluster_id left join mz_index_columns ic on ic.index_id = i.id
						left join mz_columns oc on oc.id = i.on_id and oc.position = ic.on_position where i.on_id = ${lit(text(object.id))} group by i.name, c.name`),
						)
					: Promise.resolve([] as Row[]),
			]);
			return {
				foreignKeys: [],
				referencedBy: [],
				indexes: indexes.map(i => ({ name: text(i.name), columns: text(i.columns).split(', ').filter(Boolean), unique: false, primary: false, definition: `in cluster ${text(i.cluster)}` })),
				constraints: [],
				triggers: [],
				// SHOW CREATE answers with name and create_sql.
				ddl: text(ddl[0]?.create_sql ?? Object.values(ddl[0] ?? {})[1]),
			};
		},
		async columns() {
			return toColumnNames(await columnsOf(''));
		},
	};
}

/** The overview: clusters and replica health, sources and sinks with their status, materialized views with their lag. */
function materializeInfo(run: Run): () => Promise<PlatformInfo> {
	return async () => {
		const attention: InfoAttention[] = [];
		const clusters = await readSection('clusters', 'clusters', async () => {
			const rows = await run(`select c.name as cluster, r.name as replica, r.size, coalesce(st.status, '') as status, coalesce(st.reason, '') as reason
				from mz_clusters c left join mz_cluster_replicas r on r.cluster_id = c.id
				left join (select replica_id, min(status) as status, min(reason) as reason from mz_internal.mz_cluster_replica_statuses group by replica_id) st on st.replica_id = r.id
				where c.name not like 'mz_%' order by 1, 2`).catch(() => run(`select c.name as cluster, r.name as replica, r.size, '' as status, '' as reason from mz_clusters c left join mz_cluster_replicas r on r.cluster_id = c.id order by 1, 2`));
			const offline = rows.filter(r => text(r.status) === 'offline');
			const empty = rows.filter(r => r.replica === null || r.replica === undefined);
			if (offline.length)
				attention.push({ kind: 'replicasOffline', tone: 'danger', n: offline.length, detail: offline.map(r => `${text(r.cluster)}.${text(r.replica)}${r.reason ? ` (${text(r.reason)})` : ''}`).join(', '), section: 'clusters' });
			if (empty.length) attention.push({ kind: 'clustersWithoutReplicas', tone: 'quiet', n: empty.length, detail: empty.map(r => text(r.cluster)).join(', '), section: 'clusters' });
			return { table: infoTable(['cluster', 'replica', 'size', 'status', 'reason'], rows, ['cluster', 'replica', 'size', 'status', 'reason'], ['mono', 'mono', 'text', 'text', 'text']) };
		});
		const statusSection = async (id: 'sources' | 'sinks'): Promise<InfoSection> =>
			readSection(id, id, async () => {
				const table = id === 'sources' ? 'mz_sources' : 'mz_sinks';
				const rows = await run(`select s.name as schema, x.name, x.type, c.name as cluster, coalesce(st.status, '') as status, coalesce(st.error, '') as error
					from ${table} x join mz_schemas s on s.id = x.schema_id join mz_databases d on d.id = s.database_id
					left join mz_clusters c on c.id = x.cluster_id left join mz_internal.mz_${id === 'sources' ? 'source' : 'sink'}_statuses st on st.id = x.id
					where d.name = current_database()${id === 'sources' ? ` and x.type not in ('progress', 'subsource', 'table')` : ''} order by 1, 2`);
				const failing = rows.filter(r => /stalled|failed/i.test(text(r.status)));
				if (failing.length)
					attention.push({
						kind: id === 'sources' ? 'sourcesFailing' : 'sinksFailing',
						tone: 'danger',
						n: failing.length,
						detail: failing
							.map(r => `${text(r.name)}: ${text(r.error) || text(r.status)}`)
							.join(', ')
							.slice(0, 300),
						section: id,
					});
				return {
					table: infoTable(
						['name', 'type', 'cluster', 'status', 'error'],
						rows.map(r => ({ ...r, full: `${text(r.schema)}.${text(r.name)}` })),
						['full', 'type', 'cluster', 'status', 'error'],
						['mono', 'text', 'mono', 'text', 'text'],
					),
				};
			});
		const views = await readSection('materializedViews', 'materializedViews', async () => {
			const rows = await run(`select s.name as schema, v.name, c.name as cluster, l.global_lag::text as lag
				from mz_materialized_views v join mz_schemas s on s.id = v.schema_id join mz_databases d on d.id = s.database_id
				left join mz_clusters c on c.id = v.cluster_id left join mz_internal.mz_materialization_lag l on l.object_id = v.id
				where d.name = current_database() order by 1, 2`).catch(() =>
				run(`select s.name as schema, v.name, c.name as cluster, null as lag from mz_materialized_views v join mz_schemas s on s.id = v.schema_id left join mz_clusters c on c.id = v.cluster_id order by 1, 2`),
			);
			return {
				table: infoTable(
					['name', 'cluster', 'lag'],
					rows.map(r => ({ ...r, full: `${text(r.schema)}.${text(r.name)}` })),
					['full', 'cluster', 'lag'],
					['mono', 'mono', 'text'],
				),
			};
		});
		const indexes = await readSection('indexes', 'indexes', async () => {
			const rows = await run(`select i.name, o.name as on_name, c.name as cluster from mz_indexes i join mz_objects o on o.id = i.on_id left join mz_clusters c on c.id = i.cluster_id where i.id like 'u%' order by 1`);
			return { table: infoTable(['name', 'on', 'cluster'], rows, ['name', 'on_name', 'cluster'], ['mono', 'mono', 'mono']) };
		});
		return { sections: [clusters, await statusSection('sources'), await statusSection('sinks'), views, indexes], attention };
	};
}

export const MATERIALIZE: PgVariant = {
	versionSql: 'select mz_version() as v',
	version: raw => `Materialize ${/v?([\d.]+)/.exec(raw)?.[1] ?? raw}`.trim(),
	catalog: materializeCatalog,
	defaultDatabase: 'materialize',
	readOnlySession: false,
	platformInfo: materializeInfo,
	subscribeSeconds: 3,
};

// ---------------------------------------------------------------- RisingWave

/**
 * RisingWave: tables, sources, views and materialized views from rw_catalog.rw_relations (sources are
 * readable once they have a table or MV on top, so they go into the schema's folder), sinks and indexes
 * in the folders too. Columns from rw_columns (hidden ones left out), DDL from the stored definition.
 */
function risingwaveCatalog(run: Run): Catalog {
	const relations = (where: string): Promise<Row[]> =>
		run(`select s.name as "schema", r.id, r.name, r.relation_type as type, r.definition from rw_catalog.rw_relations r join rw_catalog.rw_schemas s on s.id = r.schema_id
			where s.name not in ('pg_catalog', 'information_schema', 'rw_catalog') ${where}`);
	const columnsOf = (where: string): Promise<Row[]> =>
		run(`select s.name as "schema", r.name as "table", r.relation_type as kind, c.name, c.data_type as type, c.is_primary_key as pk, c.position as pos, true as nullable
			from rw_catalog.rw_columns c join rw_catalog.rw_relations r on r.id = c.relation_id join rw_catalog.rw_schemas s on s.id = r.schema_id
			where not c.is_hidden and r.relation_type in ('table', 'view', 'materialized view', 'source') and s.name not in ('pg_catalog', 'information_schema', 'rw_catalog') ${where} order by 1, 2, c.position`);
	const isView = (type: unknown): boolean => /view/i.test(text(type));
	return {
		async schemas() {
			const [schemas, rels, stats] = await Promise.all([
				run(`select name from rw_catalog.rw_schemas where name not in ('pg_catalog', 'information_schema', 'rw_catalog')`),
				relations(''),
				optional(run(`select id, total_key_count as rows, total_key_size + total_value_size as size from rw_catalog.rw_table_stats`)),
			]);
			const statsOf = new Map(stats.map(r => [text(r.id), r]));
			const list: SchemaInfo[] = schemas.map(r => ({ name: text(r.name), tables: [] }));
			const byName = new Map(list.map(s => [s.name, s]));
			for (const r of rels) {
				const schema = byName.get(text(r.schema));
				if (!schema) continue;
				const type = text(r.type);
				if (type === 'table' || type === 'view' || type === 'materialized view') {
					const st = statsOf.get(text(r.id));
					schema.tables.push({ name: text(r.name), kind: isView(type) ? 'view' : 'table', rowEstimate: num(st?.rows), sizeBytes: num(st?.size), ...(type === 'materialized view' ? { note: 'materialized' } : {}) });
				} else if (type === 'source' || type === 'sink' || type === 'index') {
					const groups = (schema.groups ??= []);
					let group = groups.find(g => g.kind === type);
					if (!group) groups.push((group = { kind: type, items: [] }));
					group.items.push({ name: text(r.name) });
				}
			}
			for (const s of list) s.tables.sort((a, b) => a.name.localeCompare(b.name));
			return list.sort((a, b) => (a.name === 'public' ? -1 : b.name === 'public' ? 1 : a.name.localeCompare(b.name)));
		},
		async objects() {
			const users = await optional(run(`select name, is_super from rw_catalog.rw_users`));
			return users.length ? [{ kind: 'user' as const, items: users.map(u => ({ name: text(u.name), ...(u.is_super ? { detail: 'superuser' } : {}) })) }] : [];
		},
		async tableInfo(schema: string, table: string) {
			const rows = await columnsOf(`and s.name = ${lit(schema)} and r.name = ${lit(table)}`);
			const kind = text(rows[0]?.kind);
			return {
				kind: isView(kind) ? 'view' : 'table',
				columns: rows.map(r => ({ name: text(r.name), type: text(r.type), nullable: true, hasDefault: false, generated: false })),
				// Only tables with a primary key take UPDATE and DELETE by key.
				primaryKey: kind === 'table' ? rows.filter(r => r.pk === true).map(r => text(r.name)) : [],
			};
		},
		async diagram(schema: string) {
			const rows = await columnsOf(`and s.name = ${lit(schema)}`);
			return { tables: toDiagramTables(rows.map(r => ({ ...r, kind: isView(r.kind) ? 'view' : 'table' }))), relations: [] };
		},
		async tableDetails(schema: string, table: string) {
			const [rel] = await relations(`and s.name = ${lit(schema)} and r.name = ${lit(table)}`);
			const indexes = rel ? await optional(run(`select i.name, i.definition from rw_catalog.rw_indexes i where i.primary_table_id = ${num(rel.id)}`)) : [];
			return {
				foreignKeys: [],
				referencedBy: [],
				indexes: indexes.map(i => ({ name: text(i.name), columns: [], unique: false, primary: false, definition: text(i.definition) })),
				constraints: [],
				triggers: [],
				ddl: rel ? `${text(rel.definition).replace(/;?\s*$/, ';')}` : '',
			};
		},
		columns: async () => toColumnNames(await columnsOf('')),
	};
}

/** The overview: sources and sinks (connector, format), materialized views, streaming jobs (parallelism, DDL progress) and the cluster's nodes. */
function risingwaveInfo(run: Run): () => Promise<PlatformInfo> {
	return async () => {
		const attention: InfoAttention[] = [];
		const nodes = await readSection('nodes', 'nodes', async () => {
			const rows = await run(`select id, host, port, type, state, parallelism from rw_catalog.rw_worker_nodes order by id`);
			const down = rows.filter(r => text(r.state) && !/running/i.test(text(r.state)));
			if (down.length) attention.push({ kind: 'nodesDown', tone: 'danger', n: down.length, detail: down.map(r => `${text(r.host)}:${text(r.port)}`).join(', '), section: 'nodes' });
			return {
				table: infoTable(
					['id', 'host', 'type', 'state', 'parallelism'],
					rows.map(r => ({
						...r,
						addr: `${text(r.host)}:${text(r.port)}`,
						type: text(r.type)
							.replace(/^WORKER_TYPE_/, '')
							.toLowerCase(),
					})),
					['id', 'addr', 'type', 'state', 'parallelism'],
					['mono', 'mono', 'text', 'text', 'count'],
				),
			};
		});
		const sources = await readSection('sources', 'sources', async () => {
			const rows = await run(
				`select s.name as schema, x.name, x.connector, x.format, x.row_encode from rw_catalog.rw_sources x join rw_catalog.rw_schemas s on s.id = x.schema_id where s.name not in ('pg_catalog', 'information_schema', 'rw_catalog') order by 1, 2`,
			);
			return {
				table: infoTable(
					['name', 'connector', 'format', 'encode'],
					rows.map(r => ({ ...r, full: `${text(r.schema)}.${text(r.name)}` })),
					['full', 'connector', 'format', 'row_encode'],
					['mono', 'text', 'text', 'text'],
				),
			};
		});
		const sinks = await readSection('sinks', 'sinks', async () => {
			const rows = await run(
				`select s.name as schema, x.name, x.connector, x.sink_type from rw_catalog.rw_sinks x join rw_catalog.rw_schemas s on s.id = x.schema_id where s.name not in ('pg_catalog', 'information_schema', 'rw_catalog') order by 1, 2`,
			);
			return {
				table: infoTable(
					['name', 'connector', 'type'],
					rows.map(r => ({ ...r, full: `${text(r.schema)}.${text(r.name)}` })),
					['full', 'connector', 'sink_type'],
					['mono', 'text', 'text'],
				),
			};
		});
		const jobs = await readSection(
			'streamingJobs',
			'streamingJobs',
			async () => {
				const [rows, progress] = await Promise.all([
					run(`select id, name, relation_type as type, parallelism from rw_catalog.rw_streaming_parallelism order by name`).catch(() =>
						run(`select id, name, relation_type as type, null as parallelism from rw_catalog.rw_relations where relation_type in ('table', 'materialized view', 'sink', 'index', 'source') order by name`),
					),
					optional(run(`select ddl_id, ddl_statement, progress from rw_catalog.rw_ddl_progress`)),
				]);
				const running = new Map(progress.map(p => [text(p.ddl_id), text(p.progress)]));
				if (progress.length) attention.push({ kind: 'jobsBackfilling', tone: 'quiet', n: progress.length, detail: progress.map(p => `${text(p.ddl_statement).slice(0, 60)} ${text(p.progress)}`).join(', '), section: 'streamingJobs' });
				return {
					table: infoTable(
						['name', 'type', 'parallelism', 'progress'],
						rows.map(r => ({ ...r, progress: running.get(text(r.id)) ?? 'running' })),
						['name', 'type', 'parallelism', 'progress'],
						['mono', 'text', 'text', 'text'],
					),
				};
			},
			'activity',
		);
		return { sections: [nodes, sources, sinks, jobs], attention };
	};
}

export const RISINGWAVE: PgVariant = {
	version: raw => `RisingWave ${/RisingWave-([\w.-]+)/.exec(raw)?.[1]?.replace(/-.*$/, '') ?? ''}`.trim(),
	catalog: risingwaveCatalog,
	defaultDatabase: 'dev',
	readOnlySession: false,
	platformInfo: risingwaveInfo,
};

// ---------------------------------------------------------------- ParadeDB

/** ParadeDB is PostgreSQL: its catalog, sessions and statistics, plus the pg_search (BM25) indexes on the overview. */
function paradeInfo(run: Run): () => Promise<PlatformInfo> {
	return async () => {
		const attention: InfoAttention[] = [];
		const ext = await optional(run(`select extname, extversion from pg_extension where extname in ('pg_search', 'vector', 'pg_analytics', 'pg_lakehouse')`));
		const search = await readSection('bm25', 'bm25Indexes', async () => {
			const rows = await run(`select i.schemaname as schema, i.tablename as "table", i.indexname as name, i.indexdef, pg_relation_size(format('%I.%I', i.schemaname, i.indexname)::regclass) as size
				from pg_indexes i where i.indexdef ilike '% using bm25 %' order by 1, 2, 3`);
			if (!ext.some(e => e.extname === 'pg_search')) attention.push({ kind: 'noPgSearch', tone: 'quiet', n: 1 });
			const out = rows.map(r => {
				const key = /key_field\s*=\s*'?"?(\w+)/i.exec(text(r.indexdef))?.[1] ?? 'id';
				const columns =
					/using bm25\s*\(([^)]*)\)/i
						.exec(text(r.indexdef))?.[1]
						?.split(',')
						.map(c => c.trim().replace(/^"|"$/g, '')) ?? [];
				const field = columns.find(c => c !== key) ?? columns[0] ?? 'description';
				const example = `SELECT ${key}, ${field}, paradedb.score(${key}) AS score\nFROM ${dq(text(r.schema))}.${dq(text(r.table))}\nWHERE ${field} @@@ 'search term'\nORDER BY score DESC\nLIMIT 10;`;
				return { name: text(r.name), table: `${text(r.schema)}.${text(r.table)}`, columns: columns.join(', '), key, size: num(r.size), example };
			});
			return {
				stats: [
					{ label: 'pgSearch', value: text(ext.find(e => e.extname === 'pg_search')?.extversion) || null },
					{ label: 'pgvector', value: text(ext.find(e => e.extname === 'vector')?.extversion) || null },
					{ label: 'bm25Indexes', value: out.length, format: 'count' },
				],
				table: infoTable(['index', 'table', 'columns', 'keyField', 'size', 'example'], out, ['name', 'table', 'columns', 'key', 'size', 'example'], ['mono', 'mono', 'mono', 'mono', 'bytes', 'sql']),
			};
		});
		return { sections: [search], attention };
	};
}

/** pg_search's own schemas: only its functions and types, which the tree leaves out anyway. */
const PARADE_INTERNAL = ['paradedb', 'pdb'];

export const PARADEDB: PgVariant = {
	...POSTGRES,
	version: raw => `${POSTGRES.version(raw)} (ParadeDB)`,
	catalog: run => {
		const base = postgresCatalog(run);
		// Hidden only while empty: a table someone puts there still shows.
		return { ...base, schemas: async () => (await base.schemas()).filter(s => !(PARADE_INTERNAL.includes(s.name) && !s.tables.length)) };
	},
	platformInfo: paradeInfo,
};
