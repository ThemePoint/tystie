import type { ForeignKeyRef, TableConstraint, TableDetails, TableIndex, TableTrigger } from '../../shared/ipc';
import { toNumber } from './types';
import type { Row, Run } from './catalog';

/**
 * Structure of one table for the "Structure" view and for following foreign keys: keys in both
 * directions, indexes, constraints, triggers and a CREATE statement. Same `run(sql)` contract as the
 * catalog, so the Cloud SQL Data API works too.
 */

const SEP = String.fromCharCode(31);
const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));
const flag = (value: unknown): boolean => value === true || value === 1 || /^(1|t|true|yes)$/i.test(text(value));
const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`;
const mysqlLiteral = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
const dq = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const bt = (name: string): string => `\`${name.replace(/`/g, '``')}\``;
const br = (name: string): string => `[${name.replace(/]/g, ']]')}]`;
const list = (names: string[], quote: (n: string) => string): string => names.map(quote).join(', ');

/** Rows of `{ name, other_schema, other_table, column, other_column, seq }`, one per key column → keys. */
function toKeys(rows: Row[]): ForeignKeyRef[] {
	const map = new Map<string, Row[]>();
	for (const r of rows) {
		const key = `${text(r.other_schema)}${SEP}${text(r.other_table)}${SEP}${text(r.name)}`;
		map.set(key, [...(map.get(key) ?? []), r]);
	}
	return [...map.values()].map(group => {
		const sorted = [...group].sort((a, b) => toNumber(a.seq) - toNumber(b.seq));
		return { name: text(sorted[0].name), schema: text(sorted[0].other_schema), table: text(sorted[0].other_table), columns: sorted.map(r => text(r.column)), otherColumns: sorted.map(r => text(r.other_column)) };
	});
}

/** Rows of `{ name, column, seq, unique, primary, definition? }` → indexes. */
function toIndexes(rows: Row[]): TableIndex[] {
	const map = new Map<string, Row[]>();
	for (const r of rows) map.set(text(r.name), [...(map.get(text(r.name)) ?? []), r]);
	return [...map.values()].map(group => {
		const sorted = [...group].sort((a, b) => toNumber(a.seq) - toNumber(b.seq));
		const first = sorted[0];
		return { name: text(first.name), columns: sorted.map(r => text(r.column)).filter(c => c), unique: flag(first.unique), primary: flag(first.primary), ...(first.definition ? { definition: text(first.definition) } : {}) };
	});
}

/** Pairs with the same name, without repeating rows (a join can return one row per column). */
const distinctBy = <T>(items: T[], key: (item: T) => string): T[] => [...new Map(items.map(i => [key(i), i])).values()];

/** Constraints that follow from keys and indexes, for platforms without a constraint definition function. */
function derivedConstraints(indexes: TableIndex[], foreignKeys: ForeignKeyRef[], quote: (n: string) => string): TableConstraint[] {
	return [
		...indexes.filter(i => i.primary).map(i => ({ name: i.name, type: 'primary' as const, definition: `PRIMARY KEY (${list(i.columns, quote)})` })),
		...indexes.filter(i => i.unique && !i.primary).map(i => ({ name: i.name, type: 'unique' as const, definition: `UNIQUE (${list(i.columns, quote)})` })),
		...foreignKeys.map(k => ({ name: k.name, type: 'foreign' as const, definition: `FOREIGN KEY (${list(k.columns, quote)}) REFERENCES ${quote(k.table)} (${list(k.otherColumns, quote)})` })),
	];
}

// ---------------------------------------------------------------- PostgreSQL

const pgColumns = (keys: string, rel: string): string => `array_to_string(array(select a.attname from unnest(c.${keys}) with ordinality k(n, i) join pg_attribute a on a.attrelid = c.${rel} and a.attnum = k.n order by k.i), chr(31))`;

export async function postgresDetails(run: Run, schema: string, table: string, flavor: 'postgres' | 'cockroach' = 'postgres'): Promise<TableDetails> {
	const rel = `(select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = ${literal(schema)} and c.relname = ${literal(table)})`;
	const [kind, outgoing, incoming, indexes, constraints, triggers, columns] = await Promise.all([
		run(`select relkind as kind, pg_get_viewdef(oid, true) as view from pg_class where oid = ${rel}`),
		run(`select c.conname as name, tn.nspname as other_schema, tc.relname as other_table, ${pgColumns('conkey', 'conrelid')} as columns, ${pgColumns('confkey', 'confrelid')} as other_columns
			from pg_constraint c join pg_class tc on tc.oid = c.confrelid join pg_namespace tn on tn.oid = tc.relnamespace where c.contype = 'f' and c.conrelid = ${rel}`),
		run(`select c.conname as name, sn.nspname as other_schema, sc.relname as other_table, ${pgColumns('confkey', 'confrelid')} as columns, ${pgColumns('conkey', 'conrelid')} as other_columns
			from pg_constraint c join pg_class sc on sc.oid = c.conrelid join pg_namespace sn on sn.oid = sc.relnamespace where c.contype = 'f' and c.confrelid = ${rel}`),
		run(`select i.relname as name, x.indisunique as "unique", x.indisprimary as "primary", pg_get_indexdef(x.indexrelid) as definition,
				exists (select 1 from pg_constraint k where k.conindid = x.indexrelid) as backs_constraint,
				array_to_string(array(select a.attname from unnest(x.indkey) with ordinality k(n, i) join pg_attribute a on a.attrelid = x.indrelid and a.attnum = k.n order by k.i), chr(31)) as columns
			from pg_index x join pg_class i on i.oid = x.indexrelid where x.indrelid = ${rel} order by x.indisprimary desc, i.relname`),
		run(`select conname as name, contype as type, pg_get_constraintdef(oid) as definition from pg_constraint where conrelid = ${rel} order by contype, conname`),
		flavor === 'cockroach' ? Promise.resolve([] as Row[]) : run(`select tgname as name, pg_get_triggerdef(oid) as definition from pg_trigger where tgrelid = ${rel} and not tgisinternal order by tgname`),
		run(`select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as not_null, pg_get_expr(d.adbin, d.adrelid) as "default", a.attidentity as identity, a.attgenerated as generated
			from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum where a.attrelid = ${rel} and a.attnum > 0 and not a.attisdropped order by a.attnum`),
	]);
	const keys = (rows: Row[]): ForeignKeyRef[] => rows.map(r => ({ name: text(r.name), schema: text(r.other_schema), table: text(r.other_table), columns: text(r.columns).split(SEP), otherColumns: text(r.other_columns).split(SEP) }));
	const indexList: TableIndex[] = indexes.map(r => ({
		name: text(r.name),
		columns: text(r.columns)
			.split(SEP)
			.filter(c => c),
		unique: flag(r.unique),
		primary: flag(r.primary),
		definition: text(r.definition),
	}));
	const types: Record<string, TableConstraint['type']> = { p: 'primary', u: 'unique', f: 'foreign', c: 'check', x: 'check' };
	const constraintList: TableConstraint[] = constraints.map(r => ({ name: text(r.name), type: types[text(r.type)] ?? 'check', definition: text(r.definition) }));
	const triggerList: TableTrigger[] = triggers.map(r => ({ name: text(r.name), definition: text(r.definition) }));
	const name = `${dq(schema)}.${dq(table)}`;

	let ddl: string;
	if (/^[vm]$/.test(text(kind[0]?.kind))) {
		ddl = `CREATE ${text(kind[0]?.kind) === 'm' ? 'MATERIALIZED VIEW' : 'VIEW'} ${name} AS\n${text(kind[0]?.view).trim()}`;
	} else {
		const lines = columns.map(c => {
			const identity = text(c.identity) === 'a' ? ' GENERATED ALWAYS AS IDENTITY' : text(c.identity) === 'd' ? ' GENERATED BY DEFAULT AS IDENTITY' : '';
			const generated = text(c.generated) === 's' ? ` GENERATED ALWAYS AS (${text(c.default)}) STORED` : '';
			const fallback = !identity && !generated && c.default ? ` DEFAULT ${text(c.default)}` : '';
			return `\t${dq(text(c.name))} ${text(c.type)}${identity}${generated}${fallback}${flag(c.not_null) ? ' NOT NULL' : ''}`;
		});
		lines.push(...constraintList.map(c => `\tCONSTRAINT ${dq(c.name)} ${c.definition}`));
		const extra = indexes.filter(r => !flag(r.backs_constraint)).map(r => `${text(r.definition)};`);
		ddl = [`CREATE TABLE ${name} (\n${lines.join(',\n')}\n);`, ...extra, ...triggerList.map(t => `${t.definition};`)].join('\n\n');
	}
	return { foreignKeys: keys(outgoing), referencedBy: keys(incoming), indexes: indexList, constraints: constraintList, triggers: triggerList, ddl };
}

// ---------------------------------------------------------------- MySQL / MariaDB

export async function mysqlDetails(run: Run, schema: string, table: string): Promise<TableDetails> {
	const s = mysqlLiteral(schema);
	const t = mysqlLiteral(table);
	const [outgoing, incoming, indexes, triggers, create, checks] = await Promise.all([
		run(`select constraint_name as name, referenced_table_schema as other_schema, referenced_table_name as other_table, column_name as \`column\`, referenced_column_name as other_column, ordinal_position as seq
			from information_schema.key_column_usage where table_schema = ${s} and table_name = ${t} and referenced_table_name is not null`),
		run(`select constraint_name as name, table_schema as other_schema, table_name as other_table, referenced_column_name as \`column\`, column_name as other_column, ordinal_position as seq
			from information_schema.key_column_usage where referenced_table_schema = ${s} and referenced_table_name = ${t}`),
		run(`select index_name as name, column_name as \`column\`, seq_in_index as seq, non_unique = 0 as \`unique\`, index_name = 'PRIMARY' as \`primary\`
			from information_schema.statistics where table_schema = ${s} and table_name = ${t}`),
		run(`select trigger_name as name, action_timing as timing, event_manipulation as events, action_statement as definition
			from information_schema.triggers where event_object_schema = ${s} and event_object_table = ${t} order by trigger_name`),
		run(`show create table ${bt(schema)}.${bt(table)}`),
		// CHECK constraints are listed from MySQL 8.0.16 / MariaDB 10.2 on.
		run(`select tc.constraint_name as name, cc.check_clause as definition from information_schema.table_constraints tc
			join information_schema.check_constraints cc on cc.constraint_schema = tc.constraint_schema and cc.constraint_name = tc.constraint_name
			where tc.table_schema = ${s} and tc.table_name = ${t} and tc.constraint_type = 'CHECK'`).catch(() => []),
	]);
	const foreignKeys = toKeys(outgoing);
	const indexList = toIndexes(indexes).sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
	const row = create[0] ?? {};
	const ddl = text(row['Create Table'] ?? row['Create View'] ?? Object.values(row)[1]);
	const triggerList = triggers.map(r => ({
		name: text(r.name),
		timing: text(r.timing),
		events: text(r.events),
		definition: `CREATE TRIGGER ${bt(text(r.name))} ${text(r.timing)} ${text(r.events)} ON ${bt(table)} FOR EACH ROW ${text(r.definition)}`,
	}));
	return {
		foreignKeys,
		referencedBy: toKeys(incoming),
		indexes: indexList,
		constraints: [...derivedConstraints(indexList, foreignKeys, bt), ...checks.map(r => ({ name: text(r.name), type: 'check' as const, definition: `CHECK (${text(r.definition)})` }))],
		triggers: triggerList,
		ddl: [ddl ? `${ddl};` : '', ...triggerList.map(tr => `${tr.definition};`)].filter(Boolean).join('\n\n'),
	};
}

// ---------------------------------------------------------------- SQL Server

/** Type with its length / precision, as in a CREATE TABLE. */
function mssqlType(r: Row): string {
	const type = text(r.type);
	const length = toNumber(r.max_length);
	if (/^(n?varchar|n?char|varbinary|binary)$/i.test(type)) return `${type}(${length === -1 ? 'max' : /^n/i.test(type) ? length / 2 : length})`;
	if (/^(decimal|numeric)$/i.test(type)) return `${type}(${toNumber(r.precision)}, ${toNumber(r.scale)})`;
	if (/^(datetime2|datetimeoffset|time)$/i.test(type)) return `${type}(${toNumber(r.scale)})`;
	return type;
}

export async function sqlServerDetails(run: Run, schema: string, table: string): Promise<TableDetails> {
	const object = `object_id(${literal(`${br(schema)}.${br(table)}`)})`;
	const [kind, outgoing, incoming, indexes, checks, triggers, columns] = await Promise.all([
		run(`select type as kind, object_definition(object_id) as definition from sys.objects where object_id = ${object}`),
		run(`select fk.name, object_schema_name(fk.referenced_object_id) as other_schema, object_name(fk.referenced_object_id) as other_table,
				col_name(fkc.parent_object_id, fkc.parent_column_id) as [column], col_name(fkc.referenced_object_id, fkc.referenced_column_id) as other_column, fkc.constraint_column_id as seq
			from sys.foreign_keys fk join sys.foreign_key_columns fkc on fkc.constraint_object_id = fk.object_id where fk.parent_object_id = ${object}`),
		run(`select fk.name, object_schema_name(fk.parent_object_id) as other_schema, object_name(fk.parent_object_id) as other_table,
				col_name(fkc.referenced_object_id, fkc.referenced_column_id) as [column], col_name(fkc.parent_object_id, fkc.parent_column_id) as other_column, fkc.constraint_column_id as seq
			from sys.foreign_keys fk join sys.foreign_key_columns fkc on fkc.constraint_object_id = fk.object_id where fk.referenced_object_id = ${object}`),
		run(`select i.name, c.name as [column], ic.key_ordinal as seq, i.is_unique as [unique], i.is_primary_key as [primary], i.is_unique_constraint as unique_constraint, i.type_desc as type
			from sys.indexes i join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id and ic.is_included_column = 0
			join sys.columns c on c.object_id = ic.object_id and c.column_id = ic.column_id where i.object_id = ${object} and i.type > 0`),
		run(`select name, definition from sys.check_constraints where parent_object_id = ${object} order by name`),
		run(`select name, object_definition(object_id) as definition from sys.triggers where parent_id = ${object} order by name`),
		run(`select c.name, type_name(c.user_type_id) as type, c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity, cc.definition as computed, dc.definition as [default]
			from sys.columns c left join sys.computed_columns cc on cc.object_id = c.object_id and cc.column_id = c.column_id
			left join sys.default_constraints dc on dc.object_id = c.default_object_id where c.object_id = ${object} order by c.column_id`),
	]);
	const foreignKeys = toKeys(outgoing);
	const indexList = toIndexes(indexes).sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
	const constraintList = [...derivedConstraints(indexList, foreignKeys, br), ...checks.map(r => ({ name: text(r.name), type: 'check' as const, definition: `CHECK ${text(r.definition)}` }))];
	const triggerList = triggers.map(r => ({ name: text(r.name), definition: text(r.definition).trim() }));
	const name = `${br(schema)}.${br(table)}`;
	let ddl: string;
	if (text(kind[0]?.kind).trim() === 'V') ddl = text(kind[0]?.definition).trim();
	else {
		const lines = columns.map(c =>
			c.computed ? `\t${br(text(c.name))} AS ${text(c.computed)}` : `\t${br(text(c.name))} ${mssqlType(c)}${flag(c.is_identity) ? ' IDENTITY' : ''}${c.default ? ` DEFAULT ${text(c.default)}` : ''}${flag(c.is_nullable) ? ' NULL' : ' NOT NULL'}`,
		);
		lines.push(...constraintList.map(c => `\tCONSTRAINT ${br(c.name)} ${c.definition}`));
		const constraintNames = new Set(constraintList.map(c => c.name));
		const extra = distinctBy(indexes, r => text(r.name))
			.filter(r => !constraintNames.has(text(r.name)))
			.map(r => {
				const index = indexList.find(i => i.name === text(r.name));
				return `CREATE ${index?.unique ? 'UNIQUE ' : ''}${/NONCLUSTERED/i.test(text(r.type)) ? 'NONCLUSTERED' : 'CLUSTERED'} INDEX ${br(text(r.name))} ON ${name} (${list(index?.columns ?? [], br)});`;
			});
		ddl = [`CREATE TABLE ${name} (\n${lines.join(',\n')}\n);`, ...extra].join('\n\n');
	}
	return { foreignKeys, referencedBy: toKeys(incoming), indexes: indexList, constraints: constraintList, triggers: triggerList, ddl: [ddl, ...triggerList.map(t => t.definition)].join('\n\nGO\n\n') };
}

// ---------------------------------------------------------------- SQLite

export async function sqliteDetails(run: Run, table: string): Promise<TableDetails> {
	const t = literal(table);
	const [own, outgoing, incoming, indexList, indexColumns, triggers] = await Promise.all([
		run(`select sql from sqlite_schema where name = ${t}`),
		run(`select 'fk_' || ${t} || '_' || id as name, 'main' as other_schema, "table" as other_table, "from" as "column", "to" as other_column, seq from pragma_foreign_key_list(${t})`),
		run(`select 'fk_' || m.name || '_' || f.id as name, 'main' as other_schema, m.name as other_table, f."to" as "column", f."from" as other_column, f.seq
			from sqlite_schema m join pragma_foreign_key_list(m.name) f where m.type = 'table' and lower(f."table") = lower(${t})`),
		run(`select l.name, l."unique", l.origin = 'pk' as "primary", m.sql as definition from pragma_index_list(${t}) l left join sqlite_schema m on m.type = 'index' and m.name = l.name`),
		run(`select l.name, i.name as "column", i.seqno as seq from pragma_index_list(${t}) l join pragma_index_info(l.name) i`),
		run(`select name, sql as definition from sqlite_schema where type = 'trigger' and tbl_name = ${t} order by name`),
	]);
	const columnsOf = (name: string): Row[] => indexColumns.filter(r => text(r.name) === name);
	const indexes = toIndexes(indexList.flatMap(r => columnsOf(text(r.name)).map(c => ({ ...r, column: c.column, seq: c.seq }))));
	// A primary key on a rowid table has no index of its own; take it from the columns.
	const pk = await run(`select name as "column", pk as seq from pragma_table_info(${t}) where pk > 0`);
	if (pk.length && !indexes.some(i => i.primary)) indexes.unshift(...toIndexes(pk.map(r => ({ ...r, name: 'PRIMARY KEY', unique: 1, primary: 1 }))));
	// Targets without columns point at the target's primary key.
	const outgoingKeys = toKeys(outgoing);
	for (const key of outgoingKeys) {
		if (key.otherColumns.every(c => !c)) key.otherColumns = (await run(`select name from pragma_table_info(${literal(key.table)}) where pk > 0 order by pk`)).map(r => text(r.name));
	}
	const incomingKeys = toKeys(incoming).map(k => (k.columns.every(c => !c) ? { ...k, columns: pk.map(r => text(r.column)) } : k));
	const triggerList = triggers.map(r => ({ name: text(r.name), definition: text(r.definition) }));
	const ddl = [text(own[0]?.sql), ...indexes.map(i => i.definition ?? '').filter(Boolean), ...triggerList.map(tr => tr.definition)].map(s => `${s.trim()};`).join('\n\n');
	return { foreignKeys: outgoingKeys, referencedBy: incomingKeys, indexes, constraints: derivedConstraints(indexes, outgoingKeys, dq), triggers: triggerList, ddl };
}
