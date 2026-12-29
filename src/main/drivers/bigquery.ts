import { GoogleAuth } from 'google-auth-library';
import { isDateOnly, type BindValue, type BoundStatement, type ParamType } from '../../shared/sqlParams';
import type { ColumnInfo, Connection, ForeignKeyRef, SchemaInfo, TableDetails } from '../../shared/ipc';
import { toColumnNames, toDiagramTables } from './catalog';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, queryResult, toNumber, type Driver, type DriverSession } from './types';

/**
 * Google BigQuery through its REST API, logged in with the Google account (application default
 * credentials: `gcloud auth application-default login`). The connection's database is the project;
 * datasets are shown as schemas. Queries run as jobs (polled until done); there are no transactions
 * across requests, so tables are not editable. `apiEndpoint` points at an emulator (no login then).
 */

interface Field {
	name: string;
	type: string;
	mode?: 'NULLABLE' | 'REQUIRED' | 'REPEATED';
	fields?: Field[];
	description?: string;
	defaultValueExpression?: string;
}
interface Cell {
	v: unknown;
}
interface QueryResponse {
	jobComplete?: boolean;
	jobReference?: { jobId: string; location?: string };
	schema?: { fields: Field[] };
	rows?: { f: Cell[] }[];
	totalRows?: string;
	numDmlAffectedRows?: string;
	pageToken?: string;
}
interface TableResource {
	type?: string;
	numRows?: string;
	numBytes?: string;
	schema?: { fields: Field[] };
	view?: { query: string };
	tableConstraints?: {
		primaryKey?: { columns: string[] };
		foreignKeys?: { name?: string; referencedTable: { projectId: string; datasetId: string; tableId: string }; columnReferences: { referencingColumn: string; referencedColumn: string }[] }[];
	};
}

const SCOPES = ['https://www.googleapis.com/auth/bigquery'];
const bt = (name: string): string => `\`${name.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``;
const lit = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** Type as in DDL: ARRAY<…> for repeated fields, STRUCT<…> for records. */
function typeOf(field: Field): string {
	const inner =
		field.type === 'RECORD' || field.type === 'STRUCT'
			? `STRUCT<${(field.fields ?? []).map(f => `${f.name} ${typeOf(f)}`).join(', ')}>`
			: field.type === 'INTEGER'
				? 'INT64'
				: field.type === 'FLOAT'
					? 'FLOAT64'
					: field.type === 'BOOLEAN'
						? 'BOOL'
						: field.type;
	return field.mode === 'REPEATED' ? `ARRAY<${inner}>` : inner;
}

/** A REST cell → display text: timestamps as ISO, arrays and records as JSON. */
function convert(cell: unknown, field: Field): unknown {
	if (cell === null || cell === undefined) return null;
	if (field.mode === 'REPEATED') return (cell as Cell[]).map(c => convert(c.v, { ...field, mode: 'NULLABLE' }));
	if (field.type === 'RECORD' || field.type === 'STRUCT') {
		const values = (cell as { f: Cell[] }).f;
		return Object.fromEntries((field.fields ?? []).map((f, i) => [f.name, convert(values[i]?.v, f)]));
	}
	if (field.type === 'TIMESTAMP') {
		const seconds = Number(cell);
		if (!Number.isFinite(seconds)) return cell;
		const micros = String(cell).split('.')[1]?.padEnd(6, '0').slice(0, 6) ?? '000000';
		return `${new Date(Math.floor(seconds) * 1000).toISOString().slice(0, 19).replace('T', ' ')}${micros !== '000000' ? `.${micros.replace(/0+$/, '')}` : ''} UTC`;
	}
	return cell;
}

/** BigQuery's type for a value as entered: dates as DATE, with a time as TIMESTAMP; NULL as a typed STRING. */
function bigqueryType(type: ParamType, value: BindValue): string {
	if (type === 'number') return typeof value === 'number' && Number.isInteger(value) ? 'INT64' : typeof value === 'number' ? 'FLOAT64' : 'NUMERIC';
	if (type === 'boolean') return 'BOOL';
	if (type === 'datetime') return isDateOnly(String(value)) ? 'DATE' : 'TIMESTAMP';
	return 'STRING';
}

/** Positional `?` parameters of jobs.query. */
function bigqueryParameters(bound: BoundStatement): unknown[] {
	return bound.values.map((v, i) => {
		if (Array.isArray(v)) {
			const element = v.length && v.every(x => typeof x === 'number') ? (v.every(x => Number.isInteger(x)) ? 'INT64' : 'FLOAT64') : 'STRING';
			return { parameterType: { type: 'ARRAY', arrayType: { type: element } }, parameterValue: { arrayValues: v.map(x => ({ value: String(x) })) } };
		}
		return { parameterType: { type: bigqueryType(bound.types[i], v) }, parameterValue: v === null ? {} : { value: String(v) } };
	});
}

export const bigqueryDriver: Driver = {
	async open(connection: Connection): Promise<DriverSession> {
		const project = connection.database.trim();
		if (!project) throw new Error('Enter the Google Cloud project that holds the datasets');
		const location = param(connection, 'location') || undefined;
		const emulator = param(connection, 'apiEndpoint')?.replace(/\/+$/, '');
		const root = `${emulator ?? 'https://bigquery.googleapis.com'}/bigquery/v2/projects/${encodeURIComponent(project)}`;
		const auth = emulator ? null : new GoogleAuth({ scopes: SCOPES });
		const running = new Map<string, string | undefined>();

		async function api<T>(path: string, init: { method?: string; body?: unknown } = {}, timeout: number = 120_000): Promise<T> {
			const headers: Record<string, string> = { 'Content-Type': 'application/json' };
			if (auth) {
				const client = await auth.getClient();
				// google-auth-library 10+ returns a Headers object (Object.assign would copy nothing, and the call would go out without a login).
				new Headers((await client.getRequestHeaders()) as HeadersInit).forEach((value, key) => (headers[key] = value));
			}
			const response = await fetch(`${root}${path}`, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body), signal: AbortSignal.timeout(timeout) });
			const body = (await response.json().catch(() => ({}))) as T & { error?: { message?: string } };
			if (!response.ok) throw new Error(body.error?.message ?? `HTTP ${response.status}`);
			return body;
		}
		/** Every page of a list call (datasets, tables). */
		async function all<T>(path: string, key: string): Promise<T[]> {
			const items: T[] = [];
			let token: string | undefined;
			do {
				const page = await api<Record<string, unknown> & { nextPageToken?: string }>(`${path}${path.includes('?') ? '&' : '?'}maxResults=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`);
				items.push(...((page[key] as T[] | undefined) ?? []));
				token = page.nextPageToken;
			} while (token);
			return items;
		}

		/** Runs a query job and waits for it; up to `limit` rows of the first pages. */
		async function runQuery(sql: string, limit: number, timeout: number = 15 * 60_000, bound?: BoundStatement): Promise<{ fields: Field[]; rows: unknown[][]; total: number; affected?: number }> {
			const requestId = crypto.randomUUID();
			const parameters = bound ? { parameterMode: 'POSITIONAL', queryParameters: bigqueryParameters(bound) } : {};
			let result = await api<QueryResponse>(
				'/queries',
				{ method: 'POST', body: { query: sql, useLegacySql: false, maxResults: Math.min(limit, 10_000), timeoutMs: 10_000, requestId, ...parameters, ...(location ? { location } : {}) } },
				timeout,
			);
			const job = result.jobReference;
			if (job) running.set(job.jobId, job.location);
			try {
				while (!result.jobComplete && job) {
					result = await api<QueryResponse>(`/queries/${encodeURIComponent(job.jobId)}?timeoutMs=10000&maxResults=${Math.min(limit, 10_000)}${job.location ? `&location=${encodeURIComponent(job.location)}` : ''}`, {}, 60_000);
				}
			} finally {
				if (job) running.delete(job.jobId);
			}
			const fields = result.schema?.fields ?? [];
			const rows = [...(result.rows ?? [])];
			let token = result.pageToken;
			while (token && rows.length < limit && job) {
				const next = await api<QueryResponse>(
					`/queries/${encodeURIComponent(job.jobId)}?maxResults=${Math.min(limit - rows.length, 10_000)}&pageToken=${encodeURIComponent(token)}${job.location ? `&location=${encodeURIComponent(job.location)}` : ''}`,
				);
				rows.push(...(next.rows ?? []));
				token = next.pageToken;
			}
			return {
				fields,
				rows: rows.slice(0, limit).map(r => r.f.map((c, i) => convert(c.v, fields[i]))),
				total: toNumber(result.totalRows) || rows.length,
				affected: result.numDmlAffectedRows !== undefined ? toNumber(result.numDmlAffectedRows) : undefined,
			};
		}

		const tableOf = (dataset: string, table: string): Promise<TableResource> => api<TableResource>(`/datasets/${encodeURIComponent(dataset)}/tables/${encodeURIComponent(table)}`);
		const columnsOf = (fields: Field[]): ColumnInfo[] => fields.map(f => ({ name: f.name, type: typeOf(f), nullable: f.mode !== 'REQUIRED', hasDefault: !!f.defaultValueExpression, generated: false }));
		/** At most `width` requests at a time (one per table for the diagram). */
		async function pooled<T, R>(items: T[], width: number, task: (item: T) => Promise<R>): Promise<R[]> {
			const out: R[] = new Array(items.length);
			let next = 0;
			await Promise.all(
				Array.from({ length: Math.min(width, items.length) }, async () => {
					while (next < items.length) {
						const i = next++;
						out[i] = await task(items[i]);
					}
				}),
			);
			return out;
		}
		const listTables = (dataset: string) => all<{ tableReference: { tableId: string }; type: string }>(`/datasets/${encodeURIComponent(dataset)}/tables`, 'tables');
		const isView = (type: string | undefined): boolean => /VIEW/.test(type ?? '');

		// Checks access to the project right away (wrong project, missing login, no permission).
		const datasetsAtStart = await all<{ datasetReference: { datasetId: string } }>('/datasets', 'datasets').catch((err: Error) => {
			if (/Could not load the default credentials/i.test(err.message)) throw new Error('No Google login found: run `gcloud auth application-default login`');
			throw err;
		});
		void datasetsAtStart;

		return {
			serverVersion: emulator ? 'BigQuery emulator' : 'Google BigQuery',
			ping: async () => void (await api('/datasets?maxResults=1', {}, CONNECT_TIMEOUT_MS)),
			async listSchemas(): Promise<SchemaInfo[]> {
				const datasets = await all<{ datasetReference: { datasetId: string } }>('/datasets', 'datasets');
				const out = await pooled(datasets, 8, async d => {
					const name = d.datasetReference.datasetId;
					const tables = await listTables(name).catch(() => []);
					return {
						name,
						tables: tables.map(t => ({ name: t.tableReference.tableId, kind: isView(t.type) ? ('view' as const) : ('table' as const), rowEstimate: 0, sizeBytes: 0 })).sort((a, b) => a.name.localeCompare(b.name)),
					};
				});
				return out.sort((a, b) => a.name.localeCompare(b.name));
			},
			listObjects: async () => [],
			async tableInfo(schema: string, table: string) {
				const t = await tableOf(schema, table);
				return { kind: isView(t.type) ? 'view' : 'table', columns: columnsOf(t.schema?.fields ?? []), primaryKey: t.tableConstraints?.primaryKey?.columns ?? [] };
			},
			async diagram(schema: string) {
				const tables = await listTables(schema);
				const resources = await pooled(tables, 8, t => tableOf(schema, t.tableReference.tableId).catch(() => ({}) as TableResource));
				const rows = tables.flatMap((t, i) => {
					const r = resources[i];
					const pk = new Set(r.tableConstraints?.primaryKey?.columns ?? []);
					return (r.schema?.fields ?? []).map((f, pos) => ({ table: t.tableReference.tableId, kind: isView(r.type) ? 'view' : 'table', name: f.name, type: typeOf(f), nullable: f.mode !== 'REQUIRED', pk: pk.has(f.name), pos }));
				});
				const relations = tables.flatMap((t, i) =>
					(resources[i].tableConstraints?.foreignKeys ?? []).map((k, n) => ({
						name: k.name ?? `fk_${t.tableReference.tableId}_${n}`,
						from: t.tableReference.tableId,
						fromColumns: k.columnReferences.map(c => c.referencingColumn),
						to: k.referencedTable.tableId,
						toSchema: k.referencedTable.datasetId,
						toColumns: k.columnReferences.map(c => c.referencedColumn),
					})),
				);
				return { tables: toDiagramTables(rows), relations };
			},
			async tableDetails(schema: string, table: string): Promise<TableDetails> {
				const [t, ddl] = await Promise.all([tableOf(schema, table), runQuery(`select ddl from ${bt(`${project}.${schema}`)}.INFORMATION_SCHEMA.TABLES where table_name = ${lit(table)}`, 1, 60_000).catch(() => null)]);
				const foreignKeys: ForeignKeyRef[] = (t.tableConstraints?.foreignKeys ?? []).map((k, n) => ({
					name: k.name ?? `fk_${n}`,
					schema: k.referencedTable.datasetId,
					table: k.referencedTable.tableId,
					columns: k.columnReferences.map(c => c.referencingColumn),
					otherColumns: k.columnReferences.map(c => c.referencedColumn),
				}));
				const pk = t.tableConstraints?.primaryKey?.columns ?? [];
				const fields = t.schema?.fields ?? [];
				const built = t.view
					? `CREATE VIEW ${bt(`${project}.${schema}.${table}`)} AS\n${t.view.query}`
					: `CREATE TABLE ${bt(`${project}.${schema}.${table}`)} (\n${fields.map(f => `\t${bt(f.name)} ${typeOf(f)}${f.mode === 'REQUIRED' ? ' NOT NULL' : ''}${f.defaultValueExpression ? ` DEFAULT ${f.defaultValueExpression}` : ''}`).join(',\n')}${pk.length ? `,\n\tPRIMARY KEY (${pk.map(bt).join(', ')}) NOT ENFORCED` : ''}\n);`;
				return {
					foreignKeys,
					referencedBy: [],
					indexes: pk.length ? [{ name: 'PRIMARY KEY', columns: pk, unique: true, primary: true, definition: 'NOT ENFORCED' }] : [],
					constraints: [
						...(pk.length ? [{ name: 'PRIMARY KEY', type: 'primary' as const, definition: `PRIMARY KEY (${pk.map(bt).join(', ')}) NOT ENFORCED` }] : []),
						...foreignKeys.map(k => ({ name: k.name, type: 'foreign' as const, definition: `FOREIGN KEY (${k.columns.map(bt).join(', ')}) REFERENCES ${bt(`${k.schema}.${k.table}`)} (${k.otherColumns.map(bt).join(', ')}) NOT ENFORCED` })),
					],
					triggers: [],
					ddl: String(ddl?.rows[0]?.[0] ?? '') || built,
				};
			},
			async columnCatalog() {
				const datasets = await all<{ datasetReference: { datasetId: string } }>('/datasets', 'datasets');
				const perDataset = await pooled(datasets.slice(0, 50), 4, async d => {
					const name = d.datasetReference.datasetId;
					const tables = await listTables(name).catch(() => []);
					const resources = await pooled(tables.slice(0, 200), 8, t => tableOf(name, t.tableReference.tableId).catch(() => ({}) as TableResource));
					return tables.flatMap((t, i) => (resources[i]?.schema?.fields ?? []).map(f => ({ schema: name, table: t.tableReference.tableId, name: f.name, type: typeOf(f), nullable: f.mode !== 'REQUIRED' })));
				});
				return toColumnNames(perDataset.flat());
			},
			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement) {
				const started = Date.now();
				const { fields, rows, total, affected } = await runQuery(sql.trim().replace(/;\s*$/, ''), maxRows + 1, undefined, bound);
				if (!fields.length) return queryResult([], [], started, affected);
				return queryResult(
					fields.map(f => f.name),
					rows,
					started,
					undefined,
					maxRows,
					total > maxRows,
				);
			},
			async cancel() {
				await Promise.all([...running].map(([id, loc]) => api(`/jobs/${encodeURIComponent(id)}/cancel${loc ? `?location=${encodeURIComponent(loc)}` : ''}`, { method: 'POST' }, 10_000).catch(() => undefined)));
			},
			close: async () => undefined,
		};
	},
};
