import type { CellValue } from '../../shared/ipc';
import { dialectOf, type PlatformId } from '../../shared/platforms';
import { placeholder, qualifiedName, quoteIdent } from '../../shared/sqlNames';
import type { FkAction, FkEdge } from '../../shared/rowCascade';
import type { BoundStatement } from '../../shared/sqlParams';
import type { CascadeIo, Match, TableMeta } from './rowCascade';
import type { DriverSession } from './types';

/**
 * The database side of rowCascade: every foreign key with its ON DELETE / ON UPDATE rules, a table's
 * key, columns and unique constraints, and reading rows by key lists (bound values, never inlined).
 */

type Row = Record<string, unknown>;
const SEP = String.fromCharCode(31);
const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));
const flag = (value: unknown): boolean => value === true || value === 1 || /^(1|t|true|yes)$/i.test(text(value));
const lit = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/** Rows of a statement as objects (column name → cell). */
async function select(session: DriverSession, sql: string, maxRows: number = 100_000, values: CellValue[] = []): Promise<Row[]> {
	const bound: BoundStatement | undefined = values.length ? { sql, values, types: values.map(() => 'text' as const), keys: [], nativeTypes: [] } : undefined;
	const result = await session.query(sql, maxRows, bound);
	return result.rows.map(r => Object.fromEntries(result.columns.map((c, i) => [c, r[i]])));
}

const PG_ACTIONS: Record<string, FkAction> = { a: 'noAction', r: 'restrict', c: 'cascade', n: 'setNull', d: 'setDefault' };
/** information_schema / sys.foreign_keys / pragma spellings. */
function actionOf(value: unknown): FkAction {
	const v = text(value).toUpperCase().replace(/_/g, ' ');
	if (v === 'CASCADE') return 'cascade';
	if (v === 'RESTRICT') return 'restrict';
	if (v === 'SET NULL') return 'setNull';
	if (v === 'SET DEFAULT') return 'setDefault';
	return 'noAction';
}

const pgCols = (keys: string, rel: string): string => `array_to_string(array(select a.attname from unnest(c.${keys}) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.${rel} and a.attnum = k.n order by k.i), chr(31))`;

/** Rows of `{ name, child_schema, child_table, child_column, parent_schema, parent_table, parent_column, seq, … }` → keys. */
function groupKeys(rows: Row[], extra: (first: Row) => Pick<FkEdge, 'onDelete' | 'onUpdate' | 'deferrable'>, nullable: (r: Row) => boolean): FkEdge[] {
	const map = new Map<string, Row[]>();
	for (const r of rows) {
		const key = [r.child_schema, r.child_table, r.name].map(text).join(SEP);
		map.set(key, [...(map.get(key) ?? []), r]);
	}
	return [...map.values()].map(group => {
		const sorted = [...group].sort((a, b) => Number(a.seq) - Number(b.seq));
		const first = sorted[0];
		return {
			id: `${text(first.child_schema)}.${text(first.child_table)}.${text(first.name)}`,
			name: text(first.name),
			childSchema: text(first.child_schema),
			childTable: text(first.child_table),
			childColumns: sorted.map(r => text(r.child_column)),
			parentSchema: text(first.parent_schema),
			parentTable: text(first.parent_table),
			parentColumns: sorted.map(r => text(r.parent_column)),
			...extra(first),
			nullable: sorted.every(nullable),
		};
	});
}

/** Every enforced foreign key of the database (all schemas). */
export async function loadEdges(session: DriverSession, engine: PlatformId): Promise<FkEdge[]> {
	const dialect = dialectOf(engine);
	if (dialect === 'postgres') {
		const sql = (partitions: boolean): string => `select c.conname as name, sn.nspname as child_schema, sc.relname as child_table, pn.nspname as parent_schema, pc.relname as parent_table,
				${pgCols('conkey', 'conrelid')} as child_columns, ${pgCols('confkey', 'confrelid')} as parent_columns,
				c.confdeltype as on_delete, c.confupdtype as on_update, c.condeferrable as deferrable,
				not exists (select 1 from pg_attribute a where a.attrelid = c.conrelid and a.attnum = any(c.conkey) and a.attnotnull) as nullable
			from pg_constraint c join pg_class sc on sc.oid = c.conrelid join pg_namespace sn on sn.oid = sc.relnamespace
			join pg_class pc on pc.oid = c.confrelid join pg_namespace pn on pn.oid = pc.relnamespace
			where c.contype = 'f' and c.convalidated${partitions ? ' and c.conparentid = 0' : ''}`;
		// conparentid (PostgreSQL 11+): the copies a partitioned key has on each partition are left out.
		const rows = await select(session, sql(true)).catch(() => select(session, sql(false)));
		return rows.map(r => {
			const childColumns = text(r.child_columns).split(SEP);
			return {
				id: `${text(r.child_schema)}.${text(r.child_table)}.${text(r.name)}`,
				name: text(r.name),
				childSchema: text(r.child_schema),
				childTable: text(r.child_table),
				childColumns,
				parentSchema: text(r.parent_schema),
				parentTable: text(r.parent_table),
				parentColumns: text(r.parent_columns).split(SEP),
				onDelete: PG_ACTIONS[text(r.on_delete)] ?? 'noAction',
				onUpdate: PG_ACTIONS[text(r.on_update)] ?? 'noAction',
				deferrable: flag(r.deferrable),
				nullable: flag(r.nullable),
			};
		});
	}
	if (dialect === 'mysql') {
		const rows = await select(
			session,
			`select k.constraint_name as name, k.table_schema as child_schema, k.table_name as child_table, k.column_name as child_column,
				k.referenced_table_schema as parent_schema, k.referenced_table_name as parent_table, k.referenced_column_name as parent_column, k.ordinal_position as seq,
				r.delete_rule as on_delete, r.update_rule as on_update, c.is_nullable as nullable
			from information_schema.key_column_usage k
			join information_schema.referential_constraints r on r.constraint_schema = k.constraint_schema and r.constraint_name = k.constraint_name and r.table_name = k.table_name
			join information_schema.columns c on c.table_schema = k.table_schema and c.table_name = k.table_name and c.column_name = k.column_name
			where k.referenced_table_name is not null`,
		);
		return groupKeys(
			rows,
			r => ({ onDelete: actionOf(r.on_delete), onUpdate: actionOf(r.on_update), deferrable: false }),
			r => text(r.nullable).toUpperCase() === 'YES',
		);
	}
	if (dialect === 'sqlserver') {
		const rows = await select(
			session,
			`select fk.name, object_schema_name(fk.parent_object_id) as child_schema, object_name(fk.parent_object_id) as child_table,
				col_name(fkc.parent_object_id, fkc.parent_column_id) as child_column, object_schema_name(fk.referenced_object_id) as parent_schema,
				object_name(fk.referenced_object_id) as parent_table, col_name(fkc.referenced_object_id, fkc.referenced_column_id) as parent_column,
				fkc.constraint_column_id as seq, fk.delete_referential_action_desc as on_delete, fk.update_referential_action_desc as on_update, c.is_nullable as nullable
			from sys.foreign_keys fk join sys.foreign_key_columns fkc on fkc.constraint_object_id = fk.object_id
			join sys.columns c on c.object_id = fkc.parent_object_id and c.column_id = fkc.parent_column_id
			where fk.is_disabled = 0`,
		);
		return groupKeys(
			rows,
			r => ({ onDelete: actionOf(r.on_delete), onUpdate: actionOf(r.on_update), deferrable: false }),
			r => flag(r.nullable),
		);
	}
	if (dialect === 'sqlite') {
		const rows = await select(
			session,
			`select 'fk_' || m.name || '_' || f.id as name, 'main' as child_schema, m.name as child_table, f."from" as child_column, 'main' as parent_schema, f."table" as parent_table,
				f."to" as parent_column, f.seq, f.on_delete, f.on_update, (select p."notnull" = 0 from pragma_table_info(m.name) p where p.name = f."from") as nullable
			from sqlite_schema m join pragma_foreign_key_list(m.name) f where m.type = 'table'`,
		);
		const edges = groupKeys(
			rows,
			r => ({ onDelete: actionOf(r.on_delete), onUpdate: actionOf(r.on_update), deferrable: false }),
			r => flag(r.nullable),
		);
		// SQLite matches table names without case; a key without target columns points at the target's primary key.
		const names = new Map((await select(session, `select name from sqlite_schema where type = 'table'`)).map(r => [text(r.name).toLowerCase(), text(r.name)]));
		for (const edge of edges) {
			edge.parentTable = names.get(edge.parentTable.toLowerCase()) ?? edge.parentTable;
			if (edge.parentColumns.every(c => !c)) edge.parentColumns = (await select(session, `select name from pragma_table_info(${lit(edge.parentTable)}) where pk > 0 order by pk`)).map(r => text(r.name));
		}
		return edges;
	}
	throw new Error('Foreign keys of this database can not be followed');
}

/** Columns, primary key, unique constraints and identity columns of one table. */
export async function loadMeta(session: DriverSession, engine: PlatformId, schema: string, table: string): Promise<TableMeta> {
	const [shape, details] = await Promise.all([session.tableInfo(schema, table), session.tableDetails(schema, table)]);
	const dialect = dialectOf(engine);
	let identity: Row[] = [];
	if (dialect === 'postgres')
		identity = await select(
			session,
			`select a.attname as name, a.attidentity as kind from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
			where n.nspname = ${lit(schema)} and c.relname = ${lit(table)} and a.attnum > 0 and a.attidentity <> ''`,
		).catch(() => []);
	if (dialect === 'sqlserver') identity = await select(session, `select name, 'yes' as kind from sys.columns where object_id = object_id(${lit(qualifiedName(engine, schema, table))}) and is_identity = 1`);
	const identities = new Map(identity.map(r => [text(r.name), text(r.kind) === 'a' ? 'always' : text(r.kind) === 'd' ? 'default' : 'yes'] as const));
	return {
		schema,
		table,
		primaryKey: shape.primaryKey,
		columns: shape.columns.map(c => ({ name: c.name, type: c.type, generated: c.generated, ...(identities.has(c.name) ? { identity: identities.get(c.name) } : {}) })),
		uniques: details.indexes.filter(i => i.unique && !i.primary).map(i => ({ name: i.name, columns: i.columns })),
	};
}

/** `column in (…)` or `(a = … and b = …) or …`, with bind parameters appended to `params`. */
export function matchCondition(engine: PlatformId, match: Match, params: CellValue[]): string {
	const q = (c: string): string => quoteIdent(engine, c);
	const next = (value: CellValue): string => {
		params.push(value);
		return placeholder(engine, params.length);
	};
	if (match.columns.length === 1) return `${q(match.columns[0])} in (${match.tuples.map(t => next(t[0])).join(', ')})`;
	return `(${match.tuples.map(t => `(${match.columns.map((c, i) => `${q(c)} = ${next(t[i])}`).join(' and ')})`).join(' or ')})`;
}

/** Reading rows for the plan through the open session. */
export function sessionIo(session: DriverSession, engine: PlatformId, edges: FkEdge[]): CascadeIo {
	const dialect = dialectOf(engine);
	return {
		engine,
		edges,
		meta: (schema, table) => loadMeta(session, engine, schema, table),
		async rows(schema: string, table: string, columns: string[] | '*', match: Match, limit: number) {
			const params: CellValue[] = [];
			const list = columns === '*' ? '*' : columns.map(c => quoteIdent(engine, c)).join(', ');
			const where = matchCondition(engine, match, params);
			const n = limit + 1;
			const sql = dialect === 'sqlserver' ? `select top (${n}) ${list} from ${qualifiedName(engine, schema, table)} where ${where}` : `select ${list} from ${qualifiedName(engine, schema, table)} where ${where} limit ${n}`;
			const bound: BoundStatement = { sql, values: params, types: params.map(() => 'text' as const), keys: [], nativeTypes: [] };
			const result = await session.query(sql, n, bound);
			return { columns: result.columns, rows: result.rows.slice(0, limit), more: result.rows.length > limit || result.truncated };
		},
	};
}
