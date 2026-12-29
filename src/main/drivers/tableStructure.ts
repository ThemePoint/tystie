import type { PlatformId } from '../../shared/platforms';
import { dialectOf } from '../../shared/platforms';
import { literal, qualifiedName, quoteIdent } from '../../shared/sqlNames';
import { designSupport, type FkAction, type StructureColumn, type StructureForeignKey, type StructureIndex, type StructureTrigger, type TableStructure, type TriggerEvent, type TriggerTiming } from '../../shared/tableDesign';
import type { DriverSession } from './types';
import { flag, text, type Row } from './catalog';
import { toNumber } from './types';

/**
 * What a table is now, for the structure editor (shared/tableDesign): columns with their defaults as
 * SQL, the primary key with its constraint name, and the indexes that are not a constraint's. Read
 * through the session's own query(), so it works for every route the session was opened on.
 */

const SEP = String.fromCharCode(31);

/** query() rows as objects with lower-case keys (Oracle answers in upper case). */
async function rows(session: DriverSession, sql: string): Promise<Row[]> {
	const result = await session.query(sql, 10_000);
	const names = result.columns.map(c => c.toLowerCase());
	return result.rows.map(r => Object.fromEntries(names.map((n, i) => [n, r[i]])));
}

const notTable = (): Error => new Error('Only tables can be edited (not views)');
const groupIndexes = (list: Row[], unique: (r: Row) => boolean, definition?: (r: Row) => string): StructureIndex[] => {
	const map = new Map<string, Row[]>();
	for (const r of list) map.set(text(r.name), [...(map.get(text(r.name)) ?? []), r]);
	return [...map.values()].map(g => {
		const sorted = [...g].sort((a, b) => toNumber(a.seq) - toNumber(b.seq));
		return { name: text(sorted[0].name), columns: sorted.map(r => text(r.col)).filter(Boolean), unique: unique(sorted[0]), ...(definition ? { definition: definition(sorted[0]) } : {}) };
	});
};
const keyOf = (list: Row[]): string[] => [...list].sort((a, b) => toNumber(a.seq) - toNumber(b.seq)).map(r => text(r.col));
const split = (value: unknown): string[] => (text(value) ? text(value).split(SEP) : []);
const ACTIONS: FkAction[] = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'];
/** `SET_NULL`, `set null` → `SET NULL`; anything unknown counts as the default. */
const action = (value: unknown): FkAction => ACTIONS.find(a => a === text(value).toUpperCase().replace(/_/g, ' ')) ?? 'NO ACTION';
/** Rows of `{ name, col, ref_col, seq, … }`, one per key column → keys (the rest from the first row). */
function groupKeys(list: Row[], rest: (r: Row) => Omit<StructureForeignKey, 'name' | 'columns' | 'refColumns'>): StructureForeignKey[] {
	const map = new Map<string, Row[]>();
	for (const r of list) map.set(text(r.name), [...(map.get(text(r.name)) ?? []), r]);
	return [...map.values()].map(g => {
		const sorted = [...g].sort((a, b) => toNumber(a.seq) - toNumber(b.seq));
		return { name: text(sorted[0].name), columns: sorted.map(r => text(r.col)), refColumns: sorted.map(r => text(r.ref_col)), ...rest(sorted[0]) };
	});
}
/** `(a > 0)` → `a > 0`: one pair of parentheses around the whole condition goes. */
function unwrap(expression: string): string {
	const e = expression.trim();
	if (!e.startsWith('(') || !e.endsWith(')')) return e;
	let depth = 0;
	for (let i = 0; i < e.length; i++) {
		depth += e[i] === '(' ? 1 : e[i] === ')' ? -1 : 0;
		if (depth === 0 && i < e.length - 1) return e;
	}
	return e.slice(1, -1).trim();
}
const eventsOf = (value: string): TriggerEvent[] => (['INSERT', 'UPDATE', 'DELETE'] as const).filter(e => new RegExp(`\\b${e}\\b`, 'i').test(value));

async function postgres(session: DriverSession, engine: PlatformId, schema: string, table: string): Promise<TableStructure> {
	const where = `n.nspname = ${literal('postgres', schema)} and c.relname = ${literal('postgres', table)}`;
	const from = `pg_class c join pg_namespace n on n.oid = c.relnamespace`;
	const kind = await rows(session, `select c.relkind::text as kind, obj_description(c.oid, 'pg_class') as comment from ${from} where ${where}`);
	if (!/^[rp]$/.test(text(kind[0]?.kind))) throw notTable();
	const [columns, key, indexes] = await Promise.all([
		rows(
			session,
			`select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, not a.attnotnull as nullable, pg_get_expr(d.adbin, d.adrelid) as dflt,
				coalesce(a.attidentity::text, '') <> '' as is_identity, coalesce(a.attidentity::text, '') = 'd' as by_default, coalesce(a.attgenerated::text, '') <> '' as is_generated, col_description(a.attrelid, a.attnum) as comment
			from pg_attribute a join ${from} on c.oid = a.attrelid left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
			where ${where} and a.attnum > 0 and not a.attisdropped order by a.attnum`,
		),
		rows(
			session,
			`select con.conname as name, a.attname as col, k.i as seq from pg_constraint con join ${from} on c.oid = con.conrelid
				cross join unnest(con.conkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.n
			where ${where} and con.contype = 'p'`,
		),
		rows(
			session,
			`select i.relname as name, ix.indisunique as uniq, pg_get_indexdef(ix.indexrelid) as def,
				array_to_string(array(select a.attname from unnest(ix.indkey::int2[]) with ordinality k(n, i) join pg_attribute a on a.attrelid = ix.indrelid and a.attnum = k.n order by k.i), chr(31)) as cols
			from pg_index ix join pg_class i on i.oid = ix.indexrelid join ${from} on c.oid = ix.indrelid
			where ${where} and not ix.indisprimary and not exists (select 1 from pg_constraint con where con.conindid = ix.indexrelid and con.conrelid = ix.indrelid)
			order by i.relname`,
		),
	]);
	// CockroachDB's hidden row id (a table without primary key) is not a column of the table's design.
	const visible = columns.filter(r => !(text(r.name) === 'rowid' && /unique_rowid\(\)/.test(text(r.dflt))));
	return {
		columns: visible.map(r => ({
			name: text(r.name),
			type: text(r.type),
			nullable: flag(r.nullable),
			default: flag(r.is_generated) ? null : r.dflt === null ? null : text(r.dflt),
			identity: flag(r.is_identity),
			generated: flag(r.is_generated),
			// A stored computed column keeps its expression where defaults are.
			...(flag(r.is_generated) ? { expression: unwrap(text(r.dflt)), stored: true } : {}),
			...(flag(r.by_default) ? { identityByDefault: true } : {}),
			...(text(r.comment) ? { comment: text(r.comment) } : {}),
		})),
		primaryKey: keyOf(key).filter(k => visible.some(c => text(c.name) === k)),
		primaryKeyName: key[0] ? text(key[0].name) : undefined,
		indexes: indexes.map(r => ({ name: text(r.name), columns: text(r.cols) ? text(r.cols).split(SEP) : [], unique: flag(r.uniq), definition: text(r.def) })),
		comment: text(kind[0]?.comment),
		...(await postgresExtras(session, engine, where, from)),
	};
}

const pgNames = (array: string, rel: string): string => `array_to_string(array(select a.attname from unnest(${array}) with ordinality k(n, i) join pg_attribute a on a.attrelid = ${rel} and a.attnum = k.n order by k.i), chr(31))`;
const PG_ACTIONS: Record<string, FkAction> = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' };

/** Foreign keys, checks, unique constraints and triggers, as far as the platform's design supports them. */
async function postgresExtras(session: DriverSession, engine: PlatformId, where: string, from: string): Promise<Partial<TableStructure>> {
	const support = designSupport(engine);
	const constraints = (type: string, more: string): Promise<Row[]> => rows(session, `select con.conname as name, ${more} from pg_constraint con join ${from} on c.oid = con.conrelid where ${where} and con.contype = '${type}' order by con.conname`);
	const [fks, checks, uniques, triggers, functions] = await Promise.all([
		support?.foreignKeys
			? rows(
					session,
					`select con.conname as name, con.confdeltype::text as del, con.confupdtype::text as upd, con.condeferrable as deferrable, con.condeferred as deferred,
						rn.nspname as ref_schema, rc.relname as ref_table, ${pgNames('con.conkey', 'con.conrelid')} as cols, ${pgNames('con.confkey', 'con.confrelid')} as ref_cols
					from pg_constraint con join ${from} on c.oid = con.conrelid join pg_class rc on rc.oid = con.confrelid join pg_namespace rn on rn.oid = rc.relnamespace
					where ${where} and con.contype = 'f' order by con.conname`,
				)
			: null,
		support?.checks ? constraints('c', 'pg_get_constraintdef(con.oid) as def') : null,
		support?.uniques ? constraints('u', `${pgNames('con.conkey', 'con.conrelid')} as cols`) : null,
		support?.triggers
			? rows(
					session,
					`select t.tgname as name, t.tgtype::int as type, t.tgenabled::text as enabled, pg_get_triggerdef(t.oid) as def, fn.nspname as fn_schema, p.proname as fn_name,
						p.prosrc as src, t.tgnargs as nargs, t.tgconstraint <> 0 as is_constraint, (t.tgoldtable is not null or t.tgnewtable is not null) as transition,
						array_to_string(array(select a.attname from unnest(t.tgattr::int2[]) k(n) join pg_attribute a on a.attrelid = t.tgrelid and a.attnum = k.n), chr(31)) as cols
					from pg_trigger t join ${from} on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid join pg_namespace fn on fn.oid = p.pronamespace
					where ${where} and not t.tgisinternal order by t.tgname`,
				)
			: null,
		support?.triggers
			? rows(
					session,
					`select n.nspname as schema, p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
					where p.prorettype = 'trigger'::regtype and p.pronargs = 0 and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\\_%' order by 1, 2 limit 500`,
				)
			: null,
	]);
	const result: Partial<TableStructure> = {};
	if (fks)
		result.foreignKeys = fks.map(r => ({
			name: text(r.name),
			columns: split(r.cols),
			refSchema: text(r.ref_schema),
			refTable: text(r.ref_table),
			refColumns: split(r.ref_cols),
			onDelete: PG_ACTIONS[text(r.del)] ?? 'NO ACTION',
			onUpdate: PG_ACTIONS[text(r.upd)] ?? 'NO ACTION',
			deferrable: !flag(r.deferrable) ? '' : flag(r.deferred) ? 'deferred' : 'immediate',
		}));
	if (checks)
		result.checks = checks.map(r => ({
			name: text(r.name),
			expression: unwrap(
				text(r.def)
					.replace(/^CHECK\s*/i, '')
					.replace(/\s+NOT VALID$/i, '')
					.replace(/\s+NO INHERIT$/i, ''),
			),
		}));
	if (uniques) result.uniques = uniques.map(r => ({ name: text(r.name), columns: split(r.cols) }));
	if (triggers)
		result.triggers = triggers.map((r): StructureTrigger => {
			// tgtype bits: 1 row, 2 before, 4 insert, 8 delete, 16 update, 32 truncate, 64 instead of.
			const type = toNumber(r.type);
			const def = text(r.def);
			const when = unwrap(/\sWHEN \(([\s\S]*)\) EXECUTE (?:FUNCTION|PROCEDURE) /.exec(def)?.[1] ?? '');
			return {
				name: text(r.name),
				timing: type & 64 ? 'INSTEAD OF' : type & 2 ? 'BEFORE' : 'AFTER',
				events: [...(type & 4 ? ['INSERT' as const] : []), ...(type & 16 ? ['UPDATE' as const] : []), ...(type & 8 ? ['DELETE' as const] : [])],
				updateOf: split(r.cols),
				forEachRow: (type & 1) !== 0,
				when,
				body: '',
				function: { schema: text(r.fn_schema), name: text(r.fn_name) },
				functionSource: text(r.src),
				enabled: text(r.enabled) !== 'D',
				definition: def,
				// Arguments, transition tables, constraint triggers and TRUNCATE are not in the form.
				editable: toNumber(r.nargs) === 0 && !flag(r.is_constraint) && !flag(r.transition) && (type & 32) === 0,
			};
		});
	if (functions) result.triggerFunctions = functions.map(r => ({ schema: text(r.schema), name: text(r.name) }));
	return result;
}

/** MySQL reports a literal default unquoted (`pending`), MariaDB as SQL (`'pending'`, `NULL` for none). */
function mysqlDefault(raw: unknown, extra: string, type: string, maria: boolean): string | null {
	if (raw === null || raw === undefined) return null;
	const value = text(raw);
	if (maria) return value === 'NULL' ? null : value;
	if (/DEFAULT_GENERATED/i.test(extra)) return /^(current_timestamp|now|localtime|localtimestamp)\b/i.test(value) ? value : `(${value})`;
	if (/^b'[01]*'$/.test(value)) return value;
	if (/^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real)\b/i.test(type) && /^-?\d+(\.\d+)?(e-?\d+)?$/i.test(value)) return value;
	return literal('mysql', value);
}

async function mysql(session: DriverSession, schema: string, table: string): Promise<TableStructure> {
	const where = `table_schema = ${literal('mysql', schema)} and table_name = ${literal('mysql', table)}`;
	const [kind, version, columns, indexes] = await Promise.all([
		rows(session, `select table_type as kind, table_collation as collation, engine, table_comment as comment from information_schema.tables where ${where}`),
		rows(session, 'select version() as v'),
		rows(
			session,
			`select column_name as name, column_type as type, is_nullable as nullable, column_default as dflt, extra, collation_name as collation, column_comment as comment, generation_expression as expr from information_schema.columns where ${where} order by ordinal_position`,
		),
		rows(session, `select index_name as name, non_unique, column_name as col, seq_in_index as seq from information_schema.statistics where ${where} order by index_name, seq_in_index`),
	]);
	if (!/base table/i.test(text(kind[0]?.kind))) throw notTable();
	const maria = /mariadb/i.test(text(version[0]?.v));
	const tableCollation = text(kind[0]?.collation);
	return {
		columns: columns.map(r => {
			const extra = text(r.extra);
			const keep = [/auto_increment/i.test(extra) ? 'AUTO_INCREMENT' : '', /on update ([\w()]+)/i.exec(extra)?.[1] ? `ON UPDATE ${/on update ([\w()]+)/i.exec(extra)![1]}` : ''].filter(Boolean).join(' ');
			const collation = text(r.collation);
			return {
				name: text(r.name),
				type: text(r.type),
				nullable: text(r.nullable) === 'YES',
				default: text(r.expr) !== '' ? null : mysqlDefault(r.dflt, extra, text(r.type), maria),
				identity: /auto_increment/i.test(extra),
				generated: text(r.expr) !== '',
				...(text(r.expr) !== '' ? { expression: text(r.expr), stored: /stored/i.test(extra) } : {}),
				...(keep ? { keep } : {}),
				...(text(r.comment) ? { comment: text(r.comment) } : {}),
				// Only a collation other than the table's: MODIFY COLUMN would otherwise switch it to the table's.
				...(collation && collation !== tableCollation ? { collation } : {}),
			} satisfies StructureColumn;
		}),
		primaryKey: keyOf(indexes.filter(r => text(r.name) === 'PRIMARY')),
		indexes: groupIndexes(
			indexes.filter(r => text(r.name) !== 'PRIMARY'),
			r => text(r.non_unique) === '0',
		),
		comment: text(kind[0]?.comment),
		// utf8mb4_0900_ai_ci → utf8mb4.
		options: { engine: text(kind[0]?.engine), charset: tableCollation.split('_')[0] ?? '', collation: tableCollation },
		...(await mysqlExtras(session, schema, table, maria)),
	};
}

async function mysqlExtras(session: DriverSession, schema: string, table: string, maria: boolean): Promise<Partial<TableStructure>> {
	const s = literal('mysql', schema);
	const tb = literal('mysql', table);
	const [fks, checks, triggers] = await Promise.all([
		rows(
			session,
			`select rc.constraint_name as name, rc.update_rule as upd, rc.delete_rule as del, k.column_name as col, k.referenced_table_schema as ref_schema, k.referenced_table_name as ref_table,
				k.referenced_column_name as ref_col, k.ordinal_position as seq
			from information_schema.referential_constraints rc join information_schema.key_column_usage k
				on k.constraint_schema = rc.constraint_schema and k.constraint_name = rc.constraint_name and k.table_name = rc.table_name
			where rc.constraint_schema = ${s} and rc.table_name = ${tb} order by rc.constraint_name, k.ordinal_position`,
		),
		// Older servers have no check_constraints (and ignore CHECK anyway). MariaDB's column checks (json_valid of JSON columns) belong to the column.
		rows(
			session,
			maria
				? `select constraint_name as name, check_clause as expr from information_schema.check_constraints where constraint_schema = ${s} and table_name = ${tb} and level = 'Table' order by constraint_name`
				: `select cc.constraint_name as name, cc.check_clause as expr from information_schema.table_constraints tc join information_schema.check_constraints cc
						on cc.constraint_schema = tc.constraint_schema and cc.constraint_name = tc.constraint_name
					where tc.table_schema = ${s} and tc.table_name = ${tb} and tc.constraint_type = 'CHECK' order by cc.constraint_name`,
		).catch((): Row[] => []),
		rows(
			session,
			`select trigger_name as name, action_timing as timing, event_manipulation as event, action_statement as body from information_schema.triggers
			where event_object_schema = ${s} and event_object_table = ${tb} order by action_order, trigger_name`,
		),
	]);
	return {
		foreignKeys: groupKeys(fks, r => ({ refSchema: text(r.ref_schema), refTable: text(r.ref_table), onDelete: action(r.del), onUpdate: action(r.upd) })),
		checks: checks.map(r => ({ name: text(r.name), expression: unwrap(text(r.expr)) })),
		triggers: triggers.map((r): StructureTrigger => {
			const timing = text(r.timing).toUpperCase() as TriggerTiming;
			const event = eventsOf(text(r.event));
			return {
				name: text(r.name),
				timing,
				events: event,
				updateOf: [],
				forEachRow: true,
				when: '',
				body: text(r.body),
				enabled: true,
				definition: `CREATE TRIGGER ${quoteIdent('mysql', text(r.name))} ${timing} ${event.join('')} ON ${qualifiedName('mysql', schema, table)} FOR EACH ROW\n${text(r.body)}`,
				editable: true,
			};
		}),
	};
}

async function sqlserver(session: DriverSession, schema: string, table: string): Promise<TableStructure> {
	const object = `object_id(${literal('sqlserver', qualifiedName('sqlserver', schema, table))})`;
	const kind = await rows(session, `select type as kind from sys.objects where object_id = ${object}`);
	if (text(kind[0]?.kind).trim() !== 'U') throw notTable();
	const type = `type_name(c.user_type_id) + case
		when type_name(c.user_type_id) in ('varchar', 'char', 'varbinary', 'binary') then '(' + case when c.max_length = -1 then 'max' else cast(c.max_length as varchar(10)) end + ')'
		when type_name(c.user_type_id) in ('nvarchar', 'nchar') then '(' + case when c.max_length = -1 then 'max' else cast(c.max_length / 2 as varchar(10)) end + ')'
		when type_name(c.user_type_id) in ('decimal', 'numeric') then '(' + cast(c.precision as varchar(5)) + ',' + cast(c.scale as varchar(5)) + ')'
		when type_name(c.user_type_id) in ('datetime2', 'time', 'datetimeoffset') then '(' + cast(c.scale as varchar(5)) + ')'
		else '' end`;
	const [columns, key, indexes] = await Promise.all([
		rows(
			session,
			`select c.name, ${type} as type, c.is_nullable as nullable, c.is_identity as is_identity, c.is_computed as is_generated, dc.name as dflt_name, dc.definition as dflt,
				cc.definition as expr, cc.is_persisted as persisted
			from sys.columns c left join sys.default_constraints dc on dc.parent_object_id = c.object_id and dc.parent_column_id = c.column_id
				left join sys.computed_columns cc on cc.object_id = c.object_id and cc.column_id = c.column_id
			where c.object_id = ${object} order by c.column_id`,
		),
		rows(
			session,
			`select kc.name, col.name as col, ic.key_ordinal as seq from sys.key_constraints kc
				join sys.index_columns ic on ic.object_id = kc.parent_object_id and ic.index_id = kc.unique_index_id
				join sys.columns col on col.object_id = ic.object_id and col.column_id = ic.column_id
			where kc.parent_object_id = ${object} and kc.type = 'PK'`,
		),
		rows(
			session,
			`select i.name, i.is_unique as uniq, col.name as col, ic.key_ordinal as seq from sys.indexes i
				join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
				join sys.columns col on col.object_id = ic.object_id and col.column_id = ic.column_id
			where i.object_id = ${object} and i.is_primary_key = 0 and i.is_unique_constraint = 0 and i.is_hypothetical = 0 and i.type > 0 and ic.is_included_column = 0`,
		),
	]);
	const [fks, checks, uniques, triggers, triggerEvents, described] = await Promise.all([
		rows(
			session,
			`select fk.name, fk.delete_referential_action_desc as del, fk.update_referential_action_desc as upd, schema_name(rt.schema_id) as ref_schema, rt.name as ref_table,
				pc.name as col, rc.name as ref_col, fkc.constraint_column_id as seq
			from sys.foreign_keys fk join sys.foreign_key_columns fkc on fkc.constraint_object_id = fk.object_id join sys.tables rt on rt.object_id = fk.referenced_object_id
				join sys.columns pc on pc.object_id = fkc.parent_object_id and pc.column_id = fkc.parent_column_id
				join sys.columns rc on rc.object_id = fkc.referenced_object_id and rc.column_id = fkc.referenced_column_id
			where fk.parent_object_id = ${object}`,
		),
		rows(session, `select name, definition as def from sys.check_constraints where parent_object_id = ${object} order by name`),
		rows(
			session,
			`select kc.name, col.name as col, ic.key_ordinal as seq from sys.key_constraints kc
				join sys.index_columns ic on ic.object_id = kc.parent_object_id and ic.index_id = kc.unique_index_id
				join sys.columns col on col.object_id = ic.object_id and col.column_id = ic.column_id
			where kc.parent_object_id = ${object} and kc.type = 'UQ'`,
		),
		rows(session, `select tr.name, tr.is_instead_of_trigger as instead, tr.is_disabled as disabled, object_definition(tr.object_id) as def from sys.triggers tr where tr.parent_id = ${object} order by tr.name`),
		rows(session, `select tr.name, te.type_desc as event from sys.triggers tr join sys.trigger_events te on te.object_id = tr.object_id where tr.parent_id = ${object}`),
		rows(
			session,
			`select coalesce(c.name, '') as col, cast(ep.value as nvarchar(4000)) as value from sys.extended_properties ep left join sys.columns c on c.object_id = ep.major_id and c.column_id = ep.minor_id
			where ep.class = 1 and ep.major_id = ${object} and ep.name = 'MS_Description'`,
		),
	]);
	/** Column name → comment; '' the table's. */
	const comments = new Map(described.map(r => [text(r.col), text(r.value)]));
	return {
		columns: columns.map(r => ({
			name: text(r.name),
			type: text(r.type),
			nullable: flag(r.nullable),
			default: r.dflt === null ? null : text(r.dflt),
			identity: flag(r.is_identity),
			generated: flag(r.is_generated),
			...(flag(r.is_generated) ? { expression: unwrap(text(r.expr)), stored: flag(r.persisted) } : {}),
			...(r.dflt_name ? { defaultConstraint: text(r.dflt_name) } : {}),
			...(comments.has(text(r.name)) ? { comment: comments.get(text(r.name)) } : {}),
		})),
		primaryKey: keyOf(key),
		primaryKeyName: key[0] ? text(key[0].name) : undefined,
		indexes: groupIndexes(indexes, r => flag(r.uniq)),
		comment: comments.get('') ?? '',
		foreignKeys: groupKeys(fks, r => ({ refSchema: text(r.ref_schema), refTable: text(r.ref_table), onDelete: action(r.del), onUpdate: action(r.upd) })),
		checks: checks.map(r => ({ name: text(r.name), expression: unwrap(text(r.def)) })),
		uniques: groupIndexes(uniques, () => true).map(u => ({ name: u.name, columns: u.columns })),
		triggers: triggers.map((r): StructureTrigger => {
			const def = text(r.def);
			const events = eventsOf(
				triggerEvents
					.filter(e => text(e.name) === text(r.name))
					.map(e => text(e.event))
					.join(' '),
			);
			// Everything after `AFTER INSERT, UPDATE AS`; NOT FOR REPLICATION and encrypted triggers stay as they are.
			const head = /\b(?:FOR|AFTER|INSTEAD\s+OF)\s+(?:INSERT|UPDATE|DELETE)(?:\s*,\s*(?:INSERT|UPDATE|DELETE))*\s+(?:WITH\s+APPEND\s+)?(NOT\s+FOR\s+REPLICATION\s+)?AS\b[ \t]*\r?\n?/i.exec(def);
			return {
				name: text(r.name),
				timing: flag(r.instead) ? 'INSTEAD OF' : 'AFTER',
				events,
				updateOf: [],
				forEachRow: false,
				when: '',
				body: head ? def.slice(head.index + head[0].length).replace(/\s+$/, '') : '',
				enabled: !flag(r.disabled),
				definition: def,
				editable: !!head && !head[1],
			};
		}),
	};
}

async function sqlite(session: DriverSession, table: string): Promise<TableStructure> {
	const name = literal('sqlite', table);
	const kind = await rows(session, `select type as kind from sqlite_schema where name = ${name}`);
	if (text(kind[0]?.kind) !== 'table') throw notTable();
	const [columns, indexes, fks, triggers] = await Promise.all([
		rows(session, `select name, type, "notnull" as nn, dflt_value as dflt, pk, hidden from pragma_table_xinfo(${name}) order by cid`),
		rows(
			session,
			`select il.name, il."unique" as uniq, ii.name as col, ii.seqno as seq, (select s.sql from sqlite_schema s where s.type = 'index' and s.name = il.name) as def
			from pragma_index_list(${name}) il join pragma_index_info(il.name) ii where il.origin = 'c' order by il.name, ii.seqno`,
		),
		rows(session, `select id, seq, "table" as ref_table, "from" as col, "to" as ref_col, on_update as upd, on_delete as del from pragma_foreign_key_list(${name}) order by id, seq`),
		rows(session, `select name, sql from sqlite_schema where type = 'trigger' and tbl_name = ${name} order by name`),
	]);
	const keyColumns = columns
		.filter(r => toNumber(r.pk) > 0)
		.sort((a, b) => toNumber(a.pk) - toNumber(b.pk))
		.map(r => text(r.name));
	return {
		columns: columns.map(r => ({ name: text(r.name), type: text(r.type), nullable: !flag(r.nn), default: r.dflt === null ? null : text(r.dflt), generated: ['2', '3'].includes(text(r.hidden)) })),
		primaryKey: keyColumns,
		indexes: groupIndexes(
			indexes,
			r => flag(r.uniq),
			r => text(r.def),
		),
		// SQLite does not name foreign keys; they are shown, not changed (that needs a new table).
		foreignKeys: await Promise.all(
			groupKeys(
				fks.map(r => ({ ...r, name: `#${toNumber(r.id) + 1}` })),
				r => ({ refSchema: '', refTable: text(r.ref_table), onDelete: action(r.del), onUpdate: action(r.upd) }),
			).map(async k => {
				if (k.refColumns.every(Boolean)) return k;
				// Without target columns the key points at the target's primary key.
				const pk = await rows(session, `select name from pragma_table_info(${literal('sqlite', k.refTable)}) where pk > 0 order by pk`);
				return { ...k, refColumns: pk.length === k.columns.length ? pk.map(r => text(r.name)) : k.columns };
			}),
		),
		triggers: triggers.map(r => sqliteTrigger(text(r.name), text(r.sql))),
	};
}

const SQLITE_NAME = String.raw`(?:"(?:[^"]|"")*"|\`(?:[^\`]|\`\`)*\`|\[[^\]]*\]|[^\s.(]+)`;
const SQLITE_TRIGGER = new RegExp(
	String.raw`^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:${SQLITE_NAME}\s*\.\s*)?${SQLITE_NAME}\s+(BEFORE|AFTER|INSTEAD\s+OF)?\s*(DELETE|INSERT|UPDATE)(?:\s+OF\s+([\s\S]+?))?\s+ON\s+(?:${SQLITE_NAME}\s*\.\s*)?${SQLITE_NAME}\s+(FOR\s+EACH\s+ROW\s+)?(?:WHEN\s+([\s\S]+?)\s+)?(BEGIN\b[\s\S]*\bEND)\s*;?\s*$`,
	'i',
);
const unquote = (name: string): string => {
	const n = name.trim();
	if (/^".*"$/.test(n)) return n.slice(1, -1).replace(/""/g, '"');
	if (/^`.*`$/.test(n)) return n.slice(1, -1).replace(/``/g, '`');
	if (/^\[.*\]$/.test(n)) return n.slice(1, -1);
	return n;
};

/** SQLite keeps only the CREATE TRIGGER text: its parts are read back from it (not editable when that fails). */
function sqliteTrigger(name: string, sql: string): StructureTrigger {
	const m = SQLITE_TRIGGER.exec(sql);
	const base = { name, updateOf: [], forEachRow: true, when: '', enabled: true, definition: sql };
	if (!m) return { ...base, timing: 'BEFORE', events: eventsOf(sql.split(/\bON\b/i)[0] ?? ''), body: '', editable: false };
	const when = (m[5] ?? '').trim();
	return {
		...base,
		timing: (m[1] ? m[1].toUpperCase().replace(/\s+/g, ' ') : 'BEFORE') as TriggerTiming,
		events: [m[2].toUpperCase() as TriggerEvent],
		updateOf: m[3] ? m[3].split(',').map(unquote) : [],
		when: unwrap(when),
		body: m[6],
		editable: true,
	};
}

async function duckdb(session: DriverSession, schema: string, table: string): Promise<TableStructure> {
	const where = `database_name = current_database() and schema_name = ${literal('duckdb', schema)} and table_name = ${literal('duckdb', table)}`;
	const kind = await rows(session, `select count(*) as n from duckdb_tables() where ${where}`);
	if (toNumber(kind[0]?.n) === 0) throw notTable();
	const [columns, key, indexes] = await Promise.all([
		rows(session, `select column_name as name, data_type as type, is_nullable as nullable, column_default as dflt from duckdb_columns() where ${where} order by column_index`),
		rows(session, `select unnest(constraint_column_names) as col from duckdb_constraints() where ${where} and constraint_type = 'PRIMARY KEY'`),
		rows(session, `select index_name as name, is_unique as uniq, expressions, sql as def from duckdb_indexes() where ${where} order by index_name`),
	]);
	return {
		columns: columns.map(r => ({ name: text(r.name), type: text(r.type), nullable: flag(r.nullable), default: r.dflt === null ? null : text(r.dflt) })),
		primaryKey: key.map(r => text(r.col)),
		indexes: indexes.map(r => ({
			name: text(r.name),
			// `[a, "b c"]`: plain column names only; expressions are left out.
			columns: text(r.expressions)
				.replace(/^\[|\]$/g, '')
				.split(/,\s*/)
				.map(s =>
					s
						.trim()
						.replace(/^'(.*)'$/, '$1')
						.replace(/^"(.*)"$/, '$1'),
				)
				.filter(s => s && columns.some(c => text(c.name) === s)),
			unique: flag(r.uniq),
			definition: text(r.def),
		})),
	};
}

async function oracle(session: DriverSession, schema: string, table: string): Promise<TableStructure> {
	const owner = literal('oracle', schema);
	const name = literal('oracle', table);
	const kind = await rows(session, `select count(*) as n from all_tables where owner = ${owner} and table_name = ${name}`);
	if (toNumber(kind[0]?.n) === 0) throw notTable();
	const extras = await oracleExtras(session, owner, name, schema);
	const [columns, key, indexes] = await Promise.all([
		rows(
			session,
			`select column_name as name, data_type, data_length, char_length, char_used, data_precision, data_scale, nullable, data_default as dflt, identity_column, virtual_column
			from all_tab_cols where owner = ${owner} and table_name = ${name} and hidden_column = 'NO' order by column_id`,
		),
		rows(
			session,
			`select c.constraint_name as name, k.column_name as col, k.position as seq from all_constraints c join all_cons_columns k on k.owner = c.owner and k.constraint_name = c.constraint_name
			where c.owner = ${owner} and c.table_name = ${name} and c.constraint_type = 'P'`,
		),
		rows(
			session,
			`select i.index_name as name, i.uniqueness, ic.column_name as col, ic.column_position as seq, i.index_type from all_indexes i
				join all_ind_columns ic on ic.index_owner = i.owner and ic.index_name = i.index_name
			where i.table_owner = ${owner} and i.table_name = ${name} and i.owner = i.table_owner and i.index_type not in ('LOB', 'IOT - TOP')
				and not exists (select 1 from all_constraints c where c.owner = i.table_owner and c.index_name = i.index_name and c.constraint_type in ('P', 'U'))`,
		),
	]);
	const typeOf = (r: Row): string => {
		const type = text(r.data_type);
		if (/^(N?VARCHAR2|N?CHAR)$/.test(type)) return `${type}(${toNumber(r.char_length) || toNumber(r.data_length)}${text(r.char_used) === 'C' && !type.startsWith('N') ? ' CHAR' : ''})`;
		if (type === 'RAW') return `RAW(${toNumber(r.data_length)})`;
		if (type === 'NUMBER' && text(r.data_precision)) return toNumber(r.data_scale) ? `NUMBER(${toNumber(r.data_precision)},${toNumber(r.data_scale)})` : `NUMBER(${toNumber(r.data_precision)})`;
		if (type === 'NUMBER' && text(r.data_scale) === '0') return 'INTEGER';
		return type;
	};
	return {
		columns: columns.map(r => {
			const identity = text(r.identity_column) === 'YES';
			const dflt = text(r.dflt).trim();
			const comment = extras.comments.get(text(r.name));
			const virtual = text(r.virtual_column) === 'YES';
			return {
				name: text(r.name),
				type: typeOf(r),
				nullable: text(r.nullable) === 'Y',
				default: identity || virtual || !dflt || dflt.toUpperCase() === 'NULL' ? null : dflt,
				identity,
				generated: virtual,
				...(virtual ? { expression: dflt, stored: false } : {}),
				...(comment ? { comment } : {}),
			};
		}),
		primaryKey: keyOf(key),
		primaryKeyName: key[0] ? text(key[0].name) : undefined,
		// Function-based indexes list hidden SYS_NC… columns: shown by name only.
		indexes: groupIndexes(
			indexes.map(r => (/^SYS_NC/.test(text(r.col)) ? { ...r, col: '' } : r)),
			r => text(r.uniqueness) === 'UNIQUE',
			r => text(r.index_type),
		),
		comment: extras.comments.get('') ?? '',
		foreignKeys: extras.foreignKeys,
		checks: extras.checks,
		uniques: extras.uniques,
		triggers: extras.triggers,
	};
}

async function oracleExtras(session: DriverSession, owner: string, name: string, schema: string) {
	const [fks, checks, uniques, triggers, triggerColumns, tableComment, columnComments] = await Promise.all([
		rows(
			session,
			`select c.constraint_name as name, c.delete_rule as del, rc.owner as ref_schema, rc.table_name as ref_table, k.column_name as col, rk.column_name as ref_col, k.position as seq
			from all_constraints c join all_constraints rc on rc.owner = c.r_owner and rc.constraint_name = c.r_constraint_name
				join all_cons_columns k on k.owner = c.owner and k.constraint_name = c.constraint_name
				join all_cons_columns rk on rk.owner = rc.owner and rk.constraint_name = rc.constraint_name and rk.position = k.position
			where c.owner = ${owner} and c.table_name = ${name} and c.constraint_type = 'R'`,
		),
		rows(session, `select constraint_name as name, search_condition as expr, generated from all_constraints where owner = ${owner} and table_name = ${name} and constraint_type = 'C' order by constraint_name`),
		rows(
			session,
			`select c.constraint_name as name, k.column_name as col, k.position as seq from all_constraints c join all_cons_columns k on k.owner = c.owner and k.constraint_name = c.constraint_name
			where c.owner = ${owner} and c.table_name = ${name} and c.constraint_type = 'U'`,
		),
		rows(
			session,
			`select owner, trigger_name as name, trigger_type as type, triggering_event as event, when_clause as cond, trigger_body as body, status, referencing_names as refs, description
			from all_triggers where table_owner = ${owner} and table_name = ${name} and base_object_type = 'TABLE' order by trigger_name`,
		),
		rows(session, `select trigger_name as name, column_name as col from all_trigger_cols where table_owner = ${owner} and table_name = ${name} and column_list = 'YES'`),
		rows(session, `select comments from all_tab_comments where owner = ${owner} and table_name = ${name}`),
		rows(session, `select column_name as col, comments from all_col_comments where owner = ${owner} and table_name = ${name} and comments is not null`),
	]);
	const comments = new Map<string, string>([['', text(tableComment[0]?.comments)], ...columnComments.map((r): [string, string] => [text(r.col), text(r.comments)])]);
	return {
		comments,
		foreignKeys: groupKeys(fks, r => ({ refSchema: text(r.ref_schema), refTable: text(r.ref_table), onDelete: action(r.del), onUpdate: 'NO ACTION' })),
		// NOT NULL columns are check constraints in Oracle; they belong to the column.
		checks: checks.filter(r => !(text(r.generated) === 'GENERATED NAME' && /^"[^"]+" IS NOT NULL$/i.test(text(r.expr).trim()))).map(r => ({ name: text(r.name), expression: text(r.expr).trim() })),
		uniques: groupIndexes(uniques, () => true).map(u => ({ name: u.name, columns: u.columns })),
		triggers: triggers.map((r): StructureTrigger => {
			const type = text(r.type).toUpperCase();
			const timing: TriggerTiming = type.startsWith('BEFORE') ? 'BEFORE' : type.startsWith('INSTEAD') ? 'INSTEAD OF' : 'AFTER';
			const plain = text(r.owner) === schema && /^(BEFORE|AFTER) (EACH ROW|STATEMENT)$/.test(type) && /^REFERENCING NEW AS NEW OLD AS OLD/i.test(text(r.refs).trim());
			const body = text(r.body).replace(/\s+$/, '');
			return {
				name: text(r.name),
				timing,
				events: eventsOf(text(r.event)),
				updateOf: triggerColumns.filter(c => text(c.name) === text(r.name)).map(c => text(c.col)),
				forEachRow: type.endsWith('EACH ROW'),
				when: text(r.cond).trim(),
				body,
				enabled: text(r.status) === 'ENABLED',
				definition: `CREATE TRIGGER ${text(r.description).trim()}${text(r.cond).trim() ? `\nWHEN (${text(r.cond).trim()})` : ''}\n${body}`,
				// Compound triggers, other REFERENCING names and triggers of other schemas are left as they are.
				editable: plain,
			};
		}),
	};
}

/** The table's structure as shared/tableDesign compares it. */
export function readStructure(session: DriverSession, engine: PlatformId, schema: string, table: string): Promise<TableStructure> {
	switch (dialectOf(engine)) {
		case 'postgres':
			return postgres(session, engine, schema, table);
		case 'mysql':
			return mysql(session, schema, table);
		case 'sqlserver':
			return sqlserver(session, schema, table);
		case 'sqlite':
			return sqlite(session, table);
		case 'duckdb':
			return duckdb(session, schema, table);
		case 'oracle':
			return oracle(session, schema, table);
		default:
			throw new Error('Tables of this database can not be edited here');
	}
}
