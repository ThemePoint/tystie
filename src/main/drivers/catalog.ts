import { OBJECT_KINDS, type DiagramRelation, type DiagramTable, type SchemaDiagram, type ColumnInfo, type ObjectGroup, type ObjectKind, type SchemaInfo, type TableShape, type TableDetails, type ColumnCatalog } from '../../shared/ipc';
import { mysqlDetails, postgresDetails, sqlServerDetails, sqliteDetails } from './details';
import { groupSchemas, toNumber } from './types';

/**
 * What the explorer lists, per platform, written against a plain `run(sql)` so the wire drivers and the
 * Cloud SQL Data API (no bind parameters, values as strings) share the same catalog queries.
 */

export type Row = Record<string, unknown>;
export type Run = (sql: string) => Promise<Row[]>;

export interface Catalog {
	schemas(): Promise<SchemaInfo[]>;
	objects(): Promise<ObjectGroup[]>;
	/** Columns and primary key of one table, for editing its rows. */
	tableInfo(schema: string, table: string): Promise<Omit<TableShape, 'readOnly'>>;
	/** Every table of a schema with its columns, and the foreign keys between them. */
	diagram(schema: string): Promise<SchemaDiagram>;
	/** Keys, indexes, constraints, triggers and CREATE statement of one table. */
	tableDetails(schema: string, table: string): Promise<TableDetails>;
	/** Columns of every table and view (completion, schema comparison): schema → table → columns. */
	columns(): Promise<ColumnCatalog>;
}

/** Rows of `{ schema, table, name, type, nullable }` in column order → nested columns. */
export function toColumnNames(rows: Row[]): ColumnCatalog {
	const out: ColumnCatalog = {};
	for (const r of rows) {
		const schema = (out[text(r.schema)] ??= {});
		(schema[text(r.table)] ??= []).push([text(r.name), text(r.type), flag(r.nullable) ? 1 : 0]);
	}
	return out;
}

/** Separates column names inside one aggregated value (names may contain commas). */
const SEP = String.fromCharCode(31);

/** Rows of `{ table, kind, name, type, nullable, pk, pos }` → tables with ordered columns. */
export function toDiagramTables(rows: Row[]): DiagramTable[] {
	const map = new Map<string, DiagramTable & { order: number[] }>();
	for (const r of rows) {
		const table = text(r.table);
		if (!map.has(table)) map.set(table, { name: table, kind: /^(v|m|view)/i.test(text(r.kind)) ? 'view' : 'table', columns: [], order: [] });
		const t = map.get(table)!;
		t.columns.push({ name: text(r.name), type: text(r.type), nullable: flag(r.nullable), pk: flag(r.pk) });
		t.order.push(toNumber(r.pos));
	}
	return [...map.values()]
		.map(({ order, ...t }) => ({
			...t,
			columns: t.columns
				.map((c, i) => ({ c, o: order[i] }))
				.sort((a, b) => a.o - b.o)
				.map(x => x.c),
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** Rows of `{ name, from_table, from_columns, to_schema, to_table, to_columns }` (columns joined by SEP). */
const toRelations = (rows: Row[]): DiagramRelation[] =>
	rows.map(r => ({ name: text(r.name), from: text(r.from_table), fromColumns: text(r.from_columns).split(SEP), to: text(r.to_table), toSchema: text(r.to_schema), toColumns: text(r.to_columns).split(SEP) }));

/** One row per foreign key column (`seq` = position in the key) → one relation per key. */
function groupRelationRows(rows: Row[]): Row[] {
	const map = new Map<string, Row[]>();
	for (const r of rows) {
		const key = `${text(r.from_table)}${SEP}${text(r.name)}`;
		map.set(key, [...(map.get(key) ?? []), r]);
	}
	return [...map.values()].map(list => {
		const sorted = [...list].sort((a, b) => toNumber(a.seq) - toNumber(b.seq));
		return { ...sorted[0], from_columns: sorted.map(r => text(r.from_column)).join(SEP), to_columns: sorted.map(r => text(r.to_column)).join(SEP) };
	});
}

export const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));
/** Booleans arrive as true, 1, 't' or 'true' depending on driver and platform. */
export const flag = (value: unknown): boolean => value === true || value === 1 || /^(1|t|true|yes)$/i.test(text(value));
/** Standard SQL string literal (PostgreSQL, SQL Server, SQLite). */
const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/** Values of MySQL's `enum('a','b')` column type; quotes inside are doubled. */
function mysqlEnum(type: string): string[] | undefined {
	const body = /^enum\((.*)\)$/is.exec(type)?.[1];
	if (body === undefined) return undefined;
	return [...body.matchAll(/'((?:[^']|'')*)'/g)].map(m => m[1].replace(/''/g, "'").replace(/\\\\/g, '\\'));
}

const toColumns = (rows: Row[]): ColumnInfo[] =>
	rows.map(r => {
		const type = text(r.type);
		const options = r.options !== null && r.options !== undefined && text(r.options) !== '' ? text(r.options).split(SEP) : mysqlEnum(type);
		return { name: text(r.name), type, nullable: flag(r.nullable), hasDefault: flag(r.has_default), generated: flag(r.generated), ...(options ? { options } : {}) };
	});
/** Key columns in key order; `pos` is their position in the key. */
const toKey = (rows: Row[]): string[] => [...rows].sort((a, b) => toNumber(a.pos) - toNumber(b.pos)).map(r => text(r.name));

/** Rows of `{ kind, name, detail }` → groups in the explorer's order, names sorted. */
export function toGroups(rows: Row[]): ObjectGroup[] {
	const map = new Map<ObjectKind, ObjectGroup>();
	for (const r of rows) {
		const kind = text(r.kind) as ObjectKind;
		if (!OBJECT_KINDS.includes(kind)) continue;
		if (!map.has(kind)) map.set(kind, { kind, items: [] });
		map.get(kind)?.items.push({ name: text(r.name), ...(r.detail ? { detail: text(r.detail) } : {}) });
	}
	const groups = [...map.values()].sort((a, b) => OBJECT_KINDS.indexOf(a.kind) - OBJECT_KINDS.indexOf(b.kind));
	for (const g of groups) g.items.sort((a, b) => a.name.localeCompare(b.name));
	return groups;
}

/** Adds `{ schema, kind, name, detail }` rows to the schemas they belong to. */
function withGroups(schemas: SchemaInfo[], rows: Row[]): SchemaInfo[] {
	const bySchema = new Map<string, Row[]>();
	for (const r of rows) {
		const list = bySchema.get(text(r.schema)) ?? [];
		list.push(r);
		bySchema.set(text(r.schema), list);
	}
	return schemas.map(s => {
		const groups = toGroups(bySchema.get(s.name) ?? []);
		return groups.length ? { ...s, groups } : s;
	});
}

export const tableRows = (rows: Row[]): { schema: string; name: string; kind: 'table' | 'view'; rows: number; size: number }[] =>
	rows.map(r => ({ schema: text(r.schema), name: text(r.name), kind: /view/i.test(text(r.kind ?? r.type)) ? 'view' : 'table', rows: toNumber(r.rows), size: toNumber(r.size) }));

// ---------------------------------------------------------------- PostgreSQL

// crdb_internal and pg_extension: CockroachDB's own (names starting with pg_ are reserved in PostgreSQL).
const PG_NS = `n.nspname not in ('pg_catalog', 'information_schema', 'crdb_internal', 'pg_extension') and n.nspname not like 'pg\\_toast%' and n.nspname not like 'pg\\_temp%'`;
/** Objects installed by an extension (PostGIS, pgcrypto, …) belong to the extension, not to the schema. */
const notFromExtension = (catalog: string, oid: string): string => `not exists (select 1 from pg_depend d where d.classid = '${catalog}'::regclass and d.objid = ${oid} and d.deptype = 'e')`;

export const PG_SCHEMAS_SQL = `select n.nspname as name from pg_namespace n where ${PG_NS} order by 1`;

/**
 * PostgreSQL and databases that speak its protocol and mostly copy its catalog. `cockroach`: no
 * pg_total_relation_size, triggers or pg_blocking_pids. (Redshift differs too much: see infoSchema.ts.)
 */
export type PgFlavor = 'postgres' | 'cockroach';

const pgTablesSql = (flavor: PgFlavor): string => `
	select n.nspname as schema, c.relname as name,
		case when c.relkind in ('v', 'm') then 'view' else 'table' end as kind,
		greatest(coalesce(c.reltuples, 0), 0)::bigint as rows,
		${flavor === 'cockroach' ? '0' : `case when c.relkind in ('r', 'p', 'm') then pg_total_relation_size(c.oid) else 0 end`} as size
	from pg_class c join pg_namespace n on n.oid = c.relnamespace
	where c.relkind in ('r', 'p', 'v', 'm', 'f') and not coalesce(c.relispartition, false) and ${PG_NS}`;
export const PG_TABLES_SQL = pgTablesSql('postgres');

const PG_GROUPS_SQL = `
	select n.nspname as schema, case p.prokind when 'p' then 'procedure' else 'function' end as kind, p.proname as name, pg_get_function_identity_arguments(p.oid) as detail
	from pg_proc p join pg_namespace n on n.oid = p.pronamespace
	where p.prokind in ('f', 'p') and ${PG_NS} and ${notFromExtension('pg_proc', 'p.oid')}
	union all
	select n.nspname, 'sequence', c.relname, null
	from pg_class c join pg_namespace n on n.oid = c.relnamespace
	where c.relkind = 'S' and ${PG_NS} and ${notFromExtension('pg_class', 'c.oid')}
	union all
	select n.nspname, 'type', t.typname, case t.typtype when 'e' then 'enum' when 'd' then 'domain' else 'composite' end
	from pg_type t join pg_namespace n on n.oid = t.typnamespace
	where (t.typtype in ('e', 'd') or (t.typtype = 'c' and exists (select 1 from pg_class c where c.oid = t.typrelid and c.relkind = 'c')))
		and ${PG_NS} and ${notFromExtension('pg_type', 't.oid')}
	union all
	select n.nspname, 'trigger', tg.tgname, c.relname
	from pg_trigger tg join pg_class c on c.oid = tg.tgrelid join pg_namespace n on n.oid = c.relnamespace
	where not tg.tgisinternal and ${PG_NS}`;

const PG_OBJECTS_SQL = `
	select 'extension' as kind, extname as name, extversion as detail from pg_extension
	union all select case when rolcanlogin then 'user' else 'role' end, rolname, case when rolsuper then 'superuser' end from pg_roles where rolname !~ '^pg_'
	union all select 'foreignServer', srvname, null from pg_foreign_server
	union all select 'eventTrigger', evtname, evtevent from pg_event_trigger
	union all select 'language', lanname, null from pg_language where lanispl`;

export const postgresCatalog = (run: Run, flavor: PgFlavor = 'postgres'): Catalog => ({
	async schemas() {
		const [schemas, tables, groups] = await Promise.all([run(PG_SCHEMAS_SQL), run(pgTablesSql(flavor)), run(flavor === 'cockroach' ? PG_GROUPS_SQL.replace(/\n\tunion all\n\tselect n\.nspname, 'trigger'[\s\S]*$/, '') : PG_GROUPS_SQL)]);
		return withGroups(
			groupSchemas(
				tableRows(tables),
				schemas.map(r => text(r.name)),
				'public',
			),
			groups,
		);
	},
	objects: async () => toGroups(await run(PG_OBJECTS_SQL)),
	tableDetails: (schema: string, table: string) => postgresDetails(run, schema, table, flavor),
	columns: async () =>
		toColumnNames(
			await run(`select n.nspname as schema, c.relname as "table", a.attname as name, format_type(a.atttypid, a.atttypmod) as type, not a.attnotnull as nullable from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
				where ${PG_NS} and c.relkind in ('r', 'p', 'v', 'm', 'f') and not coalesce(c.relispartition, false) and a.attnum > 0 and not a.attisdropped order by 1, 2, a.attnum limit 200000`),
		),
	async tableInfo(schema: string, table: string) {
		const where = `n.nspname = ${literal(schema)} and c.relname = ${literal(table)}`;
		const [kind, columns, key] = await Promise.all([
			run(`select c.relkind as kind from pg_class c join pg_namespace n on n.oid = c.relnamespace where ${where}`),
			run(`select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, not a.attnotnull as nullable,
					(a.atthasdef or a.attidentity <> '') as has_default, a.attgenerated <> '' as generated,
					(select string_agg(e.enumlabel, chr(31) order by e.enumsortorder) from pg_enum e where e.enumtypid = a.atttypid or e.enumtypid = (select t.typelem from pg_type t where t.oid = a.atttypid and t.typelem <> 0)) as options
				from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
				where ${where} and a.attnum > 0 and not a.attisdropped order by a.attnum`),
			run(`select a.attname as name, array_position(i.indkey::int2[], a.attnum) as pos
				from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
				join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
				where ${where} and i.indisprimary`),
		]);
		return { kind: /^[vm]$/.test(text(kind[0]?.kind)) ? 'view' : 'table', columns: toColumns(columns), primaryKey: toKey(key) };
	},
	async diagram(schema: string) {
		const [columns, relations] = await Promise.all([
			run(`select c.relname as "table", c.relkind as kind, a.attname as name, format_type(a.atttypid, a.atttypmod) as type, not a.attnotnull as nullable, a.attnum as pos,
					exists (select 1 from pg_index i where i.indrelid = c.oid and i.indisprimary and a.attnum = any(i.indkey)) as pk
				from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
				where n.nspname = ${literal(schema)} and c.relkind in ('r', 'p', 'v', 'm', 'f') and not coalesce(c.relispartition, false) and a.attnum > 0 and not a.attisdropped`),
			run(`select c.conname as name, sc.relname as from_table, tn.nspname as to_schema, tc.relname as to_table,
					array_to_string(array(select a.attname from unnest(c.conkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.n order by k.i), chr(31)) as from_columns,
					array_to_string(array(select a.attname from unnest(c.confkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.n order by k.i), chr(31)) as to_columns
				from pg_constraint c join pg_class sc on sc.oid = c.conrelid join pg_namespace sn on sn.oid = sc.relnamespace
				join pg_class tc on tc.oid = c.confrelid join pg_namespace tn on tn.oid = tc.relnamespace
				where c.contype = 'f' and sn.nspname = ${literal(schema)} and not coalesce(sc.relispartition, false)`),
		]);
		return { tables: toDiagramTables(columns), relations: toRelations(relations) };
	},
});

// ---------------------------------------------------------------- MySQL / MariaDB

const MYSQL_SYSTEM = ['information_schema', 'mysql', 'performance_schema', 'sys'];
/** MySQL string literal (backslashes escape in MySQL's default mode). */
export const mysqlLiteral = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;

/** A connection with a database shows only that one; without, every database the user can see. */
export const mysqlCatalog = (run: Run, database: string | undefined): Catalog => {
	const filter = database ? `= ${mysqlLiteral(database)}` : `not in (${MYSQL_SYSTEM.map(mysqlLiteral).join(', ')})`;
	return {
		async schemas() {
			const [schemas, tables, groups] = await Promise.all([
				run(`select schema_name as name from information_schema.schemata where schema_name ${filter}`),
				run(`select table_schema as \`schema\`, table_name as name, table_type as type, table_rows as \`rows\`, coalesce(data_length, 0) + coalesce(index_length, 0) as size from information_schema.tables where table_schema ${filter}`),
				run(`select routine_schema as \`schema\`, lower(routine_type) as kind, routine_name as name, null as detail from information_schema.routines where routine_schema ${filter}
					union all select trigger_schema, 'trigger', trigger_name, event_object_table from information_schema.triggers where trigger_schema ${filter}
					union all select event_schema, 'event', event_name, status from information_schema.events where event_schema ${filter}`),
			]);
			return withGroups(
				groupSchemas(
					tableRows(tables),
					schemas.map(r => text(r.name)),
					database || undefined,
				),
				groups,
			);
		},
		tableDetails: (schema: string, table: string) => mysqlDetails(run, schema, table),
		columns: async () =>
			toColumnNames(
				await run(
					`select table_schema as \`schema\`, table_name as \`table\`, column_name as name, column_type as type, is_nullable = 'YES' as nullable from information_schema.columns where table_schema ${filter} order by table_schema, table_name, ordinal_position limit 200000`,
				),
			),
		async objects() {
			// mysql.user needs a privilege most application users do not have; then there is nothing to show.
			// Roles: MariaDB marks them (is_role, no host), MySQL 8 keeps them as locked accounts without a password, or ones granted to others.
			const users = await run(`select case when hex(is_role) = '59' then 'role' else 'user' end as kind, case when hex(is_role) = '59' then user else concat(user, '@', host) end as name, null as detail from mysql.user`)
				.catch(() =>
					run(`select case when (u.account_locked = 'Y' and u.password_expired = 'Y' and u.authentication_string = '') or exists (select 1 from mysql.role_edges e where e.from_user = u.user and e.from_host = u.host) then 'role' else 'user' end as kind,
						concat(u.user, '@', u.host) as name, null as detail from mysql.user u`),
				)
				.catch(() => run(`select 'user' as kind, concat(user, '@', host) as name, null as detail from mysql.user`))
				// No access to mysql.user: the login itself (SHOW CREATE USER and SHOW GRANTS work for it).
				.catch(() => run(`select 'user' as kind, current_user() as name, null as detail`))
				.catch(() => []);
			return toGroups(users);
		},
		async tableInfo(schema: string, table: string) {
			const where = `table_schema = ${mysqlLiteral(schema)} and table_name = ${mysqlLiteral(table)}`;
			const [kind, columns, key] = await Promise.all([
				run(`select table_type as kind from information_schema.tables where ${where}`),
				run(`select column_name as name, column_type as type, is_nullable = 'YES' as nullable,
						(column_default is not null or extra like '%auto_increment%') as has_default, (extra like '%VIRTUAL GENERATED%' or extra like '%STORED GENERATED%') as \`generated\`
					from information_schema.columns where ${where} order by ordinal_position`),
				run(`select column_name as name, ordinal_position as pos from information_schema.key_column_usage where ${where} and constraint_name = 'PRIMARY'`),
			]);
			return { kind: /view/i.test(text(kind[0]?.kind)) ? 'view' : 'table', columns: toColumns(columns), primaryKey: toKey(key) };
		},
		async diagram(schema: string) {
			const s = mysqlLiteral(schema);
			const [columns, relations] = await Promise.all([
				run(`select c.table_name as \`table\`, t.table_type as kind, c.column_name as name, c.column_type as type, c.is_nullable = 'YES' as nullable, c.column_key = 'PRI' as pk, c.ordinal_position as pos
					from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
					where c.table_schema = ${s}`),
				run(`select constraint_name as name, table_name as from_table, column_name as from_column, referenced_table_schema as to_schema, referenced_table_name as to_table, referenced_column_name as to_column, ordinal_position as seq
					from information_schema.key_column_usage where table_schema = ${s} and referenced_table_name is not null`),
			]);
			return { tables: toDiagramTables(columns), relations: toRelations(groupRelationRows(relations)) };
		},
	};
};

// ---------------------------------------------------------------- SQL Server

const MSSQL_TABLES_SQL = `
	select s.name as [schema], o.name, case o.type when 'V' then 'view' else 'table' end as kind,
		(select sum(p.rows) from sys.partitions p where p.object_id = o.object_id and p.index_id in (0, 1)) as [rows],
		(select sum(a.total_pages) from sys.partitions p join sys.allocation_units a on a.container_id = p.partition_id where p.object_id = o.object_id) * 8192 as size
	from sys.objects o join sys.schemas s on s.schema_id = o.schema_id
	where o.type in ('U', 'V') and o.is_ms_shipped = 0`;

const MSSQL_GROUPS_SQL = `
	select s.name as [schema],
		case when o.type in ('P', 'PC') then 'procedure' when o.type = 'SO' then 'sequence' when o.type = 'TR' then 'trigger' else 'function' end as kind,
		o.name, case when o.type = 'TR' then object_name(o.parent_object_id) end as detail
	from sys.objects o join sys.schemas s on s.schema_id = o.schema_id
	where o.is_ms_shipped = 0 and o.type in ('P', 'PC', 'FN', 'IF', 'TF', 'FS', 'FT', 'SO', 'TR')`;

const MSSQL_OBJECTS_SQL = `
	select 'user' as kind, name, lower(type_desc) as detail from sys.database_principals where type in ('S', 'U', 'E', 'X', 'G') and principal_id > 4 and name not like '##%'
	union all select 'role', name, null from sys.database_principals where type = 'R' and is_fixed_role = 0 and name <> 'public'`;

export const sqlServerCatalog = (run: Run): Catalog => ({
	async schemas() {
		const [tables, groups] = await Promise.all([run(MSSQL_TABLES_SQL), run(MSSQL_GROUPS_SQL)]);
		return withGroups(groupSchemas(tableRows(tables), ['dbo'], 'dbo'), groups);
	},
	objects: async () => toGroups(await run(MSSQL_OBJECTS_SQL)),
	tableDetails: (schema: string, table: string) => sqlServerDetails(run, schema, table),
	columns: async () =>
		toColumnNames(
			await run(`select top 200000 schema_name(o.schema_id) as [schema], o.name as [table], c.name, type_name(c.user_type_id) + case when type_name(c.user_type_id) in ('varchar', 'char', 'varbinary', 'binary') then '(' + case when c.max_length = -1 then 'max' else cast(c.max_length as varchar(10)) end + ')' when type_name(c.user_type_id) in ('nvarchar', 'nchar') then '(' + case when c.max_length = -1 then 'max' else cast(c.max_length / 2 as varchar(10)) end + ')' when type_name(c.user_type_id) in ('decimal', 'numeric') then '(' + cast(c.precision as varchar(5)) + ',' + cast(c.scale as varchar(5)) + ')' else '' end as type, c.is_nullable as nullable from sys.columns c join sys.objects o on o.object_id = c.object_id
				where o.type in ('U', 'V') and o.is_ms_shipped = 0 order by 1, 2, c.column_id`),
		),
	async tableInfo(schema: string, table: string) {
		const object = `object_id(${literal(`${quoteMssql(schema)}.${quoteMssql(table)}`)})`;
		const [kind, columns, key] = await Promise.all([
			run(`select type as kind from sys.objects where object_id = ${object}`),
			run(`select c.name, type_name(c.user_type_id) as type, c.is_nullable as nullable,
					case when c.default_object_id <> 0 or c.is_identity = 1 then 1 else 0 end as has_default,
					case when c.is_computed = 1 or c.is_identity = 1 or type_name(c.user_type_id) in ('timestamp', 'rowversion') then 1 else 0 end as generated
				from sys.columns c where c.object_id = ${object} order by c.column_id`),
			run(`select c.name, ic.key_ordinal as pos from sys.indexes i
				join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
				join sys.columns c on c.object_id = ic.object_id and c.column_id = ic.column_id
				where i.object_id = ${object} and i.is_primary_key = 1`),
		]);
		return { kind: text(kind[0]?.kind).trim() === 'V' ? 'view' : 'table', columns: toColumns(columns), primaryKey: toKey(key) };
	},
	async diagram(schema: string) {
		const [columns, relations] = await Promise.all([
			run(`select o.name as [table], case when o.type = 'V' then 'view' else 'table' end as kind, c.name, type_name(c.user_type_id) as type, c.is_nullable as nullable, c.column_id as pos,
					case when exists (select 1 from sys.indexes i join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
						where i.object_id = o.object_id and i.is_primary_key = 1 and ic.column_id = c.column_id) then 1 else 0 end as pk
				from sys.columns c join sys.objects o on o.object_id = c.object_id
				where o.type in ('U', 'V') and o.is_ms_shipped = 0 and schema_name(o.schema_id) = ${literal(schema)}`),
			run(`select fk.name, object_name(fk.parent_object_id) as from_table, col_name(fkc.parent_object_id, fkc.parent_column_id) as from_column,
					object_schema_name(fk.referenced_object_id) as to_schema, object_name(fk.referenced_object_id) as to_table,
					col_name(fkc.referenced_object_id, fkc.referenced_column_id) as to_column, fkc.constraint_column_id as seq
				from sys.foreign_keys fk join sys.foreign_key_columns fkc on fkc.constraint_object_id = fk.object_id
				where object_schema_name(fk.parent_object_id) = ${literal(schema)}`),
		]);
		return { tables: toDiagramTables(columns), relations: toRelations(groupRelationRows(relations)) };
	},
});

const quoteMssql = (name: string): string => `[${name.replace(/]/g, ']]')}]`;

// ---------------------------------------------------------------- SQLite

/** Double quotes for identifiers, doubled inside. */
const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`;

export const sqliteCatalog = (run: Run): Catalog => ({
	async schemas() {
		const objects = await run(`select name, type, tbl_name from sqlite_schema where type in ('table', 'view', 'trigger') and name not like 'sqlite\\_%' escape '\\'`);
		const rows = [];
		for (const o of objects.filter(o => o.type !== 'trigger')) {
			// SQLite has no row estimate; counting is fast enough for the file sizes it is used with.
			const count = o.type === 'table' ? toNumber((await run(`select count(*) as n from ${ident(text(o.name))}`))[0]?.n) : 0;
			rows.push({ schema: 'main', name: text(o.name), kind: o.type === 'view' ? ('view' as const) : ('table' as const), rows: count, size: 0 });
		}
		const triggers = objects.filter(o => o.type === 'trigger').map(o => ({ schema: 'main', kind: 'trigger', name: o.name, detail: o.tbl_name }));
		return withGroups(groupSchemas(rows, ['main'], 'main'), triggers);
	},
	objects: async () => [],
	tableDetails: (_schema: string, table: string) => sqliteDetails(run, table),
	columns: async () =>
		toColumnNames(
			await run(`select 'main' as schema, m.name as "table", p.name, p.type, not p."notnull" as nullable from sqlite_schema m join pragma_table_info(m.name) p
				where m.type in ('table', 'view') and m.name not like 'sqlite\\_%' escape '\\' order by m.name, p.cid`),
		),
	async tableInfo(_schema: string, table: string) {
		const [kind, columns] = await Promise.all([
			run(`select type as kind from sqlite_schema where name = ${literal(table)}`),
			run(`select name, type, "notnull" = 0 as nullable, (dflt_value is not null or (pk = 1 and lower(type) = 'integer')) as has_default, hidden in (2, 3) as generated, pk as pos
				from pragma_table_xinfo(${literal(table)})`),
		]);
		return { kind: text(kind[0]?.kind) === 'view' ? 'view' : 'table', columns: toColumns(columns), primaryKey: toKey(columns.filter(c => toNumber(c.pos) > 0)) };
	},
	async diagram() {
		const objects = `sqlite_schema m where m.type in ('table', 'view') and m.name not like 'sqlite\\_%' escape '\\'`;
		const [columns, keys] = await Promise.all([
			run(`select m.name as "table", m.type as kind, p.name, p.type, p."notnull" = 0 as nullable, p.pk > 0 as pk, p.cid as pos from ${objects.replace(' where', ' join pragma_table_info(m.name) p where')}`),
			run(`select m.name as from_table, 'fk_' || m.name || '_' || f.id as name, f.seq, 'main' as to_schema, f."table" as to_table, f."from" as from_column, f."to" as to_column
				from ${objects.replace(' where', ' join pragma_foreign_key_list(m.name) f where')}`),
		]);
		const tables = toDiagramTables(columns);
		// A foreign key without target columns points at the target's primary key.
		const pkOf = (table: string): string[] =>
			tables
				.find(t => t.name === table)
				?.columns.filter(c => c.pk)
				.map(c => c.name) ?? [];
		const relations = toRelations(groupRelationRows(keys)).map(r => (r.toColumns.every(c => !c) ? { ...r, toColumns: pkOf(r.to) } : r));
		return { tables, relations };
	},
});
