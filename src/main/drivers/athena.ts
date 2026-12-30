import {
	AthenaClient,
	BatchGetQueryExecutionCommand,
	GetQueryExecutionCommand,
	GetQueryResultsCommand,
	GetTableMetadataCommand,
	GetWorkGroupCommand,
	ListDatabasesCommand,
	ListDataCatalogsCommand,
	ListQueryExecutionsCommand,
	ListTableMetadataCommand,
	StartQueryExecutionCommand,
	StopQueryExecutionCommand,
	type QueryExecution,
	type TableMetadata,
} from '@aws-sdk/client-athena';
import { fromIni, fromNodeProviderChain } from '@aws-sdk/credential-providers';
import type { ColumnInfo, Connection, QueryResult, SchemaInfo, TableDetails } from '../../shared/ipc';
import type { BoundStatement } from '../../shared/sqlParams';
import { toSessions, type Activity } from './activity';
import { toColumnNames, toDiagramTables } from './catalog';
import { boundLiterals, bytesText, eachLimit, qualified, splitSchema } from './trinoCommon';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, queryResult, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Amazon Athena through the AWS SDK. A statement is started, polled until it is done, then its rows
 * are read in pages of 1000 (GetQueryResults; the first row of a SELECT repeats the column names and
 * is dropped). Cancel is StopQueryExecution. Each result says how much data was scanned and what
 * that costs (Athena bills per TB scanned, at least 10 MB per query).
 *
 * The explorer's schemas are `catalog.database` from Athena's own catalog API (ListDataCatalogs,
 * ListDatabases, ListTableMetadata), so no Glue permissions beyond Athena's are needed. Tables are
 * files in S3 without keys: not edited in the grid.
 */

/** Databases listed at most per catalog, tables at most per database. */
const MAX_DATABASES = 300;
const MAX_TABLES = 3000;
/** Athena's price per TB scanned in most regions (USD), and the 10 MB minimum per query. */
const USD_PER_TB = 5;
const MIN_BILLED = 10 * 1000 * 1000;
const QUERY_ID = /^[0-9a-f-]{36}$/i;
const DONE = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED']);

/** AWS errors as one line, with the hints that help most. */
function friendly(err: unknown): Error {
	const e = err as { name?: string; message?: string };
	const name = e.name ?? '';
	if (/CredentialsProviderError|ExpiredToken|InvalidClientTokenId|UnrecognizedClient|InvalidSignature/.test(name)) return new Error(`AWS login failed: ${e.message ?? name}`);
	if (/AccessDenied/.test(name)) return new Error(`Access denied: ${e.message ?? name}`);
	if (/output location|OutputLocation/i.test(e.message ?? '')) return new Error(`${e.message} Enter an S3 output location in the connection, or set one in the workgroup.`);
	return err instanceof Error ? err : new Error(String(err));
}

/** What a result's scan cost, as a notice. */
export function scanNotice(execution: QueryExecution | undefined): string | null {
	const stats = execution?.Statistics;
	if (!stats || stats.DataScannedInBytes === undefined) return null;
	const scanned = stats.DataScannedInBytes;
	const billed = scanned > 0 ? Math.max(scanned, MIN_BILLED) : 0;
	const usd = (billed / 1e12) * USD_PER_TB;
	const cost = billed ? ` (billed ${bytesText(billed)}, about ${usd < 0.01 ? usd.toFixed(5) : usd.toFixed(2)} USD at ${USD_PER_TB} USD per TB)` : '';
	const engine = stats.EngineExecutionTimeInMillis !== undefined ? `. Engine time ${(stats.EngineExecutionTimeInMillis / 1000).toFixed(1)} s` : '';
	const reused = stats.ResultReuseInformation?.ReusedPreviousResult ? '. Result reused from an earlier run' : '';
	return `Data scanned ${bytesText(scanned)}${cost}${engine}${reused}.`;
}

export const athenaDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = (endpoint.host ?? connection.host ?? '').trim();
		const port = endpoint.port ?? connection.port ?? 443;
		const region = connection.database?.trim() || /athena[.-](?:fips\.)?([a-z0-9-]+)\.amazonaws\.com/.exec(host)?.[1] || 'us-east-1';
		const profile = param(connection, 'profile');
		const workgroup = param(connection, 'workgroup')?.trim() || 'primary';
		// Without one the workgroup's own applies (and an enforced workgroup setting always wins).
		const outputLocation = param(connection, 'outputLocation')?.trim() || undefined;
		const defaultCatalog = param(connection, 'catalog')?.trim() || 'AwsDataCatalog';
		const client = new AthenaClient({
			region,
			// AWS endpoints speak HTTPS on 443; a mock or proxy on another port plain HTTP.
			...(host ? { endpoint: `${port === 443 ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}${port === 443 ? '' : `:${port}`}` } : {}),
			credentials: connection.auth === 'password' ? { accessKeyId: connection.user ?? '', secretAccessKey: endpoint.password ?? '' } : profile ? fromIni({ profile }) : fromNodeProviderChain(),
			requestHandler: { requestTimeout: 60_000, connectionTimeout: CONNECT_TIMEOUT_MS },
			maxAttempts: 3,
		});
		const send = async <T>(work: () => Promise<T>): Promise<T> => {
			try {
				return await work();
			} catch (err) {
				throw friendly(err);
			}
		};

		let context: { catalog: string; database?: string } = { catalog: defaultCatalog, database: param(connection, 'schema')?.trim() || undefined };
		const running = new Set<string>();

		// The workgroup checks the login and says which engine runs and where results go.
		let engine = '';
		try {
			const wg = await client.send(new GetWorkGroupCommand({ WorkGroup: workgroup }));
			const config = wg.WorkGroup?.Configuration;
			engine = config?.EngineVersion?.EffectiveEngineVersion ?? config?.EngineVersion?.SelectedEngineVersion ?? '';
			if (wg.WorkGroup?.State === 'DISABLED') throw new Error(`The workgroup ${workgroup} is disabled`);
		} catch (err) {
			const e = friendly(err);
			// Without the right to read the workgroup: the catalog list checks the login instead.
			if (!/Access denied/.test(e.message)) throw e;
			await send(() => client.send(new ListDataCatalogsCommand({ MaxResults: 1 })));
		}

		interface Ran {
			columns: string[];
			rows: (string | null)[][];
			truncated: boolean;
			execution?: QueryExecution;
		}
		/** Runs one statement and reads up to `limit` rows. */
		async function execute(sql: string, limit: number, options: { parameters?: string[]; timeoutMs?: number; at?: { catalog: string; database?: string } } = {}): Promise<Ran> {
			const at = options.at ?? context;
			const started = await send(() =>
				client.send(
					new StartQueryExecutionCommand({
						QueryString: sql,
						WorkGroup: workgroup,
						QueryExecutionContext: { Catalog: at.catalog, ...(at.database ? { Database: at.database } : {}) },
						...(outputLocation ? { ResultConfiguration: { OutputLocation: outputLocation } } : {}),
						...(options.parameters?.length ? { ExecutionParameters: options.parameters } : {}),
					}),
				),
			);
			const id = started.QueryExecutionId;
			if (!id) throw new Error('Athena did not start the query');
			running.add(id);
			const deadline = options.timeoutMs ? Date.now() + options.timeoutMs : Infinity;
			let execution: QueryExecution | undefined;
			try {
				for (let wait = 100; ; wait = Math.min(1000, wait * 1.5)) {
					execution = (await send(() => client.send(new GetQueryExecutionCommand({ QueryExecutionId: id })))).QueryExecution;
					if (DONE.has(execution?.Status?.State ?? '')) break;
					if (Date.now() > deadline) {
						await client.send(new StopQueryExecutionCommand({ QueryExecutionId: id })).catch(() => undefined);
						throw new Error('The query took too long and was cancelled');
					}
					await new Promise(resolve => setTimeout(resolve, wait));
				}
			} finally {
				running.delete(id);
			}
			const state = execution?.Status?.State;
			if (state === 'FAILED') throw new Error(execution?.Status?.AthenaError?.ErrorMessage || execution?.Status?.StateChangeReason || 'The query failed');
			if (state === 'CANCELLED') throw new Error('The query was cancelled');
			const out: Ran = { columns: [], rows: [], truncated: false, execution };
			let token: string | undefined;
			let first = true;
			do {
				const page = await send(() => client.send(new GetQueryResultsCommand({ QueryExecutionId: id, MaxResults: 1000, ...(token ? { NextToken: token } : {}) })));
				if (first) out.columns = (page.ResultSet?.ResultSetMetadata?.ColumnInfo ?? []).map(c => c.Label ?? c.Name ?? '');
				let rows = (page.ResultSet?.Rows ?? []).map(r => (r.Data ?? []).map(d => d.VarCharValue ?? null));
				// A SELECT's first row holds the column names.
				if (first && execution?.StatementType === 'DML' && rows.length && rows[0].length === out.columns.length && rows[0].every((v, i) => v === out.columns[i])) rows = rows.slice(1);
				first = false;
				for (const row of rows) {
					if (out.rows.length >= limit) {
						out.truncated = true;
						break;
					}
					out.rows.push(row);
				}
				token = page.NextToken;
			} while (token && !out.truncated);
			if (token) out.truncated = true;
			return out;
		}

		// The catalog: data catalogs → databases → tables with their columns, kept until the next listing.
		const tablesOf = new Map<string, TableMetadata[]>();
		async function listCatalogs(): Promise<string[]> {
			const names: string[] = [];
			let token: string | undefined;
			try {
				do {
					const page = await client.send(new ListDataCatalogsCommand({ MaxResults: 50, ...(token ? { NextToken: token } : {}) }));
					names.push(...(page.DataCatalogsSummary ?? []).map(c => c.CatalogName ?? '').filter(Boolean));
					token = page.NextToken;
				} while (token && names.length < 200);
			} catch {
				// Not allowed to list them: the connection's catalog only.
			}
			return names.length ? names : [defaultCatalog];
		}
		async function listDatabases(catalog: string): Promise<string[]> {
			const names: string[] = [];
			let token: string | undefined;
			do {
				const page = await send(() => client.send(new ListDatabasesCommand({ CatalogName: catalog, MaxResults: 50, ...(token ? { NextToken: token } : {}) })));
				names.push(...(page.DatabaseList ?? []).map(d => d.Name ?? '').filter(Boolean));
				token = page.NextToken;
			} while (token && names.length < MAX_DATABASES);
			return names;
		}
		async function listTables(catalog: string, database: string): Promise<TableMetadata[]> {
			const out: TableMetadata[] = [];
			let token: string | undefined;
			do {
				const page = await send(() => client.send(new ListTableMetadataCommand({ CatalogName: catalog, DatabaseName: database, MaxResults: 50, ...(token ? { NextToken: token } : {}) })));
				out.push(...(page.TableMetadataList ?? []));
				token = page.NextToken;
			} while (token && out.length < MAX_TABLES);
			tablesOf.set(`${catalog}.${database}`, out);
			return out;
		}
		const tablesIn = async (schema: string): Promise<TableMetadata[]> => {
			const s = splitSchema(schema);
			return tablesOf.get(schema) ?? listTables(s.catalog || defaultCatalog, s.schema);
		};
		const isView = (t: TableMetadata | undefined): boolean => /VIEW/i.test(t?.TableType ?? '');
		const columnsOf = (t: TableMetadata): ColumnInfo[] => [...(t.Columns ?? []), ...(t.PartitionKeys ?? [])].map(c => ({ name: c.Name ?? '', type: c.Type ?? '', nullable: true, hasDefault: false, generated: false }));
		async function metadata(schema: string, table: string): Promise<TableMetadata | undefined> {
			const s = splitSchema(schema);
			try {
				return (await client.send(new GetTableMetadataCommand({ CatalogName: s.catalog || defaultCatalog, DatabaseName: s.schema, TableName: table }))).TableMetadata;
			} catch {
				return (await tablesIn(schema)).find(t => t.Name === table);
			}
		}

		async function listSchemas(): Promise<SchemaInfo[]> {
			tablesOf.clear();
			let failure: unknown = null;
			const perCatalog = await eachLimit(await listCatalogs(), 3, async catalog => {
				const databases = await listDatabases(catalog).catch((err: unknown) => {
					// A federated catalog whose connector is gone is left out, the default catalog's error is shown.
					if (catalog === defaultCatalog) failure = err;
					return [] as string[];
				});
				return eachLimit(databases, 6, async database => {
					const tables = await listTables(catalog, database).catch(() => [] as TableMetadata[]);
					return {
						name: `${catalog}.${database}`,
						tables: tables.map(t => ({ name: t.Name ?? '', kind: isView(t) ? ('view' as const) : ('table' as const), rowEstimate: 0, sizeBytes: 0 })).sort((a, b) => a.name.localeCompare(b.name)),
					};
				});
			});
			const list = perCatalog.flat();
			if (!list.length && failure) throw failure;
			const first = context.database ? `${context.catalog}.${context.database}` : '';
			return list.sort((a, b) => (a.name === first ? -1 : b.name === first ? 1 : a.name.localeCompare(b.name)));
		}

		const activity: Activity = {
			async sessions() {
				const ids = (await send(() => client.send(new ListQueryExecutionsCommand({ WorkGroup: workgroup, MaxResults: 50 })))).QueryExecutionIds ?? [];
				if (!ids.length) return [];
				const found = (await send(() => client.send(new BatchGetQueryExecutionCommand({ QueryExecutionIds: ids })))).QueryExecutions ?? [];
				return toSessions(
					found
						.filter(q => q.Status?.State === 'QUEUED' || q.Status?.State === 'RUNNING')
						.map(q => ({
							id: q.QueryExecutionId,
							user_name: '',
							client: '',
							db: [q.QueryExecutionContext?.Catalog, q.QueryExecutionContext?.Database].filter(Boolean).join('.'),
							application: q.WorkGroup ?? workgroup,
							state: q.Status?.State?.toLowerCase(),
							wait: q.Status?.State === 'QUEUED' ? 'queued' : '',
							started: q.Status?.SubmissionDateTime ?? null,
							duration_ms: q.Status?.SubmissionDateTime ? Date.now() - new Date(q.Status.SubmissionDateTime).getTime() : null,
							query: q.Query,
						})),
				);
			},
			stop: async (id: string) => {
				if (!QUERY_ID.test(id)) throw new Error('Invalid query id');
				await send(() => client.send(new StopQueryExecutionCommand({ QueryExecutionId: id })));
			},
		};

		return {
			serverVersion: `Amazon Athena${engine ? ` (${engine})` : ''}`,
			ping: async () => void (await send(() => client.send(new ListDataCatalogsCommand({ MaxResults: 1 })))),
			listSchemas,
			listObjects: async () => [],
			async tableInfo(schema: string, table: string) {
				const t = await metadata(schema, table);
				if (!t) throw new Error('The table does not exist (any more)');
				return { kind: isView(t) ? 'view' : 'table', columns: columnsOf(t), primaryKey: [] };
			},
			async diagram(schema: string) {
				const tables = toDiagramTables((await tablesIn(schema)).flatMap(t => columnsOf(t).map((c, pos) => ({ table: t.Name ?? '', kind: isView(t) ? 'view' : 'table', name: c.name, type: c.type, nullable: true, pk: false, pos }))));
				return { tables, relations: [] };
			},
			async tableDetails(schema: string, table: string): Promise<TableDetails> {
				const t = await metadata(schema, table);
				const s = splitSchema(schema);
				const at = { catalog: s.catalog || defaultCatalog, database: s.schema };
				// Tables: Hive DDL with backticks. Views: Trino SQL.
				const name = isView(t) ? qualified(schema, table) : `\`${s.schema.replace(/`/g, '')}\`.\`${table.replace(/`/g, '')}\``;
				const ddl = await execute(`show create ${isView(t) ? 'view' : 'table'} ${name}`, 10_000, { timeoutMs: 60_000, at }).catch(() => null);
				const partitions = (t?.PartitionKeys ?? []).map(c => c.Name ?? '').filter(Boolean);
				return {
					foreignKeys: [],
					referencedBy: [],
					indexes: partitions.length ? [{ name: 'PARTITIONED BY', columns: partitions, unique: false, primary: false, definition: 'partition keys' }] : [],
					constraints: [],
					triggers: [],
					ddl: ddl ? ddl.rows.map(r => r[0] ?? '').join('\n') : '',
				};
			},
			async columnCatalog() {
				if (!tablesOf.size) await listSchemas();
				const rows = [...tablesOf].flatMap(([schema, tables]) => tables.flatMap(t => columnsOf(t).map(c => ({ schema, table: t.Name ?? '', name: c.name, type: c.type, nullable: true }))));
				return toColumnNames(rows);
			},
			async useSchema(schema: string | null) {
				if (schema === null) context = { catalog: defaultCatalog, database: param(connection, 'schema')?.trim() || undefined };
				else {
					const s = splitSchema(schema);
					context = { catalog: s.catalog || defaultCatalog, database: s.schema };
				}
			},
			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement): Promise<QueryResult> {
				const started = Date.now();
				const statement = (bound?.sql ?? sql).trim().replace(/;\s*$/, '');
				const ran = await execute(statement, maxRows, { parameters: bound ? boundLiterals(bound) : undefined });
				const notice = scanNotice(ran.execution);
				const notices = notice ? [notice] : [];
				if (!ran.columns.length) return { ...queryResult([], [], started), ...(notices.length ? { notices } : {}) };
				return { ...queryResult(ran.columns, ran.rows, started, undefined, maxRows, ran.truncated), ...(notices.length ? { notices } : {}) };
			},
			async cancel() {
				const ids = [...running];
				await Promise.all(ids.map(id => client.send(new StopQueryExecutionCommand({ QueryExecutionId: id })).catch(() => undefined)));
			},
			activity,
			close: async () => {
				await Promise.all([...running].map(id => client.send(new StopQueryExecutionCommand({ QueryExecutionId: id })).catch(() => undefined)));
				client.destroy();
			},
		};
	},
};
