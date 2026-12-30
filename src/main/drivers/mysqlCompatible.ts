import type { Connection, SchemaInfo } from '../../shared/ipc';
import { infoTable, readSection, type InfoAttention, type InfoSection, type PlatformInfo } from '../../shared/platformInfo';
import { mysqlLiteral, text, toColumnNames, toDiagramTables, toGroups, type Catalog, type Row, type Run } from './catalog';
import type { MysqlVariant } from './mysql';
import { CONNECT_TIMEOUT_MS, groupSchemas, param, toNumber, type Endpoint } from './types';

/**
 * Servers that speak MySQL's protocol with catalogs of their own (shared/platforms/mysqlCompatible):
 * StarRocks and Apache Doris (FE query port, internal catalog in information_schema, external catalogs
 * by SHOW CATALOGS) and Vitess (vtgate: keyspaces as databases, shards, tablets and VSchema by SHOW
 * VITESS_*). Every read is optional where releases differ, so the explorer and the overview degrade.
 */

const bq = (name: string): string => `\`${name.replace(/`/g, '``')}\``;
const optional = (work: Promise<Row[]>): Promise<Row[]> => work.catch(() => [] as Row[]);
const num = (v: unknown): number => Number(v ?? 0) || 0;
/** SHOW output comes with the server's column names: read them without caring for case or spaces. */
const field = (r: Row, ...names: string[]): unknown => {
	for (const n of names) {
		const key = Object.keys(r).find(k => k.toLowerCase().replace(/[\s_]/g, '') === n.toLowerCase().replace(/[\s_]/g, ''));
		if (key !== undefined) return r[key];
	}
	return undefined;
};
const yes = (v: unknown): boolean => v === true || v === 1 || /^(true|1|yes)$/i.test(text(v));

// ---------------------------------------------------------------- StarRocks and Doris

/** System databases of the internal catalog. */
const OLAP_SYSTEM = ['information_schema', '_statistics_', 'sys', '__internal_schema', 'mysql', 'starrocks_monitor'];

/**
 * StarRocks and Doris: the internal catalog's databases and tables from information_schema; partition
 * and bucket keys (StarRocks: tables_config) in the tree's note; external catalogs (Hive, Iceberg, JDBC,
 * …) with their type under the database objects. DDL from SHOW CREATE TABLE (partitions, buckets and
 * properties included).
 */
export function olapCatalog(run: Run, database: string | undefined): Catalog {
	const filter = database ? `= ${mysqlLiteral(database)}` : `not in (${OLAP_SYSTEM.map(mysqlLiteral).join(', ')})`;
	const columnRows = (where: string): Promise<Row[]> =>
		run(`select table_schema as \`schema\`, table_name as \`table\`, column_name as name, column_type as type, is_nullable = 'YES' as nullable, column_key as column_key, column_default as column_default, ordinal_position as pos
			from information_schema.columns where ${where} order by table_schema, table_name, ordinal_position`);
	return {
		async schemas(): Promise<SchemaInfo[]> {
			const [schemas, tables, config, views] = await Promise.all([
				run(`select schema_name as name from information_schema.schemata where schema_name ${filter}`),
				run(`select table_schema as \`schema\`, table_name as name, table_type as type, table_rows as \`rows\`, coalesce(data_length, 0) as size from information_schema.tables where table_schema ${filter}`),
				optional(run(`select table_schema as \`schema\`, table_name as name, table_model, partition_key, distribute_key, distribute_bucket from information_schema.tables_config where table_schema ${filter}`)),
				optional(run(`select table_schema as \`schema\`, table_name as name, refresh_type from information_schema.materialized_views where table_schema ${filter}`)),
			]);
			const configOf = new Map(config.map(r => [`${text(r.schema)}.${text(r.name)}`, r]));
			const mvOf = new Map(views.map(r => [`${text(r.schema)}.${text(r.name)}`, r]));
			return groupSchemas(
				tables.map(r => ({ schema: text(r.schema), name: text(r.name), kind: /view/i.test(text(r.type)) ? ('view' as const) : ('table' as const), rows: toNumber(r.rows), size: toNumber(r.size) })),
				schemas.map(r => text(r.name)),
				database,
			).map(s => ({
				...s,
				tables: s.tables.map(t => {
					const c = configOf.get(`${s.name}.${t.name}`);
					// information_schema.materialized_views fails on some StarRocks builds: a "view" with a storage
					// model in tables_config is materialized (plain views have an empty table_model there).
					const mv = mvOf.get(`${s.name}.${t.name}`) ?? (t.kind === 'view' && text(c?.table_model) ? ({} as Row) : undefined);
					const model = text(c?.table_model)
						.replace(/_KEYS$/, '')
						.toLowerCase();
					const note = mv
						? `materialized${mv.refresh_type ? ` · ${text(mv.refresh_type).toLowerCase()}` : ''}`
						: [model, c?.partition_key ? `by ${text(c.partition_key)}` : '', num(c?.distribute_bucket) ? `${num(c?.distribute_bucket)} buckets` : ''].filter(Boolean).join(' · ');
					return note ? { ...t, kind: mv ? 'view' : t.kind, note } : t;
				}),
			}));
		},
		async objects() {
			const catalogs = await optional(run('show catalogs'));
			const external = catalogs.filter(r => !/internal/i.test(text(field(r, 'type'))) && !/^(default_catalog|internal)$/i.test(text(field(r, 'catalog', 'catalogname'))));
			return toGroups(external.map(r => ({ kind: 'catalog', name: text(field(r, 'catalog', 'catalogname')), detail: text(field(r, 'type')) })));
		},
		async tableInfo(schema: string, table: string) {
			const [kind, columns] = await Promise.all([
				run(`select table_type as kind from information_schema.tables where table_schema = ${mysqlLiteral(schema)} and table_name = ${mysqlLiteral(table)}`),
				columnRows(`table_schema = ${mysqlLiteral(schema)} and table_name = ${mysqlLiteral(table)}`),
			]);
			return {
				kind: /view/i.test(text(kind[0]?.kind)) ? 'view' : 'table',
				columns: columns.map(r => ({ name: text(r.name), type: text(r.type), nullable: !!r.nullable && r.nullable !== '0', hasDefault: r.column_default !== null && r.column_default !== undefined, generated: false })),
				// Primary key and unique key tables (StarRocks, Doris) can be updated and deleted from by their key.
				primaryKey: columns.filter(r => /^(PRI|UNI)$/i.test(text(r.column_key))).map(r => text(r.name)),
			};
		},
		async diagram(schema: string) {
			const rows = await columnRows(`table_schema = ${mysqlLiteral(schema)}`);
			return { tables: toDiagramTables(rows.map(r => ({ ...r, kind: 'table', pk: /^(PRI|UNI)$/i.test(text(r.column_key)) }))), relations: [] };
		},
		async tableDetails(schema: string, table: string) {
			const ddl = await optional(run(`show create table ${bq(schema)}.${bq(table)}`));
			const create = ddl[0] ? text(field(ddl[0], 'create table', 'create view', 'create materialized view') ?? Object.values(ddl[0])[1]) : '';
			return { foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: create };
		},
		columns: async () => toColumnNames(await columnRows(`table_schema ${filter}`)),
	};
}

/** FE and BE (or CN) nodes: alive, role, version, disk, tablets. */
async function olapNodes(run: Run, attention: InfoAttention[]): Promise<InfoSection[]> {
	const frontends = await readSection('frontends', 'frontends', async () => {
		const rows = await run('show frontends');
		const dead = rows.filter(r => !yes(field(r, 'alive')));
		if (dead.length) attention.push({ kind: 'nodesDown', tone: 'danger', n: dead.length, detail: dead.map(r => text(field(r, 'name', 'host'))).join(', '), section: 'frontends' });
		const out = rows.map(r => ({
			name: text(field(r, 'name')),
			host: `${text(field(r, 'ip', 'host'))}:${text(field(r, 'queryport', 'query_port'))}`,
			role: `${text(field(r, 'role'))}${yes(field(r, 'ismaster', 'is_master')) ? ' (leader)' : ''}`,
			alive: yes(field(r, 'alive')) ? 'alive' : 'down',
			version: text(field(r, 'version')),
			heartbeat: text(field(r, 'lastheartbeat', 'last_heartbeat')),
		}));
		return { table: infoTable(['node', 'host', 'role', 'state', 'version', 'lastHeartbeat'], out, ['name', 'host', 'role', 'alive', 'version', 'heartbeat'], ['mono', 'mono', 'text', 'text', 'text', 'text']) };
	});
	const backends = await readSection('backends', 'backends', async () => {
		const [be, cn] = await Promise.all([run('show backends'), optional(run('show compute nodes'))]);
		const rows = [...be.map(r => ({ r, kind: 'BE' })), ...cn.map(r => ({ r, kind: 'CN' }))];
		const dead = rows.filter(x => !yes(field(x.r, 'alive')));
		if (dead.length) attention.push({ kind: 'nodesDown', tone: 'danger', n: dead.length, detail: dead.map(x => text(field(x.r, 'ip', 'host'))).join(', '), section: 'backends' });
		const full = rows.filter(x => parseFloat(text(field(x.r, 'maxdiskusedpct', 'usedpct'))) > 85);
		if (full.length) attention.push({ kind: 'diskWatermark', tone: 'warn', n: full.length, detail: full.map(x => text(field(x.r, 'ip', 'host'))).join(', '), section: 'backends' });
		const out = rows.map(({ r, kind }) => ({
			id: text(field(r, 'backendid', 'computenodeid')),
			host: `${text(field(r, 'ip', 'host'))}:${text(field(r, 'heartbeatport'))}`,
			kind,
			alive: yes(field(r, 'alive')) ? 'alive' : 'down',
			tablets: num(field(r, 'tabletnum')),
			disk: text(field(r, 'maxdiskusedpct', 'usedpct')),
			version: text(field(r, 'version')),
		}));
		return { table: infoTable(['id', 'host', 'kind', 'state', 'tablets', 'disk', 'version'], out, ['id', 'host', 'kind', 'alive', 'tablets', 'disk', 'version'], ['mono', 'mono', 'text', 'text', 'count', 'text', 'text']) };
	});
	return [frontends, backends];
}

/** Routine loads (Kafka, Pulsar) and the latest load jobs of each database: shown on the sessions tab. */
async function olapLoads(run: Run, databases: string[], attention: InfoAttention[]): Promise<InfoSection[]> {
	const routine = await readSection(
		'routineLoads',
		'routineLoads',
		async () => {
			const rows = await run('show all routine load').catch(async () => (await Promise.all(databases.map(db => optional(run(`show routine load from ${bq(db)}`))))).flat());
			const paused = rows.filter(r => /PAUSED/i.test(text(field(r, 'state'))));
			const cancelled = rows.filter(r => /CANCELLED/i.test(text(field(r, 'state'))));
			if (paused.length) attention.push({ kind: 'routineLoadsPaused', tone: 'warn', n: paused.length, detail: paused.map(r => text(field(r, 'name'))).join(', '), section: 'routineLoads' });
			if (cancelled.length) attention.push({ kind: 'routineLoadsCancelled', tone: 'danger', n: cancelled.length, detail: cancelled.map(r => text(field(r, 'name'))).join(', '), section: 'routineLoads' });
			const out = rows.map(r => ({
				name: `${text(field(r, 'dbname'))}.${text(field(r, 'name'))}`,
				table: text(field(r, 'tablename')),
				state: text(field(r, 'state')),
				source: text(field(r, 'datasourcetype')),
				reason: text(field(r, 'reasonofstatechanged', 'otherMsg')),
			}));
			return { table: infoTable(['name', 'table', 'state', 'source', 'reason'], out, ['name', 'table', 'state', 'source', 'reason'], ['mono', 'mono', 'text', 'text', 'text']) };
		},
		'activity',
	);
	const loads = await readSection(
		'loads',
		'loadJobs',
		async () => {
			// StarRocks 3.1+: one view over every database; else SHOW LOAD per database (the latest of each).
			const rows = await run(`select database_name as dbname, label, state, type, progress, create_time as createtime, error_msg as errormsg from information_schema.loads order by create_time desc limit 100`).catch(async () =>
				(await Promise.all(databases.map(async db => (await optional(run(`show load from ${bq(db)} order by createtime desc limit 20`))).map(r => ({ ...r, dbname: db }))))).flat(),
			);
			const failed = rows.filter(r => /CANCELLED/i.test(text(field(r, 'state'))));
			if (failed.length)
				attention.push({
					kind: 'loadsFailed',
					tone: 'warn',
					n: failed.length,
					detail: failed
						.slice(0, 5)
						.map(r => text(field(r, 'label')))
						.join(', '),
					section: 'loads',
				});
			const out = rows.map(r => ({
				db: text(field(r, 'dbname')),
				label: text(field(r, 'label')),
				state: text(field(r, 'state')),
				type: text(field(r, 'type', 'jobtype')),
				progress: text(field(r, 'progress')),
				created: text(field(r, 'createtime')),
				error: text(field(r, 'errormsg')),
			}));
			return { table: infoTable(['database', 'label', 'state', 'type', 'progress', 'created', 'error'], out, ['db', 'label', 'state', 'type', 'progress', 'created', 'error'], ['mono', 'mono', 'text', 'text', 'text', 'text', 'text']) };
		},
		'activity',
	);
	return [routine, loads];
}

function olapInfo(run: Run, connection: Connection): () => Promise<PlatformInfo> {
	return async () => {
		const attention: InfoAttention[] = [];
		const databases = connection.database ? [connection.database] : (await optional(run('show databases'))).map(r => text(Object.values(r)[0])).filter(d => !OLAP_SYSTEM.includes(d.toLowerCase()));
		const catalogs = await readSection('catalogs', 'catalogs', async () => {
			const rows = await run('show catalogs');
			const out = rows.map(r => ({ name: text(field(r, 'catalog', 'catalogname')), type: text(field(r, 'type')), comment: text(field(r, 'comment')) }));
			return { table: infoTable(['name', 'type', 'comment'], out, ['name', 'type', 'comment'], ['mono', 'text', 'text']) };
		});
		return { sections: [...(await olapNodes(run, attention)), catalogs, ...(await olapLoads(run, databases.slice(0, 50), attention))], attention };
	};
}

/** `8.0.33` / `3.3.5-6d81f75`: StarRocks' own version. */
export const STARROCKS: MysqlVariant = {
	versionSql: 'select current_version() as v',
	version: raw => `StarRocks ${raw.replace(/-[0-9a-f]{6,}$/i, '')}`.trim(),
	readOnlySession: false,
	tls: () => 'DISABLED',
	activity: false,
	performance: false,
	catalog: olapCatalog,
	platformInfo: olapInfo,
};

/** `Doris version doris-2.1.7-rc03-…`: from @@version_comment. */
export const DORIS: MysqlVariant = {
	versionSql: 'select @@version_comment as v',
	version: raw => `Apache Doris ${/doris-([\d.]+(?:-rc\d+)?)/i.exec(raw)?.[1] ?? raw.replace(/^Doris version\s*/i, '')}`.trim(),
	readOnlySession: false,
	tls: () => 'DISABLED',
	activity: false,
	performance: false,
	catalog: olapCatalog,
	platformInfo: olapInfo,
};

// ---------------------------------------------------------------- Vitess

const VITESS_SYSTEM = ['information_schema', 'mysql', 'performance_schema', 'sys', '_vt'];

/** A table's vindexes from vtgate (`SHOW VSCHEMA VINDEXES ON ks.table`): name, type, columns, owner. */
async function tableVindexes(run: Run, keyspace: string, table: string): Promise<Row[]> {
	return optional(run(`show vschema vindexes on ${bq(keyspace)}.${bq(table)}`));
}

/** Tables per keyspace whose vindexes the tree asks for one by one (vtgate has no statement for all of them). */
const VINDEX_LOOKUPS = 150;

/**
 * Vitess through vtgate: SHOW DATABASES lists the keyspaces; information_schema is asked per keyspace
 * (vtgate routes it by table_schema to one shard, and answers with the shard's database name, such as
 * `vt_customer_80-`: the keyspace is put in instead). Row counts are those of that shard. The tree's
 * note says how a table is sharded (its primary vindex, from SHOW VSCHEMA VINDEXES ON).
 */
export function vitessCatalog(run: Run, database: string | undefined): Catalog {
	const keyspaces = async (): Promise<string[]> => {
		if (database) return [database];
		const rows = await run('show databases');
		return rows.map(r => text(Object.values(r)[0])).filter(k => !VITESS_SYSTEM.includes(k.toLowerCase()));
	};
	const perKeyspace = async (sql: (ks: string) => string, list?: string[]): Promise<Row[]> => (await Promise.all((list ?? (await keyspaces())).map(async ks => (await optional(run(sql(ks)))).map(r => ({ ...r, schema: ks }))))).flat();
	const columnRows = (ks: string, table?: string): Promise<Row[]> =>
		perKeyspace(
			k => `select table_name as \`table\`, column_name as name, column_type as type, is_nullable = 'YES' as nullable, column_key as column_key, column_default as column_default, extra as extra, ordinal_position as pos
			from information_schema.columns where table_schema = ${mysqlLiteral(k)}${table ? ` and table_name = ${mysqlLiteral(table)}` : ''} order by table_name, ordinal_position`,
			[ks],
		);
	return {
		async schemas() {
			const list = await keyspaces();
			const tables = await perKeyspace(
				ks => `select table_name as name, table_type as type, table_rows as \`rows\`, coalesce(data_length, 0) + coalesce(index_length, 0) as size from information_schema.tables where table_schema = ${mysqlLiteral(ks)}`,
				list,
			);
			const sharded = new Map<string, string>();
			const byKeyspace = new Map<string, Row[]>();
			for (const t of tables) byKeyspace.set(text(t.schema), [...(byKeyspace.get(text(t.schema)) ?? []), t]);
			await Promise.all(
				[...byKeyspace].flatMap(([ks, rows]) =>
					rows.length > VINDEX_LOOKUPS
						? []
						: rows.map(async t => {
								const [primary] = await tableVindexes(run, ks, text(t.name));
								if (primary) sharded.set(`${ks}.${text(t.name)}`, `${text(field(primary, 'name'))} (${text(field(primary, 'type'))}) on ${text(field(primary, 'columns'))}`);
							}),
				),
			);
			return groupSchemas(
				tables.map(r => ({ schema: text(r.schema), name: text(r.name), kind: /view/i.test(text(r.type)) ? ('view' as const) : ('table' as const), rows: toNumber(r.rows), size: toNumber(r.size) })),
				list,
				database,
			).map(s => ({ ...s, tables: s.tables.map(t => (sharded.has(`${s.name}.${t.name}`) ? { ...t, note: `vindex ${sharded.get(`${s.name}.${t.name}`)}` } : t)) }));
		},
		objects: async () => [],
		async tableInfo(schema: string, table: string) {
			const [kind, columns] = await Promise.all([run(`select table_type as kind from information_schema.tables where table_schema = ${mysqlLiteral(schema)} and table_name = ${mysqlLiteral(table)}`), columnRows(schema, table)]);
			return {
				kind: /view/i.test(text(kind[0]?.kind)) ? 'view' : 'table',
				columns: columns.map(r => ({
					name: text(r.name),
					type: text(r.type),
					nullable: !!r.nullable && r.nullable !== '0',
					hasDefault: r.column_default !== null || /auto_increment/i.test(text(r.extra)),
					generated: /generated/i.test(text(r.extra)),
				})),
				primaryKey: columns.filter(r => text(r.column_key) === 'PRI').map(r => text(r.name)),
			};
		},
		async diagram(schema: string) {
			const rows = await columnRows(schema);
			return { tables: toDiagramTables(rows.map(r => ({ ...r, kind: 'table', pk: text(r.column_key) === 'PRI' }))), relations: [] };
		},
		async tableDetails(schema: string, table: string) {
			const [ddl, index] = await Promise.all([optional(run(`show create table ${bq(schema)}.${bq(table)}`)), optional(run(`show index from ${bq(table)} from ${bq(schema)}`))]);
			const byName = new Map<string, { columns: string[]; unique: boolean }>();
			for (const r of index) {
				const name = text(field(r, 'key_name'));
				const entry = byName.get(name) ?? { columns: [], unique: !yes(field(r, 'non_unique')) };
				entry.columns.push(text(field(r, 'column_name')));
				byName.set(name, entry);
			}
			return {
				foreignKeys: [],
				referencedBy: [],
				indexes: [...byName].map(([name, e]) => ({ name, columns: e.columns, unique: e.unique, primary: name === 'PRIMARY' })),
				constraints: [],
				triggers: [],
				ddl: ddl[0] ? text(field(ddl[0], 'create table', 'create view')) : '',
			};
		},
		columns: async () => toColumnNames(await perKeyspace(ks => `select table_name as \`table\`, column_name as name, column_type as type, is_nullable = 'YES' as nullable from information_schema.columns where table_schema = ${mysqlLiteral(ks)}`)),
	};
}

/** An HTTP JSON read from vtgate or vtctld (optional). */
async function vitessJson(base: string, path: string): Promise<unknown> {
	const url = new URL(path, /^https?:\/\//i.test(base) ? (base.endsWith('/') ? base : `${base}/`) : `http://${base.replace(/\/?$/, '/')}`);
	const response = await fetch(url, { signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS) }).catch((err: unknown) => {
		throw new Error(`${url.origin} is not reachable (${(err as { cause?: { code?: string } })?.cause?.code ?? (err as Error)?.message})`);
	});
	if (!response.ok) throw new Error(`${url.origin}/${path} answered ${response.status}`);
	return response.json();
}

type VschemaRow = { ks: string; table: string; vindex: string; type: string; columns: string; extra: string };

/**
 * The VSchema over HTTP: vtgate's (and vtcombo's) /debug/vschema has every keyspace in one document;
 * vtctld's older /api/vschema/<keyspace> one keyspace each.
 */
async function vschemaOverHttp(base: string, keyspaces: string[]): Promise<VschemaRow[]> {
	type Table = { type?: string; column_vindexes?: { name?: string; type?: string; columns?: string[]; column?: string }[]; auto_increment?: { column?: string; sequence?: string | { name?: string } } };
	type Keyspace = { sharded?: boolean; tables?: Record<string, Table>; vindexes?: Record<string, { type?: string }> };
	let docs: Record<string, Keyspace>;
	try {
		docs = ((await vitessJson(base, 'debug/vschema')) as { keyspaces?: Record<string, Keyspace> }).keyspaces ?? {};
	} catch (first) {
		const each = await Promise.all(keyspaces.map(async ks => [ks, (await vitessJson(base, `api/vschema/${encodeURIComponent(ks)}`).catch(() => null)) as Keyspace | null] as const));
		if (!each.some(([, doc]) => doc)) throw first;
		docs = Object.fromEntries(each.filter(([, doc]) => doc)) as Record<string, Keyspace>;
	}
	const rows: VschemaRow[] = [];
	for (const [ks, doc] of Object.entries(docs)) {
		if (keyspaces.length && !keyspaces.includes(ks)) continue;
		for (const [table, t] of Object.entries(doc.tables ?? {})) {
			const seq = t.auto_increment ? `auto_increment ${t.auto_increment.column ?? ''} from ${typeof t.auto_increment.sequence === 'string' ? t.auto_increment.sequence : (t.auto_increment.sequence?.name ?? '')}` : '';
			const vindexes = t.column_vindexes ?? [];
			if (!vindexes.length) rows.push({ ks, table, vindex: '', type: t.type ?? (doc.sharded ? '' : 'unsharded'), columns: '', extra: seq });
			for (const [i, v] of vindexes.entries())
				rows.push({
					ks,
					table,
					vindex: v.name ?? '',
					type: v.type ?? doc.vindexes?.[v.name ?? '']?.type ?? '',
					columns: (v.columns ?? (v.column ? [v.column] : [])).join(', '),
					extra: i === 0 ? ['primary', seq].filter(Boolean).join(' · ') : '',
				});
		}
	}
	return rows;
}

function vitessInfo(run: Run, connection: Connection, _endpoint: Endpoint): () => Promise<PlatformInfo> {
	return async () => {
		const attention: InfoAttention[] = [];
		const keyspaces = connection.database ? [connection.database] : (await optional(run('show databases'))).map(r => text(Object.values(r)[0])).filter(k => !VITESS_SYSTEM.includes(k.toLowerCase()));
		const shards = await readSection('shards', 'shards', async () => {
			const rows = await run('show vitess_shards');
			const out = rows.map(r => {
				const [ks, shard] = text(Object.values(r)[0]).split('/');
				return { ks, shard };
			});
			const perKs = new Map<string, number>();
			for (const r of out) perKs.set(r.ks, (perKs.get(r.ks) ?? 0) + 1);
			return {
				stats: [
					{ label: 'keyspaces', value: perKs.size, format: 'count' },
					{ label: 'shards', value: out.length, format: 'count' },
					{ label: 'shardedKeyspaces', value: [...perKs.values()].filter(n => n > 1).length, format: 'count' },
				],
				table: infoTable(['keyspace', 'shard'], out, ['ks', 'shard'], ['mono', 'mono']),
			};
		});
		const tablets = await readSection('tablets', 'tablets', async () => {
			const rows = await run('show vitess_tablets');
			const out = rows.map(r => ({
				cell: text(field(r, 'cell')),
				keyspace: text(field(r, 'keyspace')),
				shard: text(field(r, 'shard')),
				type: text(field(r, 'tablettype', 'tablet_type')),
				state: text(field(r, 'state')),
				alias: text(field(r, 'alias')),
				host: text(field(r, 'hostname')),
				since: text(field(r, 'primarytermstarttime')),
			}));
			const notServing = out.filter(r => r.state && !/^SERVING$/i.test(r.state));
			if (notServing.length) attention.push({ kind: 'tabletsNotServing', tone: 'danger', n: notServing.length, detail: notServing.map(r => r.alias).join(', '), section: 'tablets' });
			const noPrimary = [...new Set(out.map(r => `${r.keyspace}/${r.shard}`))].filter(ks => !out.some(r => `${r.keyspace}/${r.shard}` === ks && /PRIMARY|MASTER/i.test(r.type)));
			if (noPrimary.length) attention.push({ kind: 'shardsWithoutPrimary', tone: 'danger', n: noPrimary.length, detail: noPrimary.join(', '), section: 'tablets' });
			return {
				table: infoTable(
					['cell', 'keyspace', 'shard', 'type', 'state', 'alias', 'host', 'primarySince'],
					out,
					['cell', 'keyspace', 'shard', 'type', 'state', 'alias', 'host', 'since'],
					['text', 'mono', 'mono', 'text', 'text', 'mono', 'mono', 'text'],
				),
			};
		});
		const vschema = await readSection('vschema', 'vschema', async () => {
			const http = param(connection, 'vtctld')?.trim();
			let rows: VschemaRow[];
			if (http) rows = await vschemaOverHttp(http, keyspaces);
			else {
				// Without HTTP: the tables of each keyspace, then their vindexes one by one.
				const tables = (
					await Promise.all(
						keyspaces.map(async ks => (await optional(run(`select table_name as name from information_schema.tables where table_schema = ${mysqlLiteral(ks)}`))).slice(0, VINDEX_LOOKUPS).map(t => ({ ks, table: text(t.name) }))),
					)
				).flat();
				rows = (
					await Promise.all(
						tables.map(async ({ ks, table }) => {
							const vindexes = await tableVindexes(run, ks, table);
							return vindexes.length
								? vindexes.map((v, i) => ({
										ks,
										table,
										vindex: text(field(v, 'name')),
										type: text(field(v, 'type')),
										columns: text(field(v, 'columns')),
										extra: [i === 0 ? 'primary' : '', text(field(v, 'owner')) ? `owner ${text(field(v, 'owner'))}` : ''].filter(Boolean).join(' · '),
									}))
								: [{ ks, table, vindex: '', type: '', columns: '', extra: '' }];
						}),
					)
				).flat();
			}
			return { table: infoTable(['keyspace', 'table', 'vindex', 'type', 'columns', 'details'], rows, ['ks', 'table', 'vindex', 'type', 'columns', 'extra'], ['mono', 'mono', 'mono', 'text', 'mono', 'text']) };
		});
		return { sections: [shards, tablets, vschema], attention };
	};
}

/** A shard's backing database: `vt_<keyspace>_<shard>` (shard `0`, `-80`, `80-`, `40-80`). */
const VT_DATABASE = /^vt_(.+)_([0-9a-f]*-[0-9a-f]*|0)$/i;

/**
 * vtgate answers information_schema (and some SHOWs) with the shard's database name, which vtgate
 * itself does not know as a database (VT05003): mapped back to the keyspace wherever a result names a
 * database. Only names of keyspaces that exist (from SHOW DATABASES) are mapped.
 */
async function vitessSchemaAlias(run: Run): Promise<(name: string) => string> {
	const known = new Set((await optional(run('show databases'))).map(r => text(Object.values(r)[0])));
	return name => {
		const match = VT_DATABASE.exec(name);
		return match && (known.size === 0 || known.has(match[1])) ? match[1] : name;
	};
}

/** `8.0.30-Vitess`: vtgate's MySQL version; the session list is vtgate's, not the database's. */
export const VITESS: MysqlVariant = {
	version: raw => `Vitess (MySQL ${raw.replace(/-Vitess.*$/i, '')})`,
	readOnlySession: false,
	activity: false,
	performance: false,
	catalog: vitessCatalog,
	platformInfo: vitessInfo,
	schemaAlias: vitessSchemaAlias,
};
