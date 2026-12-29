import type { BoundStatement } from '../../shared/sqlParams';
import { isDateOnly } from '../../shared/sqlParams';
import type { ColumnInfo, Connection, ForeignKeyRef, SchemaInfo, TableDetails } from '../../shared/ipc';
import { text, toColumnNames, toDiagramTables, type Row } from './catalog';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, queryResult, toNumber, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Databricks SQL warehouses through the Statement Execution API (REST, no driver package). Each
 * statement is one request that waits a while and is then polled; results come inline as JSON arrays,
 * cut on the server at `row_limit`, in chunks that are followed until the limit. The API holds no
 * session and no transaction, so tables are not editable (like Snowflake).
 *
 * The explorer's schemas are `catalog.schema` (Unity Catalog's three levels in two), quoted per part
 * (see shared/sqlNames). The connection's database, if set, narrows the explorer to that catalog.
 */

interface ColumnMeta {
	name: string;
	type_name?: string;
	type_text?: string;
}
interface ResultData {
	data_array?: (string | null)[][];
	next_chunk_internal_link?: string;
}
interface StatementResponse {
	statement_id?: string;
	status?: { state: string; error?: { error_code?: string; message?: string } };
	manifest?: { schema?: { columns?: ColumnMeta[] }; total_row_count?: number; truncated?: boolean };
	result?: ResultData;
	error_code?: string;
	message?: string;
}

/** A named parameter of the Statement Execution API. */
export interface DatabricksParam {
	name: string;
	value?: string;
	type: string;
}

/** String literal: Spark SQL reads backslash escapes inside strings. */
export const lit = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
export const bt = (name: string): string => `\`${name.replace(/`/g, '``')}\``;

/** `catalog.schema` of the explorer → its parts (the catalog may be empty for a plain name). */
export function splitSchema(schema: string): { catalog: string; schema: string } {
	const dot = schema.indexOf('.');
	return dot < 0 ? { catalog: '', schema } : { catalog: schema.slice(0, dot), schema: schema.slice(dot + 1) };
}

/** The warehouse id from the HTTP path of its connection details (`/sql/1.0/warehouses/<id>`), or the id itself. */
export function warehouseId(httpPath: string | undefined): string {
	const path = (httpPath ?? '').trim();
	const id = /\/(?:warehouses|endpoints)\/([^/?#\s]+)/.exec(path)?.[1] ?? (/^[A-Za-z0-9]+$/.test(path) ? path : '');
	if (!id) throw new Error('Enter the HTTP path of the SQL warehouse, e.g. /sql/1.0/warehouses/abc123 (warehouse → Connection details)');
	return id;
}

/** `:b1`, `:b2`, … of the bound statement (see shared/sqlParams) as named parameters. Lists are refused. */
export function databricksParams(bound: BoundStatement): DatabricksParam[] {
	return bound.values.map((v, i) => {
		const name = `b${i + 1}`;
		if (Array.isArray(v)) throw new Error('Databricks cannot bind a list here. Use one parameter per value, e.g. in (:a, :b)');
		if (v === null) return { name, type: 'STRING' };
		if (typeof v === 'boolean') return { name, value: String(v), type: 'BOOLEAN' };
		if (typeof v === 'number') return { name, value: String(v), type: Number.isInteger(v) ? 'BIGINT' : 'DOUBLE' };
		if (bound.types[i] === 'number') return { name, value: v, type: /^-?\d+$/.test(v) ? 'DECIMAL(38,0)' : 'DOUBLE' };
		if (bound.types[i] === 'datetime') return { name, value: v, type: isDateOnly(v) ? 'DATE' : 'TIMESTAMP' };
		return { name, value: v, type: 'STRING' };
	});
}

/** The request body of one statement. */
export function statementBody(options: { sql: string; warehouse: string; limit: number; catalog?: string; schema?: string; parameters?: DatabricksParam[] }): Record<string, unknown> {
	return {
		statement: options.sql,
		warehouse_id: options.warehouse,
		...(options.catalog ? { catalog: options.catalog } : {}),
		...(options.schema ? { schema: options.schema } : {}),
		...(options.parameters?.length ? { parameters: options.parameters } : {}),
		// The server stops at this many rows ("no virtual limits": the rest is never sent).
		row_limit: Math.max(1, Math.floor(options.limit)),
		disposition: 'INLINE',
		format: 'JSON_ARRAY',
		wait_timeout: '30s',
		on_wait_timeout: 'CONTINUE',
	};
}

const DONE = new Set(['SUCCEEDED', 'FAILED', 'CANCELED', 'CLOSED']);

export const databricksDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = (endpoint.host ?? connection.host ?? '')
			.trim()
			.replace(/^https?:\/\//, '')
			.replace(/\/.*$/, '');
		if (!host) throw new Error('Enter the workspace host, e.g. dbc-a1b2c3d4-e5f6.cloud.databricks.com');
		const port = endpoint.port ?? connection.port;
		const origin = `https://${host}${port && port !== 443 && !host.includes(':') ? `:${port}` : ''}`;
		const warehouse = warehouseId(param(connection, 'httpPath'));
		const secret = endpoint.password ?? '';
		const m2m = param(connection, 'oauth') === 'm2m';
		const clientId = (endpoint.user ?? connection.user ?? '').trim();
		if (m2m && (!clientId || !secret)) throw new Error('OAuth needs the service principal’s client ID and a client secret');
		if (!m2m && !secret) throw new Error('A personal access token is needed (Databricks: Settings → Developer → Access tokens)');
		const filterCatalog = connection.database.trim();

		// OAuth M2M: a workspace token for the service principal, fetched again shortly before it runs out.
		let oauth: { token: string; until: number } | null = null;
		async function bearer(): Promise<string> {
			if (!m2m) return secret;
			if (oauth && Date.now() < oauth.until) return oauth.token;
			const response = await fetch(`${origin}/oidc/v1/token`, {
				method: 'POST',
				headers: { Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
				body: 'grant_type=client_credentials&scope=all-apis',
				signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS * 3),
			});
			const body = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
			if (!response.ok || !body.access_token) throw new Error(body.error_description || `Databricks refused the client ID or secret (HTTP ${response.status})`);
			oauth = { token: body.access_token, until: Date.now() + Math.max(60, (body.expires_in ?? 3600) - 120) * 1000 };
			return oauth.token;
		}

		async function call<T>(path: string, init: RequestInit, timeout: number): Promise<T> {
			const response = await fetch(`${origin}${path}`, {
				...init,
				headers: { Authorization: `Bearer ${await bearer()}`, 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'tystie/1.0' },
				signal: AbortSignal.timeout(timeout),
			});
			const body = (await response.json().catch(() => ({}))) as T & { message?: string };
			if (response.status === 401 || response.status === 403) throw new Error(body.message || 'Databricks refused the login (expired token, or no access to this warehouse)');
			if (!response.ok) throw new Error(body.message || `HTTP ${response.status}`);
			return body;
		}

		const running = new Set<string>();
		/** The session default that `useSchema` sets (the API has no session; it is sent with each statement). */
		let context: { catalog?: string; schema?: string } = { ...(filterCatalog ? { catalog: filterCatalog } : {}), ...(param(connection, 'schema') ? { schema: param(connection, 'schema') } : {}) };

		/** Runs one statement and reads up to `limit` rows. */
		async function statement(sql: string, limit: number, timeout: number = 15 * 60_000, parameters?: DatabricksParam[]): Promise<{ columns: ColumnMeta[]; rows: (string | null)[][]; truncated: boolean }> {
			const deadline = Date.now() + timeout;
			let result = await call<StatementResponse>('/api/2.0/sql/statements', { method: 'POST', body: JSON.stringify(statementBody({ sql, warehouse, limit, ...context, parameters })) }, Math.min(timeout, 60_000) + 10_000);
			const id = result.statement_id;
			if (id) running.add(id);
			try {
				// Still running after the wait (or the warehouse is starting): poll until it is done.
				while (id && !DONE.has(result.status?.state ?? 'SUCCEEDED')) {
					if (Date.now() > deadline) {
						await call(`/api/2.0/sql/statements/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }, 10_000).catch(() => undefined);
						throw new Error('The statement took too long and was cancelled');
					}
					await new Promise(resolve => setTimeout(resolve, 750));
					result = await call<StatementResponse>(`/api/2.0/sql/statements/${encodeURIComponent(id)}`, { method: 'GET' }, 60_000);
				}
			} finally {
				if (id) running.delete(id);
			}
			const state = result.status?.state;
			if (state === 'FAILED') throw new Error(result.status?.error?.message || 'The statement failed');
			if (state === 'CANCELED' || state === 'CLOSED') throw new Error('The statement was cancelled');
			const columns = result.manifest?.schema?.columns ?? [];
			const rows = [...(result.result?.data_array ?? [])];
			let next = result.result?.next_chunk_internal_link;
			while (next && rows.length < limit) {
				const chunk = await call<ResultData>(next, { method: 'GET' }, 120_000);
				rows.push(...(chunk.data_array ?? []));
				next = chunk.next_chunk_internal_link;
			}
			return { columns, rows: rows.slice(0, limit), truncated: !!result.manifest?.truncated || rows.length > limit };
		}
		// Catalog rows as objects with lower-case keys.
		const run = async (sql: string): Promise<Row[]> => {
			const { columns, rows } = await statement(sql, 200_000, 120_000);
			return rows.map(r => Object.fromEntries(columns.map((c, i) => [c.name.toLowerCase(), r[i]])));
		};
		const optional = (sql: string): Promise<Row[]> => run(sql).catch(() => [] as Row[]);

		// One catalog's information_schema when narrowed to it, else the metastore-wide one.
		const info = (view: string): string => `${filterCatalog ? bt(filterCatalog) : 'system'}.information_schema.${view}`;
		const NOT_INTERNAL = (alias: string, catalog: string, schema: string): string =>
			`${alias}.${schema} <> 'information_schema'${filterCatalog ? ` and ${alias}.${catalog} = ${lit(filterCatalog)}` : ` and ${alias}.${catalog} not like '\\_\\_databricks%'`}`;
		const oneTable = (alias: string, schema: string, table: string): string => {
			const s = splitSchema(schema);
			return `${alias}.table_catalog = ${lit(s.catalog)} and ${alias}.table_schema = ${lit(s.schema)} and ${alias}.table_name = ${lit(table)}`;
		};
		const qualified = (schema: string, table: string): string => {
			const s = splitSchema(schema);
			return `${s.catalog ? `${bt(s.catalog)}.` : ''}${bt(s.schema)}.${bt(table)}`;
		};
		const columnRow = (r: Row): Row => ({
			schema: `${text(r.table_catalog)}.${text(r.table_schema)}`,
			table: r.table_name,
			name: r.column_name,
			type: r.full_data_type || r.data_type,
			nullable: /^y/i.test(text(r.is_nullable)),
			pos: r.ordinal_position,
		});
		const COLUMNS = (where: string): string =>
			`select c.table_catalog, c.table_schema, c.table_name, c.column_name, c.full_data_type, c.data_type, c.is_nullable, c.column_default, c.ordinal_position from ${info('columns')} c where ${where} order by c.table_catalog, c.table_schema, c.table_name, c.ordinal_position`;
		/** Key columns of PRIMARY KEY and FOREIGN KEY constraints (informational in Unity Catalog). */
		const keyRows = (where: string): Promise<Row[]> =>
			optional(`select tc.table_catalog, tc.table_schema, tc.table_name, tc.constraint_catalog, tc.constraint_schema, tc.constraint_name, tc.constraint_type, k.column_name, k.ordinal_position, k.position_in_unique_constraint
				from ${info('table_constraints')} tc join ${info('key_column_usage')} k
					on k.constraint_catalog = tc.constraint_catalog and k.constraint_schema = tc.constraint_schema and k.constraint_name = tc.constraint_name
				where tc.constraint_type in ('PRIMARY KEY', 'FOREIGN KEY') and ${where} order by tc.constraint_name, k.ordinal_position`);
		/** Foreign keys with the referenced table and columns. */
		const foreignRows = (where: string): Promise<Row[]> =>
			optional(`select k.table_catalog, k.table_schema, k.table_name, k.constraint_name as name, k.column_name, k.ordinal_position as seq,
					u.table_catalog as other_catalog, u.table_schema as other_schema, u.table_name as other_table, u.column_name as other_column
				from ${info('referential_constraints')} r
				join ${info('key_column_usage')} k on k.constraint_catalog = r.constraint_catalog and k.constraint_schema = r.constraint_schema and k.constraint_name = r.constraint_name
				join ${info('key_column_usage')} u on u.constraint_catalog = r.unique_constraint_catalog and u.constraint_schema = r.unique_constraint_schema and u.constraint_name = r.unique_constraint_name
					and u.ordinal_position = coalesce(k.position_in_unique_constraint, k.ordinal_position)
				where ${where} order by k.constraint_name, k.ordinal_position`);
		const primaryOf = (rows: Row[], table: string): string[] => rows.filter(r => text(r.constraint_type) === 'PRIMARY KEY' && text(r.table_name) === table).map(r => text(r.column_name));
		function toKeys(rows: Row[]): (ForeignKeyRef & { from: string })[] {
			const map = new Map<string, Row[]>();
			for (const r of rows) map.set(`${text(r.table_name)}\u001f${text(r.name)}`, [...(map.get(`${text(r.table_name)}\u001f${text(r.name)}`) ?? []), r]);
			return [...map.values()].map(group => {
				const sorted = [...group].sort((a, b) => toNumber(a.seq) - toNumber(b.seq));
				const first = sorted[0];
				return {
					from: text(first.table_name),
					name: text(first.name),
					schema: `${text(first.other_catalog)}.${text(first.other_schema)}`,
					table: text(first.other_table),
					columns: sorted.map(r => text(r.column_name)),
					otherColumns: sorted.map(r => text(r.other_column)),
				};
			});
		}
		const toColumn = (r: Row): ColumnInfo => ({
			name: text(r.column_name),
			type: text(r.full_data_type || r.data_type),
			nullable: /^y/i.test(text(r.is_nullable)),
			hasDefault: r.column_default !== null && r.column_default !== undefined,
			generated: false,
		});

		// Checks token, warehouse and network right away (a stopped warehouse starts here, which can take minutes).
		const start = await run('select current_catalog() as cat, current_schema() as sch');
		const version = await run('select current_version().dbsql_version as version').catch(() => [] as Row[]);
		const defaultSchema = `${text(start[0]?.cat)}.${text(start[0]?.sch)}`;

		return {
			serverVersion: `Databricks SQL ${text(version[0]?.version)}`.trim(),
			ping: async () => void (await statement('select 1', 1, CONNECT_TIMEOUT_MS * 6)),
			async listSchemas(): Promise<SchemaInfo[]> {
				const [schemas, tables] = await Promise.all([
					run(`select s.catalog_name, s.schema_name from ${info('schemata')} s where ${NOT_INTERNAL('s', 'catalog_name', 'schema_name')}`),
					run(`select t.table_catalog, t.table_schema, t.table_name, t.table_type from ${info('tables')} t where ${NOT_INTERNAL('t', 'table_catalog', 'table_schema')}`),
				]);
				const map = new Map<string, SchemaInfo>(schemas.map(r => [`${text(r.catalog_name)}.${text(r.schema_name)}`, { name: `${text(r.catalog_name)}.${text(r.schema_name)}`, tables: [] }]));
				for (const r of tables) {
					const name = `${text(r.table_catalog)}.${text(r.table_schema)}`;
					if (!map.has(name)) map.set(name, { name, tables: [] });
					map.get(name)?.tables.push({ name: text(r.table_name), kind: /VIEW/i.test(text(r.table_type)) ? 'view' : 'table', rowEstimate: 0, sizeBytes: 0 });
				}
				const list = [...map.values()];
				for (const s of list) s.tables.sort((a, b) => a.name.localeCompare(b.name));
				return list.sort((a, b) => (a.name === defaultSchema ? -1 : b.name === defaultSchema ? 1 : a.name.localeCompare(b.name)));
			},
			listObjects: async () => [],
			async tableInfo(schema: string, table: string) {
				const [kind, columns, keys] = await Promise.all([run(`select t.table_type from ${info('tables')} t where ${oneTable('t', schema, table)}`), run(COLUMNS(oneTable('c', schema, table))), keyRows(oneTable('tc', schema, table))]);
				return { kind: /VIEW/i.test(text(kind[0]?.table_type)) ? 'view' : 'table', columns: columns.map(toColumn), primaryKey: primaryOf(keys, table) };
			},
			async diagram(schema: string) {
				const s = splitSchema(schema);
				const inSchema = (alias: string): string => `${alias}.table_catalog = ${lit(s.catalog)} and ${alias}.table_schema = ${lit(s.schema)}`;
				const [columns, kinds, keys, foreign] = await Promise.all([run(COLUMNS(inSchema('c'))), run(`select t.table_name, t.table_type from ${info('tables')} t where ${inSchema('t')}`), keyRows(inSchema('tc')), foreignRows(inSchema('k'))]);
				const kindOf = new Map(kinds.map(r => [text(r.table_name), /VIEW/i.test(text(r.table_type)) ? 'view' : 'table']));
				const pk = new Set(keys.filter(r => text(r.constraint_type) === 'PRIMARY KEY').map(r => `${text(r.table_name)}\u001f${text(r.column_name)}`));
				const tables = toDiagramTables(columns.map(r => ({ ...columnRow(r), kind: kindOf.get(text(r.table_name)) ?? 'table', pk: pk.has(`${text(r.table_name)}\u001f${text(r.column_name)}`) })));
				const relations = toKeys(foreign).map((k, i) => ({ name: k.name || `fk_${i}`, from: k.from, fromColumns: k.columns, to: k.table, toSchema: k.schema, toColumns: k.otherColumns }));
				return { tables, relations };
			},
			async tableDetails(schema: string, table: string): Promise<TableDetails> {
				const s = splitSchema(schema);
				const [keys, outgoing, incoming, ddl] = await Promise.all([
					keyRows(oneTable('tc', schema, table)),
					foreignRows(oneTable('k', schema, table)),
					foreignRows(`u.table_catalog = ${lit(s.catalog)} and u.table_schema = ${lit(s.schema)} and u.table_name = ${lit(table)}`),
					statement(`show create table ${qualified(schema, table)}`, 1, 120_000).catch(() => null),
				]);
				const pk = primaryOf(keys, table);
				const foreignKeys = toKeys(outgoing).map(({ from: _from, ...k }) => k);
				const referencedBy = toKeys(incoming).map(k => ({ name: k.name, schema: schema, table: k.from, columns: k.otherColumns, otherColumns: k.columns }));
				return {
					foreignKeys,
					referencedBy,
					indexes: pk.length ? [{ name: 'PRIMARY KEY', columns: pk, unique: true, primary: true, definition: 'informational' }] : [],
					constraints: [
						...(pk.length ? [{ name: 'PRIMARY KEY', type: 'primary' as const, definition: `PRIMARY KEY (${pk.map(bt).join(', ')})` }] : []),
						...foreignKeys.map(k => ({ name: k.name, type: 'foreign' as const, definition: `FOREIGN KEY (${k.columns.map(bt).join(', ')}) REFERENCES ${qualified(k.schema, k.table)} (${k.otherColumns.map(bt).join(', ')})` })),
					],
					triggers: [],
					ddl: text(ddl?.rows[0]?.[0]),
				};
			},
			async columnCatalog() {
				return toColumnNames((await run(COLUMNS(NOT_INTERNAL('c', 'table_catalog', 'table_schema')))).map(columnRow));
			},
			async useSchema(schema: string | null) {
				if (schema === null) context = { ...(filterCatalog ? { catalog: filterCatalog } : {}) };
				else {
					const s = splitSchema(schema);
					context = { ...(s.catalog ? { catalog: s.catalog } : {}), schema: s.schema };
				}
			},
			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement) {
				const started = Date.now();
				const { columns, rows, truncated } = await statement(sql.trim().replace(/;\s*$/, ''), maxRows + 1, undefined, bound ? databricksParams(bound) : undefined);
				if (!columns.length) return queryResult([], [], started);
				// DML answers with one row of counts (num_affected_rows, num_inserted_rows): shown as the affected rows.
				if (columns[0]?.name === 'num_affected_rows' && rows.length === 1) return queryResult([], [], started, toNumber(rows[0]?.[0]));
				return queryResult(
					columns.map(c => c.name),
					rows,
					started,
					undefined,
					maxRows,
					truncated,
				);
			},
			async cancel() {
				await Promise.all([...running].map(id => call(`/api/2.0/sql/statements/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }, 10_000).catch(() => undefined)));
			},
			close: async () => undefined,
		};
	},
};
