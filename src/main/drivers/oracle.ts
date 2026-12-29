import oracledb from 'oracledb';
import type { ColumnInfo, Connection, ForeignKeyRef, TableConstraint, TableDetails, TableIndex } from '../../shared/ipc';
import { toSessions, type Activity } from './activity';
import { tableRows, text, toColumnNames, toDiagramTables, toGroups, type Catalog, type Row } from './catalog';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, groupSchemas, queryResult, toNumber, type Driver, type DriverSession, type Endpoint } from './types';
import log from '../logger';
import type { BoundStatement } from '../../shared/sqlParams';

/**
 * Oracle Database 12c+ through node-oracledb in thin mode (pure JavaScript, no Instant Client).
 * Numbers, dates and LOBs are fetched as text (no float rounding, no time zone shift); the session's
 * NLS formats are fixed, so values read in the grid can be written back unchanged.
 */

oracledb.fetchAsString = [oracledb.NUMBER, oracledb.CLOB, oracledb.NCLOB];
oracledb.fetchAsBuffer = [oracledb.BLOB];

/**
 * Thin mode turns dates into JS Dates (wall-clock values in the local zone for DATE / TIMESTAMP) and
 * would print them as "Mon Dec 28 …"; written back as `YYYY-MM-DD HH:MM:SS[.mmm]`, the session's NLS
 * format, so an edited value round-trips. Zoned timestamps are shown in UTC.
 */
const pad = (n: number, width: number = 2): string => String(n).padStart(width, '0');
function formatDate(value: Date, dbType: unknown): string {
	const utc = dbType === oracledb.DB_TYPE_TIMESTAMP_TZ || dbType === oracledb.DB_TYPE_TIMESTAMP_LTZ;
	const [y, mo, d, h, mi, s, ms] = utc
		? [value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate(), value.getUTCHours(), value.getUTCMinutes(), value.getUTCSeconds(), value.getUTCMilliseconds()]
		: [value.getFullYear(), value.getMonth() + 1, value.getDate(), value.getHours(), value.getMinutes(), value.getSeconds(), value.getMilliseconds()];
	const fraction = dbType === oracledb.DB_TYPE_DATE ? '' : `.${pad(ms, 3)}`;
	return `${pad(y, 4)}-${pad(mo)}-${pad(d)} ${pad(h)}:${pad(mi)}:${pad(s)}${fraction}${utc ? ' +00:00' : ''}`;
}
const DATE_TYPES: unknown[] = [oracledb.DB_TYPE_DATE, oracledb.DB_TYPE_TIMESTAMP, oracledb.DB_TYPE_TIMESTAMP_TZ, oracledb.DB_TYPE_TIMESTAMP_LTZ];
oracledb.fetchTypeHandler = meta => (DATE_TYPES.includes(meta.dbType) ? { converter: (v: unknown) => (v instanceof Date ? formatDate(v, meta.dbType) : v) } : undefined);

const lit = (value: string): string => `'${value.replace(/'/g, "''")}'`;
/** Schemas created by Oracle itself (SYS, XDB, …) are left out. */
const USER_SCHEMAS = `select username from all_users where oracle_maintained = 'N'`;
const RETURNS_ROWS = /^\s*(\(\s*)*(select|with)\b/i;

/** Oracle type with length / precision, as in a CREATE TABLE. */
function typeOf(r: Row): string {
	const type = text(r.data_type);
	if (/^(N?VARCHAR2|N?CHAR)$/.test(type)) return `${type}(${toNumber(r.char_length) || toNumber(r.data_length)}${text(r.char_used) === 'C' && !type.startsWith('N') ? ' CHAR' : ''})`;
	if (type === 'RAW') return `RAW(${toNumber(r.data_length)})`;
	if (type === 'NUMBER' && r.data_precision !== null && r.data_precision !== undefined) return toNumber(r.data_scale) ? `NUMBER(${toNumber(r.data_precision)},${toNumber(r.data_scale)})` : `NUMBER(${toNumber(r.data_precision)})`;
	if (type === 'NUMBER' && toNumber(r.data_scale) === 0 && r.data_scale !== null && r.data_scale !== undefined) return 'INTEGER';
	return type;
}

/**
 * :b1, :b2 … by name. Dates go as Date (a string would depend on NLS_DATE_FORMAT), read in the local time
 * zone like SQL Developer does; booleans as 1 and 0 (no BOOLEAN before 23ai).
 */
function oracleBinds(bound: BoundStatement): Record<string, unknown> {
	return Object.fromEntries(
		bound.values.map((v, i) => {
			if (Array.isArray(v)) throw new Error('Oracle cannot bind a list here. Use one parameter per value, e.g. in (:a, :b)');
			const m = bound.types[i] === 'datetime' && typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?)?$/.exec(v) : null;
			const value = m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0), Math.round(Number(`0.${m[7] ?? 0}`) * 1000)) : typeof v === 'boolean' ? (v ? 1 : 0) : v;
			return [`b${i + 1}`, value];
		}),
	);
}

export const oracleDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = endpoint.host ?? connection.host ?? 'localhost';
		const port = endpoint.port ?? connection.port ?? 1521;
		const conn = await oracledb.getConnection({
			user: endpoint.user ?? connection.user,
			password: endpoint.password,
			// Easy Connect: host:port/service_name
			connectString: `${host.includes(':') ? `[${host}]` : host}:${port}/${connection.database || 'FREEPDB1'}`,
			connectTimeout: Math.ceil(CONNECT_TIMEOUT_MS / 1000),
		});
		await conn.execute(`alter session set nls_date_format = 'YYYY-MM-DD HH24:MI:SS' nls_timestamp_format = 'YYYY-MM-DD HH24:MI:SS.FF3' nls_timestamp_tz_format = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM' nls_numeric_characters = '.,'`);
		// CREATE statements without storage clauses, ended with a semicolon.
		await conn
			.execute(
				`begin
				dbms_metadata.set_transform_param(dbms_metadata.session_transform, 'SEGMENT_ATTRIBUTES', false);
				dbms_metadata.set_transform_param(dbms_metadata.session_transform, 'STORAGE', false);
				dbms_metadata.set_transform_param(dbms_metadata.session_transform, 'SQLTERMINATOR', true);
				dbms_metadata.set_transform_param(dbms_metadata.session_transform, 'PRETTY', true);
			end;`,
			)
			.catch(() => undefined);
		if (connection.readOnly) log.warn('Read-only: Oracle has no read-only sessions; only tystie blocks writes');

		let queue: Promise<unknown> = Promise.resolve();
		const serial = <T>(task: () => Promise<T>): Promise<T> => {
			const next = queue.then(task, task);
			queue = next.catch(() => undefined);
			return next;
		};
		const run = (sql: string): Promise<Row[]> =>
			serial(async () => {
				const result = await conn.execute<Record<string, unknown>>(sql, [], { outFormat: oracledb.OUT_FORMAT_OBJECT });
				// Oracle reports names in upper case; the catalog code reads lower case.
				return (result.rows ?? []).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v])));
			});

		const schemaRow = await run(`select sys_context('userenv', 'current_schema') as s from dual`);
		const currentSchema = text(schemaRow[0]?.s);

		const columnsOf = (rows: Row[]): ColumnInfo[] =>
			rows.map(r => ({
				name: text(r.column_name),
				type: typeOf(r),
				nullable: text(r.nullable) === 'Y',
				hasDefault: text(r.data_default).trim() !== '' || text(r.identity_column) === 'YES',
				generated: text(r.virtual_column) === 'YES' || (text(r.identity_column) === 'YES' && /ALWAYS/i.test(text(r.generation_type))),
			}));
		const COLS = `select c.owner, c.table_name, c.column_name, c.data_type, c.data_length, c.char_length, c.char_used, c.data_precision, c.data_scale, c.nullable, c.data_default, c.identity_column, c.virtual_column, c.column_id,
			(select i.generation_type from all_tab_identity_cols i where i.owner = c.owner and i.table_name = c.table_name and i.column_name = c.column_name) as generation_type
			from all_tab_cols c`;
		const keyColumns = (where: string): Promise<Row[]> =>
			run(`select c.owner, c.table_name, c.constraint_name, c.constraint_type, k.column_name, k.position from all_constraints c
				join all_cons_columns k on k.owner = c.owner and k.constraint_name = c.constraint_name and k.table_name = c.table_name where ${where}`);
		/** Foreign keys, one row per column, with the referenced table's column at the same position. */
		const foreignRows = (where: string): Promise<Row[]> =>
			run(`select c.owner, c.table_name, c.constraint_name as name, k.column_name as "column", k.position as seq, r.owner as other_schema, r.table_name as other_table, rk.column_name as other_column
				from all_constraints c join all_cons_columns k on k.owner = c.owner and k.constraint_name = c.constraint_name
				join all_constraints r on r.owner = c.r_owner and r.constraint_name = c.r_constraint_name
				join all_cons_columns rk on rk.owner = r.owner and rk.constraint_name = r.constraint_name and rk.position = k.position
				where c.constraint_type = 'R' and ${where}`);
		function toKeys(rows: Row[], reverse: boolean): ForeignKeyRef[] {
			const map = new Map<string, Row[]>();
			for (const r of rows) map.set(`${text(r.owner)}.${text(r.name)}`, [...(map.get(`${text(r.owner)}.${text(r.name)}`) ?? []), r]);
			return [...map.values()].map(group => {
				const sorted = [...group].sort((a, b) => toNumber(a.seq) - toNumber(b.seq));
				const first = sorted[0];
				return reverse
					? { name: text(first.name), schema: text(first.owner), table: text(first.table_name), columns: sorted.map(r => text(r.other_column)), otherColumns: sorted.map(r => text(r.column)) }
					: { name: text(first.name), schema: text(first.other_schema), table: text(first.other_table), columns: sorted.map(r => text(r.column)), otherColumns: sorted.map(r => text(r.other_column)) };
			});
		}
		const visible = (rows: string): string => `hidden_column = 'NO' and ${rows}`;

		const catalog: Catalog = {
			async schemas() {
				const [schemas, tables, groups] = await Promise.all([
					run(`${USER_SCHEMAS} order by 1`),
					run(`select owner as schema, table_name as name, 'table' as kind, num_rows as "rows", 0 as "size" from all_tables where owner in (${USER_SCHEMAS}) and nested = 'NO' and secondary = 'N' and dropped = 'NO'
						union all select owner, view_name, 'view', 0, 0 from all_views where owner in (${USER_SCHEMAS})
						union all select owner, mview_name, 'view', 0, 0 from all_mviews where owner in (${USER_SCHEMAS})`),
					run(`select owner as schema, case object_type when 'PROCEDURE' then 'procedure' when 'PACKAGE' then 'procedure' when 'FUNCTION' then 'function' when 'SEQUENCE' then 'sequence' when 'TRIGGER' then 'trigger' else 'type' end as kind,
							object_name as name, case when object_type = 'PACKAGE' then 'package' when status <> 'VALID' then lower(status) end as detail
						from all_objects where owner in (${USER_SCHEMAS}) and object_type in ('PROCEDURE', 'FUNCTION', 'PACKAGE', 'SEQUENCE', 'TRIGGER', 'TYPE') and object_name not like 'ISEQ$$%'`),
				]);
				return groupSchemas(tableRows(tables), [...new Set([currentSchema, ...schemas.map(r => text(r.username))])].filter(Boolean), currentSchema).map(s => {
					const g = toGroups(groups.filter(r => text(r.schema) === s.name));
					return g.length ? { ...s, groups: g } : s;
				});
			},
			objects: async () => toGroups(await run(`select 'role' as kind, role as name, null as detail from session_roles`)),
			async tableInfo(schema: string, table: string) {
				const [kind, columns, keys] = await Promise.all([
					run(`select object_type from all_objects where owner = ${lit(schema)} and object_name = ${lit(table)} and object_type in ('TABLE', 'VIEW', 'MATERIALIZED VIEW') order by case object_type when 'TABLE' then 0 else 1 end`),
					run(`${COLS} where ${visible(`c.owner = ${lit(schema)} and c.table_name = ${lit(table)}`)} order by c.column_id`),
					keyColumns(`c.owner = ${lit(schema)} and c.table_name = ${lit(table)} and c.constraint_type = 'P'`),
				]);
				return { kind: text(kind[0]?.object_type) === 'TABLE' ? 'table' : 'view', columns: columnsOf(columns), primaryKey: [...keys].sort((a, b) => toNumber(a.position) - toNumber(b.position)).map(r => text(r.column_name)) };
			},
			async diagram(schema: string) {
				const [columns, kinds, keys, foreign] = await Promise.all([
					run(`${COLS} where ${visible(`c.owner = ${lit(schema)}`)}`),
					run(`select view_name as name from all_views where owner = ${lit(schema)}`),
					keyColumns(`c.owner = ${lit(schema)} and c.constraint_type = 'P'`),
					foreignRows(`c.owner = ${lit(schema)}`),
				]);
				const views = new Set(kinds.map(r => text(r.name)));
				const pk = new Set(keys.map(r => `${text(r.table_name)}.${text(r.column_name)}`));
				const tables = toDiagramTables(
					columns.map(r => ({
						table: r.table_name,
						kind: views.has(text(r.table_name)) ? 'view' : 'table',
						name: r.column_name,
						type: typeOf(r),
						nullable: text(r.nullable) === 'Y',
						pk: pk.has(`${text(r.table_name)}.${text(r.column_name)}`),
						pos: r.column_id,
					})),
				);
				const relations = toKeys(foreign, false).map(k => ({ name: k.name, from: text(foreign.find(r => text(r.name) === k.name)?.table_name), fromColumns: k.columns, to: k.table, toSchema: k.schema, toColumns: k.otherColumns }));
				return { tables, relations };
			},
			async tableDetails(schema: string, table: string): Promise<TableDetails> {
				const where = `c.owner = ${lit(schema)} and c.table_name = ${lit(table)}`;
				const [outgoing, incoming, indexes, constraints, triggers, ddl] = await Promise.all([
					foreignRows(where),
					foreignRows(`r.owner = ${lit(schema)} and r.table_name = ${lit(table)}`),
					run(`select i.index_name as name, i.uniqueness, ic.column_name as "column", ic.column_position as seq, i.index_type,
							(select count(*) from all_constraints k where k.owner = i.table_owner and k.index_name = i.index_name and k.constraint_type = 'P') as is_primary
						from all_indexes i join all_ind_columns ic on ic.index_owner = i.owner and ic.index_name = i.index_name
						where i.table_owner = ${lit(schema)} and i.table_name = ${lit(table)} order by i.index_name, ic.column_position`),
					run(`select c.constraint_name as name, c.constraint_type as type, c.search_condition_vc as condition, c.generated,
							(select listagg(k.column_name, ', ') within group (order by k.position) from all_cons_columns k where k.owner = c.owner and k.constraint_name = c.constraint_name) as columns,
							(select r.table_name || ' (' || listagg(rk.column_name, ', ') within group (order by rk.position) || ')' from all_constraints r join all_cons_columns rk on rk.owner = r.owner and rk.constraint_name = r.constraint_name
								where r.owner = c.r_owner and r.constraint_name = c.r_constraint_name group by r.table_name) as target
						from all_constraints c where ${where} order by c.constraint_type, c.constraint_name`),
					run(`select trigger_name as name, trigger_type as timing, triggering_event as events, description, trigger_body as body from all_triggers where table_owner = ${lit(schema)} and table_name = ${lit(table)}`),
					run(
						`select dbms_metadata.get_ddl(case (select object_type from all_objects where owner = ${lit(schema)} and object_name = ${lit(table)} and object_type in ('TABLE', 'VIEW') fetch first 1 rows only) when 'VIEW' then 'VIEW' else 'TABLE' end, ${lit(table)}, ${lit(schema)}) as ddl from dual`,
					).catch(() => [] as Row[]),
				]);
				const byIndex = new Map<string, Row[]>();
				for (const r of indexes) byIndex.set(text(r.name), [...(byIndex.get(text(r.name)) ?? []), r]);
				const indexList: TableIndex[] = [...byIndex.values()].map(g => ({
					name: text(g[0].name),
					columns: g.map(r => text(r.column)),
					unique: text(g[0].uniqueness) === 'UNIQUE',
					primary: toNumber(g[0].is_primary) > 0,
					definition: text(g[0].index_type),
				}));
				const types: Record<string, TableConstraint['type']> = { P: 'primary', U: 'unique', R: 'foreign', C: 'check' };
				const constraintList: TableConstraint[] = constraints
					// NOT NULL is shown with the column, not as a constraint of its own.
					.filter(r => !(text(r.type) === 'C' && /^"?[^"]+"? IS NOT NULL$/i.test(text(r.condition))))
					.filter(r => types[text(r.type)])
					.map(r => {
						const type = types[text(r.type)];
						const definition =
							type === 'check' ? `CHECK (${text(r.condition)})` : type === 'foreign' ? `FOREIGN KEY (${text(r.columns)}) REFERENCES ${text(r.target)}` : `${type === 'primary' ? 'PRIMARY KEY' : 'UNIQUE'} (${text(r.columns)})`;
						return { name: text(r.name), type, definition };
					});
				return {
					foreignKeys: toKeys(outgoing, false),
					referencedBy: toKeys(incoming, true),
					indexes: indexList,
					constraints: constraintList,
					triggers: triggers.map(r => ({ name: text(r.name), timing: text(r.timing), events: text(r.events), definition: `CREATE OR REPLACE TRIGGER ${text(r.description).trim()}\n${text(r.body).trim()}` })),
					ddl: text(ddl[0]?.ddl).trim(),
				};
			},
			columns: async () =>
				toColumnNames(
					(await run(`${COLS} where ${visible(`c.owner in (${USER_SCHEMAS})`)} order by c.owner, c.table_name, c.column_id fetch first 200000 rows only`)).map(r => ({
						schema: r.owner,
						table: r.table_name,
						name: r.column_name,
						type: typeOf(r),
						nullable: text(r.nullable) === 'Y',
					})),
				),
		};

		/** Needs SELECT on v$session (SELECT_CATALOG_ROLE); without it the view reports that. */
		const activity: Activity = {
			sessions: async () =>
				toSessions(
					await sessionRows().catch((err: Error) => {
						if (/ORA-00942/.test(err.message)) throw new Error('Needs SELECT_CATALOG_ROLE (or SELECT on v$session and v$sql) to list sessions');
						throw err;
					}),
				),
			stop: async (id: string, cancel: boolean) => {
				if (!/^\d{1,10},\d{1,10}$/.test(id)) throw new Error('Invalid session id');
				await run(cancel ? `alter system cancel sql '${id}'` : `alter system kill session '${id}' immediate`);
			},
		};
		function sessionRows(): Promise<Row[]> {
			return run(`select s.sid || ',' || s.serial# as id, s.username as user_name, s.machine as client, s.schemaname as db, s.program as application, lower(s.status) as state, s.event as wait,
						s.sql_exec_start as started, case when s.status = 'ACTIVE' then s.last_call_et * 1000 end as duration_ms,
						(select q.sql_text from v$sql q where q.sql_id = s.sql_id and rownum = 1) as query, to_char(s.blocking_session) as blocked_by
						from v$session s where s.type = 'USER' and s.audsid <> sys_context('userenv', 'sessionid') order by case s.status when 'ACTIVE' then 0 else 1 end, s.last_call_et desc fetch first 1000 rows only`);
		}

		return {
			serverVersion: `Oracle ${conn.oracleServerVersionString ?? ''}`.trim(),
			ping: () => serial(() => conn.ping()),
			listSchemas: () => catalog.schemas(),
			listObjects: () => catalog.objects(),
			tableInfo: (schema, table) => catalog.tableInfo(schema, table),
			diagram: schema => catalog.diagram(schema),
			tableDetails: (schema, table) => catalog.tableDetails(schema, table),
			columnCatalog: () => catalog.columns(),
			activity,
			transaction: work =>
				serial(async () => {
					try {
						await work(async (sql, params) => (await conn.execute(sql, params as oracledb.BindParameters, { autoCommit: false })).rowsAffected ?? 0);
						await conn.commit();
					} catch (err) {
						await conn.rollback().catch(() => undefined);
						throw err;
					}
				}),
			useSchema: schema =>
				serial(async () => {
					const target = schema ?? currentSchema;
					if (target) await conn.execute(`alter session set current_schema = "${target.replace(/"/g, '""')}"`);
				}),
			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement) {
				const started = Date.now();
				// A trailing semicolon is a syntax error for SQL (not for PL/SQL blocks, which end in `end;`).
				const statement = /\bend\s*;\s*$/i.test(sql) ? sql.trim() : sql.trim().replace(/;\s*$/, '');
				const binds: oracledb.BindParameters = bound ? (oracleBinds(bound) as oracledb.BindParameters) : [];
				return serial(async () => {
					if (RETURNS_ROWS.test(statement)) {
						const result = await conn.execute<unknown[]>(statement, binds, { outFormat: oracledb.OUT_FORMAT_ARRAY, resultSet: true, fetchArraySize: Math.min(maxRows + 1, 1000) });
						const set = result.resultSet!;
						try {
							const rows = await set.getRows(maxRows + 1);
							return queryResult(
								(result.metaData ?? []).map(m => m.name),
								rows,
								started,
								undefined,
								maxRows,
							);
						} finally {
							await set.close();
						}
					}
					// Console statements commit right away, as in SQL Developer with autocommit on.
					const result = await conn.execute<unknown[]>(statement, binds, { outFormat: oracledb.OUT_FORMAT_ARRAY, autoCommit: true });
					if (result.metaData)
						return queryResult(
							result.metaData.map(m => m.name),
							(result.rows ?? []).slice(0, maxRows + 1),
							started,
							undefined,
							maxRows,
						);
					return queryResult([], [], started, result.rowsAffected);
				});
			},
			cancel: () => conn.break(),
			close: () => conn.close(),
		};
	},
};
