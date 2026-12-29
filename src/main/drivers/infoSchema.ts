import type { ColumnInfo, ForeignKeyRef, ObjectGroup, TableConstraint, TableDetails } from '../../shared/ipc';
import { tableRows, text, toColumnNames, toDiagramTables, toGroups, type Catalog, type Row, type Run } from './catalog';
import { groupSchemas, toNumber } from './types';

/**
 * A catalog from the SQL standard's information_schema, for databases whose own catalog tystie
 * does not know in detail (Redshift, DuckDB, Snowflake, …). Columns, primary and foreign keys and
 * constraints come from the standard views; what a database adds (sizes, DDL, objects) is passed in.
 * Parts a database lacks (e.g. key_column_usage) come back empty instead of failing the whole view.
 */
export interface InfoSchemaOptions {
	/** Schemas never shown (system schemas). Compared lowercased. */
	hidden: string[];
	/** Sorted to the top of the explorer. */
	defaultSchema?: string;
	/** String literal in the database's syntax. */
	literal?: (value: string) => string;
	/** Identifier quoting, for the CREATE statement built when `ddl` is missing. */
	quote?: (name: string) => string;
	/** `{ schema, name, rows, size }` per table, joined onto the table list. */
	tableStats?: () => Promise<Row[]>;
	/** The database's own CREATE statement; built from the columns when missing or failing. */
	ddl?: (schema: string, table: string) => Promise<string>;
	/** Rows of `{ schema, kind, name, detail }` (functions, sequences, …) shown under each schema. */
	groups?: () => Promise<Row[]>;
	/** Objects outside the schemas (users, roles, …). */
	objects?: () => Promise<ObjectGroup[]>;
	/** Catalog name to restrict every view to (Snowflake / DuckDB: information_schema spans one database). */
	catalog?: string;
}

const sqlLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`;
const dq = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const SEP = String.fromCharCode(31);

/** data_type with its length or precision, e.g. `character varying(32)`, `numeric(10,2)`. */
function typeOf(r: Row): string {
	const type = text(r.data_type);
	const length = toNumber(r.character_maximum_length);
	if (length && /char|binary|bit/i.test(type)) return `${type}(${length})`;
	const precision = toNumber(r.numeric_precision);
	if (precision && /^(numeric|decimal|number)$/i.test(type)) return `${type}(${precision},${toNumber(r.numeric_scale)})`;
	return type;
}

export function infoSchemaCatalog(run: Run, options: InfoSchemaOptions): Catalog {
	const lit = options.literal ?? sqlLiteral;
	const quote = options.quote ?? dq;
	const hidden = options.hidden.map(h => lit(h.toLowerCase())).join(', ');
	const inCatalog = (alias: string, column: string): string => (options.catalog ? ` and ${alias}.${column} = ${lit(options.catalog)}` : '');
	const visible = (alias: string, column: string = 'table_schema'): string => `lower(${alias}.${column}) not in (${hidden})${inCatalog(alias, column.replace('schema', 'catalog'))}`;
	const optional = (sql: string): Promise<Row[]> => run(sql).catch(() => [] as Row[]);

	const COLUMNS = `select c.table_schema as "schema", c.table_name as "table", c.column_name as name, c.data_type, c.character_maximum_length, c.numeric_precision, c.numeric_scale,
		c.is_nullable, c.column_default, c.ordinal_position as pos from information_schema.columns c`;

	/** Key columns: `{ schema, table, name, type, column, seq }` for PRIMARY KEY / UNIQUE / FOREIGN KEY. */
	const keyColumns = (where: string): Promise<Row[]> =>
		optional(`select tc.table_schema as "schema", tc.table_name as "table", tc.constraint_name as name, tc.constraint_type as type, k.column_name as "column", k.ordinal_position as seq
			from information_schema.table_constraints tc join information_schema.key_column_usage k
				on k.constraint_name = tc.constraint_name and k.constraint_schema = tc.constraint_schema and k.table_name = tc.table_name
			where ${where} order by tc.constraint_name, k.ordinal_position`);

	/** Foreign keys: one row per column, with the referenced table and column. */
	const foreignRows = (where: string): Promise<Row[]> =>
		optional(`select k.table_schema as "schema", k.table_name as "table", k.constraint_name as name, k.column_name as "column", k.ordinal_position as seq,
				u.table_schema as other_schema, u.table_name as other_table, u.column_name as other_column
			from information_schema.referential_constraints r
			join information_schema.key_column_usage k on k.constraint_name = r.constraint_name and k.constraint_schema = r.constraint_schema
			join information_schema.key_column_usage u on u.constraint_name = r.unique_constraint_name and u.constraint_schema = r.unique_constraint_schema
				and u.ordinal_position = coalesce(k.position_in_unique_constraint, k.ordinal_position)
			where ${where} order by k.constraint_name, k.ordinal_position`);

	/** Rows of foreignRows → one key per constraint; `reverse`: seen from the referenced table. */
	function toKeys(rows: Row[], reverse: boolean): ForeignKeyRef[] {
		const map = new Map<string, Row[]>();
		for (const r of rows) map.set(`${text(r.schema)}${SEP}${text(r.table)}${SEP}${text(r.name)}`, [...(map.get(`${text(r.schema)}${SEP}${text(r.table)}${SEP}${text(r.name)}`) ?? []), r]);
		return [...map.values()].map(group => {
			const sorted = [...group].sort((a, b) => toNumber(a.seq) - toNumber(b.seq));
			const first = sorted[0];
			return reverse
				? { name: text(first.name), schema: text(first.schema), table: text(first.table), columns: sorted.map(r => text(r.other_column)), otherColumns: sorted.map(r => text(r.column)) }
				: { name: text(first.name), schema: text(first.other_schema), table: text(first.other_table), columns: sorted.map(r => text(r.column)), otherColumns: sorted.map(r => text(r.other_column)) };
		});
	}

	const toColumn = (r: Row): ColumnInfo => ({ name: text(r.name), type: typeOf(r), nullable: /^y/i.test(text(r.is_nullable)), hasDefault: r.column_default !== null && r.column_default !== undefined, generated: false });
	const byPos = (a: Row, b: Row): number => toNumber(a.pos) - toNumber(b.pos);
	const one = (schema: string, table: string, alias: string): string => `${alias}.table_schema = ${lit(schema)} and ${alias}.table_name = ${lit(table)}${inCatalog(alias, 'table_catalog')}`;

	return {
		async schemas() {
			const [schemas, tables, stats, groups] = await Promise.all([
				run(`select s.schema_name as name from information_schema.schemata s where ${visible('s', 'schema_name')}`),
				run(`select t.table_schema as "schema", t.table_name as name, t.table_type as type from information_schema.tables t where ${visible('t')}`),
				options.tableStats?.().catch(() => [] as Row[]) ?? Promise.resolve([] as Row[]),
				options.groups?.().catch(() => [] as Row[]) ?? Promise.resolve([] as Row[]),
			]);
			const statsOf = new Map(stats.map(r => [`${text(r.schema)}${SEP}${text(r.name)}`, r]));
			const rows = tables.map(r => {
				const s = statsOf.get(`${text(r.schema)}${SEP}${text(r.name)}`);
				return { ...r, rows: s?.rows ?? 0, size: s?.size ?? 0 };
			});
			const list = groupSchemas(
				tableRows(rows),
				schemas.map(r => text(r.name)),
				options.defaultSchema,
			);
			if (!groups.length) return list;
			return list.map(s => {
				const g = toGroups(groups.filter(r => text(r.schema) === s.name));
				return g.length ? { ...s, groups: g } : s;
			});
		},
		objects: async () => (await options.objects?.().catch(() => [])) ?? [],
		async tableInfo(schema: string, table: string) {
			const [kind, columns, keys] = await Promise.all([
				run(`select t.table_type as kind from information_schema.tables t where ${one(schema, table, 't')}`),
				run(`${COLUMNS} where ${one(schema, table, 'c')}`),
				keyColumns(`${one(schema, table, 'tc')} and tc.constraint_type = 'PRIMARY KEY'`),
			]);
			return { kind: /view/i.test(text(kind[0]?.kind)) ? 'view' : 'table', columns: [...columns].sort(byPos).map(toColumn), primaryKey: keys.map(r => text(r.column)) };
		},
		async diagram(schema: string) {
			const [columns, kinds, keys, foreign] = await Promise.all([
				run(`${COLUMNS} where c.table_schema = ${lit(schema)}${inCatalog('c', 'table_catalog')}`),
				run(`select t.table_name as name, t.table_type as kind from information_schema.tables t where t.table_schema = ${lit(schema)}${inCatalog('t', 'table_catalog')}`),
				keyColumns(`tc.table_schema = ${lit(schema)} and tc.constraint_type = 'PRIMARY KEY'`),
				foreignRows(`k.table_schema = ${lit(schema)}`),
			]);
			const kindOf = new Map(kinds.map(r => [text(r.name), text(r.kind)]));
			const pk = new Set(keys.map(r => `${text(r.table)}${SEP}${text(r.column)}`));
			const tables = toDiagramTables(
				columns.map(r => ({ table: r.table, kind: kindOf.get(text(r.table)) ?? 'table', name: r.name, type: typeOf(r), nullable: /^y/i.test(text(r.is_nullable)), pk: pk.has(`${text(r.table)}${SEP}${text(r.name)}`), pos: r.pos })),
			);
			const relations = toKeys(foreign, false).map((k, i) => {
				const from = text(foreign.find(r => text(r.name) === k.name)?.table ?? '');
				return { name: k.name || `fk_${i}`, from, fromColumns: k.columns, to: k.table, toSchema: k.schema, toColumns: k.otherColumns };
			});
			return { tables, relations };
		},
		async tableDetails(schema: string, table: string): Promise<TableDetails> {
			const [columns, keys, outgoing, incoming, checks, own] = await Promise.all([
				run(`${COLUMNS} where ${one(schema, table, 'c')}`),
				keyColumns(`${one(schema, table, 'tc')} and tc.constraint_type in ('PRIMARY KEY', 'UNIQUE')`),
				foreignRows(`k.table_schema = ${lit(schema)} and k.table_name = ${lit(table)}`),
				foreignRows(`u.table_schema = ${lit(schema)} and u.table_name = ${lit(table)}`),
				optional(`select tc.constraint_name as name, cc.check_clause as definition from information_schema.table_constraints tc
					join information_schema.check_constraints cc on cc.constraint_name = tc.constraint_name and cc.constraint_schema = tc.constraint_schema
					where ${one(schema, table, 'tc')} and tc.constraint_type = 'CHECK'`),
				options.ddl ? options.ddl(schema, table).catch(() => '') : Promise.resolve(''),
			]);
			const grouped = new Map<string, Row[]>();
			for (const r of keys) grouped.set(text(r.name), [...(grouped.get(text(r.name)) ?? []), r]);
			const indexes = [...grouped.values()].map(g => ({ name: text(g[0].name), columns: g.map(r => text(r.column)), unique: true, primary: text(g[0].type) === 'PRIMARY KEY' }));
			const foreignKeys = toKeys(outgoing, false);
			const list = (names: string[]): string => names.map(quote).join(', ');
			const constraints: TableConstraint[] = [
				...indexes.map(i => ({ name: i.name, type: i.primary ? ('primary' as const) : ('unique' as const), definition: `${i.primary ? 'PRIMARY KEY' : 'UNIQUE'} (${list(i.columns)})` })),
				...foreignKeys.map(k => ({ name: k.name, type: 'foreign' as const, definition: `FOREIGN KEY (${list(k.columns)}) REFERENCES ${quote(k.schema)}.${quote(k.table)} (${list(k.otherColumns)})` })),
				...checks.filter(r => !/is not null$/i.test(text(r.definition))).map(r => ({ name: text(r.name), type: 'check' as const, definition: `CHECK (${text(r.definition)})` })),
			];
			const built = (): string => {
				const lines = [...columns]
					.sort(byPos)
					.map(r => `\t${quote(text(r.name))} ${typeOf(r)}${r.column_default !== null && r.column_default !== undefined ? ` DEFAULT ${text(r.column_default)}` : ''}${/^n/i.test(text(r.is_nullable)) ? ' NOT NULL' : ''}`);
				lines.push(...constraints.map(c => `\tCONSTRAINT ${quote(c.name)} ${c.definition}`));
				return `CREATE TABLE ${quote(schema)}.${quote(table)} (\n${lines.join(',\n')}\n);`;
			};
			return { foreignKeys, referencedBy: toKeys(incoming, true), indexes, constraints, triggers: [], ddl: own.trim() || built() };
		},
		columns: async () => {
			const rows = await run(`${COLUMNS} where ${visible('c')} order by c.table_schema, c.table_name, c.ordinal_position limit 200000`);
			return toColumnNames(rows.map(r => ({ schema: r.schema, table: r.table, name: r.name, type: typeOf(r), nullable: /^y/i.test(text(r.is_nullable)) })));
		},
	};
}
