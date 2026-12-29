import type { BoundStatement } from '../../shared/sqlParams';
import type { Connection } from '../../shared/ipc';
import { type Row } from './catalog';
import { infoSchemaCatalog } from './infoSchema';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, queryResult, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Snowflake through its SQL API (v2), logged in with a programmatic access token (stored like a
 * password). Each statement is one HTTPS request; long ones are polled, big results come in
 * partitions. The API holds no session, so there are no transactions: tables are not editable.
 */

interface RowType {
	name: string;
	type: string;
	scale?: number;
}
interface StatementResponse {
	code?: string;
	message?: string;
	statementHandle?: string;
	statementStatusUrl?: string;
	resultSetMetaData?: { numRows: number; rowType: RowType[]; partitionInfo?: { rowCount: number }[] };
	data?: (string | null)[][];
	stats?: { numRowsInserted?: number; numRowsUpdated?: number; numRowsDeleted?: number };
}

const lit = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
const dq = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const pad = (n: number, width: number = 2): string => String(n).padStart(width, '0');

/** The SQL API sends dates as days and times / timestamps as seconds since the epoch; shown as ISO text. */
export function convert(value: string | null, column: RowType): string | null {
	if (value === null) return null;
	const type = column.type.toLowerCase();
	if (type === 'date') return new Date(Number(value) * 86_400_000).toISOString().slice(0, 10);
	if (type === 'time') {
		const seconds = Number(value);
		return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(Math.floor(seconds % 60))}${value.includes('.') ? `.${value.split('.')[1]}` : ''}`;
	}
	if (type.startsWith('timestamp')) {
		// timestamp_tz: "<seconds> <offset in minutes + 1440>"
		const [seconds, offset] = value.split(' ');
		const [whole, fraction = ''] = seconds.split('.');
		const shift = offset !== undefined ? Number(offset) - 1440 : 0;
		const date = new Date((Number(whole) + shift * 60) * 1000);
		const text = `${date.toISOString().slice(0, 19).replace('T', ' ')}${/[1-9]/.test(fraction) ? `.${fraction.replace(/0+$/, '')}` : ''}`;
		if (offset === undefined) return text;
		const sign = shift < 0 ? '-' : '+';
		return `${text} ${sign}${pad(Math.floor(Math.abs(shift) / 60))}:${pad(Math.abs(shift) % 60)}`;
	}
	return value;
}

/** `?` bindings of the SQL API, numbered from 1. Dates go as text, which Snowflake casts where a date is expected. */
function snowflakeBindings(bound: BoundStatement): Record<string, { type: string; value: string | null }> {
	return Object.fromEntries(
		bound.values.map((v, i) => {
			if (Array.isArray(v)) throw new Error('Snowflake cannot bind a list here. Use one parameter per value, e.g. in (:a, :b)');
			const type = typeof v === 'boolean' ? 'BOOLEAN' : typeof v === 'number' ? (Number.isInteger(v) ? 'FIXED' : 'REAL') : bound.types[i] === 'number' ? 'FIXED' : 'TEXT';
			return [String(i + 1), { type, value: v === null ? null : String(v) }];
		}),
	);
}

export const snowflakeDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const account = (endpoint.host ?? connection.host ?? '')
			.trim()
			.replace(/^https?:\/\//, '')
			.replace(/\/.*$/, '');
		if (!account) throw new Error('Enter the account, e.g. myorg-myaccount.snowflakecomputing.com');
		const host = account.includes('.') ? account : `${account}.snowflakecomputing.com`;
		const base = `https://${host}/api/v2/statements`;
		const token = endpoint.password ?? '';
		if (!token) throw new Error('A programmatic access token is needed (Snowflake: Settings → Authentication)');
		const headers = {
			Authorization: `Bearer ${token}`,
			'X-Snowflake-Authorization-Token-Type': 'PROGRAMMATIC_ACCESS_TOKEN',
			'Content-Type': 'application/json',
			Accept: 'application/json',
			'User-Agent': 'tystie/1.0',
		};
		const context = {
			...(connection.database ? { database: connection.database } : {}),
			...(param(connection, 'warehouse') ? { warehouse: param(connection, 'warehouse') } : {}),
			...(param(connection, 'role') ? { role: param(connection, 'role') } : {}),
			...(param(connection, 'schema') ? { schema: param(connection, 'schema') } : {}),
		};
		const running = new Set<string>();

		async function call(url: string, init: RequestInit, timeout: number): Promise<StatementResponse> {
			const response = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(timeout) });
			const body = (await response.json().catch(() => ({}))) as StatementResponse;
			if (response.status === 401 || response.status === 403) throw new Error(body.message || 'Snowflake refused the token (expired, or not allowed for this user / network policy)');
			if (!response.ok && response.status !== 202) throw new Error(body.message || `HTTP ${response.status}`);
			return body;
		}

		/** Runs one statement and reads up to `limit` rows (more partitions are fetched as needed). */
		async function statement(
			sql: string,
			limit: number,
			timeout: number = 15 * 60_000,
			bindings?: Record<string, { type: string; value: string | null }>,
		): Promise<{ columns: RowType[]; rows: (string | null)[][]; total: number; affected?: number }> {
			let result = await call(
				`${base}?requestId=${crypto.randomUUID()}`,
				{ method: 'POST', body: JSON.stringify({ statement: sql, timeout: Math.round(timeout / 1000), ...context, ...(bindings ? { bindings } : {}), parameters: { MULTI_STATEMENT_COUNT: '1', QUERY_TAG: 'tystie' } }) },
				timeout + 10_000,
			);
			const handle = result.statementHandle;
			if (handle) running.add(handle);
			try {
				// 202: still running; poll until it is done.
				while (!result.resultSetMetaData && result.statementStatusUrl && handle) {
					await new Promise(resolve => setTimeout(resolve, 500));
					result = await call(`https://${host}${result.statementStatusUrl}`, { method: 'GET' }, 60_000);
				}
			} finally {
				if (handle) running.delete(handle);
			}
			const meta = result.resultSetMetaData;
			const columns = meta?.rowType ?? [];
			const rows = [...(result.data ?? [])];
			for (let partition = 1; partition < (meta?.partitionInfo?.length ?? 0) && rows.length < limit && handle; partition++) {
				const next = await call(`${base}/${handle}?partition=${partition}`, { method: 'GET' }, 120_000);
				rows.push(...(next.data ?? []));
			}
			const stats = result.stats;
			const affected = stats ? (stats.numRowsInserted ?? 0) + (stats.numRowsUpdated ?? 0) + (stats.numRowsDeleted ?? 0) : undefined;
			return { columns, rows: rows.slice(0, limit).map(r => r.map((v, i) => convert(v, columns[i]))), total: meta?.numRows ?? rows.length, affected };
		}
		// Catalog rows as objects with lower-case keys (Snowflake reports unquoted names in upper case).
		const run = async (sql: string): Promise<Row[]> => {
			const { columns, rows } = await statement(sql, 200_000, 120_000);
			return rows.map(r => Object.fromEntries(columns.map((c, i) => [c.name.toLowerCase(), r[i]])));
		};

		const info = await run('select current_version() as version, current_database() as db, current_schema() as sch');
		const database = String(info[0]?.db ?? '');
		if (!database) throw new Error('Enter a database: Snowflake lists tables per database');

		const catalog = infoSchemaCatalog(run, {
			hidden: ['information_schema'],
			defaultSchema: String(info[0]?.sch ?? 'PUBLIC'),
			literal: lit,
			tableStats: () => run(`select table_schema as "schema", table_name as name, row_count as "rows", bytes as "size" from information_schema.tables`),
			ddl: async (schema, table) => String(Object.values((await run(`select get_ddl('table', ${lit(`${dq(database)}.${dq(schema)}.${dq(table)}`)}) as ddl`))[0] ?? {})[0] ?? ''),
			groups: () =>
				run(`select function_schema as "schema", 'function' as kind, function_name as name, argument_signature as detail from information_schema.functions
					union all select procedure_schema, 'procedure', procedure_name, argument_signature from information_schema.procedures
					union all select sequence_schema, 'sequence', sequence_name, null from information_schema.sequences`),
		});

		return {
			serverVersion: `Snowflake ${String(info[0]?.version ?? '')}`.trim(),
			ping: async () => void (await statement('select 1', 1, CONNECT_TIMEOUT_MS)),
			listSchemas: () => catalog.schemas(),
			listObjects: () => catalog.objects(),
			tableInfo: (schema, table) => catalog.tableInfo(schema, table),
			diagram: schema => catalog.diagram(schema),
			tableDetails: (schema, table) => catalog.tableDetails(schema, table),
			columnCatalog: () => catalog.columns(),
			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement) {
				const started = Date.now();
				const { columns, rows, total, affected } = await statement(sql.trim().replace(/;\s*$/, ''), maxRows + 1, undefined, bound ? snowflakeBindings(bound) : undefined);
				if (!columns.length) return queryResult([], [], started, affected);
				// DML answers with one row of counts ("number of rows inserted"): shown as the affected rows.
				if (affected !== undefined && /^number of rows/i.test(columns[0]?.name ?? '')) return queryResult([], [], started, affected);
				return queryResult(
					columns.map(c => c.name),
					rows,
					started,
					undefined,
					maxRows,
					total > maxRows,
				);
			},
			async cancel() {
				await Promise.all([...running].map(handle => call(`${base}/${handle}/cancel`, { method: 'POST', body: '{}' }, 10_000).catch(() => undefined)));
			},
			close: async () => undefined,
		};
	},
};
