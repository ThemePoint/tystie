import { GoogleAuth } from 'google-auth-library';
import { mysqlActivity, postgresActivity } from '../drivers/activity';
import type { Connection, GcpTarget } from '../../shared/ipc';
import { mysqlCatalog, postgresCatalog } from '../drivers/catalog';
import { MAX_QUERY_ROWS, type Driver, type DriverSession } from '../drivers/types';

/**
 * Cloud SQL Data API (`instances.executeSql`): Google runs each statement on the instance and returns the
 * result over HTTPS, as Cloud SQL Studio does. Works for private-IP instances without VPN or cluster.
 * The instance needs `dataApiAccess: ALLOW_DATA_API`; the caller logs in as its IAM database user.
 * Limits: 30 s per request, 10 MB per response, 10 concurrent requests per instance.
 */

const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/sqlservice.admin'] });
/** Catalog queries can return many rows (one per table); user queries are cut to MAX_QUERY_ROWS + 1. */
const CATALOG_ROW_LIMIT = 10_000;

interface Value {
	value?: string;
	nullValue?: boolean;
}
interface QueryResult {
	columns?: { name: string; type?: string }[];
	rows?: { values?: Value[] }[];
	partialResult?: boolean;
	status?: { message?: string };
}
interface ExecuteSqlResponse {
	results?: QueryResult[];
	status?: { code?: number; message?: string };
}

type Row = Record<string, string | null>;
interface Table {
	columns: string[];
	rows: (string | null)[][];
	partial: boolean;
}

const instancePath = (target: GcpTarget): string => {
	const [project, , instance] = target.instanceConnectionName.split(':');
	return `projects/${encodeURIComponent(project)}/instances/${encodeURIComponent(instance)}`;
};

/** Turns API errors into something actionable; never includes credentials. */
function explain(err: unknown, target: GcpTarget): Error {
	const e = err as { response?: { status?: number; data?: { error?: { message?: string } } }; message?: string };
	const status = e.response?.status;
	const message = e.response?.data?.error?.message ?? e.message ?? String(err);
	const [project, , instance] = target.instanceConnectionName.split(':');
	if (/dataApiAccess|allow using ExecuteSql|data api.*(not enabled|disabled|disallow)/i.test(message)) {
		return new Error(`The Data API is not enabled on this instance. An administrator can enable it with: gcloud sql instances patch ${instance} --project=${project} --data-api-access=ALLOW_DATA_API`);
	}
	if (status === 403) return new Error(`Access denied: your account needs the permission cloudsql.instances.executesql (e.g. role "Cloud SQL Studio User"). ${message}`);
	if (status === 404) return new Error('Instance not found. Check project, region and instance name.');
	if (/default credentials/i.test(message)) return new Error('No Google sign-in found. Run `gcloud auth application-default login` and try again.');
	return new Error(message);
}

async function executeSql(connection: Connection, target: GcpTarget, sql: string, rowLimit: number): Promise<Table> {
	let data: ExecuteSqlResponse;
	try {
		const client = await auth.getClient();
		const response = await client.request<ExecuteSqlResponse>({
			url: `https://sqladmin.googleapis.com/v1/${instancePath(target)}/executeSql`,
			method: 'POST',
			data: {
				sqlStatement: sql,
				...(connection.database ? { database: connection.database } : {}),
				autoIamAuthn: true,
				rowLimit: String(rowLimit),
				partialResultMode: 'ALLOW_PARTIAL_RESULT',
				application: 'tystie',
			},
		});
		data = response.data;
	} catch (err) {
		throw explain(err, target);
	}
	// SQL errors come back as a status in an otherwise successful response.
	if (data.status?.message && (data.status.code ?? 0) !== 0) throw explain(new Error(data.status.message), target);
	const result = data.results?.at(-1);
	if (result?.status?.message) throw explain(new Error(result.status.message), target);
	return {
		columns: (result?.columns ?? []).map(c => c.name),
		rows: (result?.rows ?? []).map(row => (row.values ?? []).map(v => (v.nullValue ? null : (v.value ?? null)))),
		partial: !!result?.partialResult,
	};
}

const asRows = (table: Table): Row[] => table.rows.map(r => Object.fromEntries(table.columns.map((name, i) => [name, r[i] ?? null])));

export const dataApiDriver = (target: GcpTarget): Driver => ({
	async open(connection: Connection): Promise<DriverSession> {
		const run = async (sql: string): Promise<Row[]> => asRows(await executeSql(connection, target, sql, CATALOG_ROW_LIMIT));
		const engine = connection.engine;
		const catalog = engine === 'postgres' ? postgresCatalog(run) : mysqlCatalog(run, connection.database || undefined);
		const version = (await run('select version() as v'))[0]?.v ?? '';
		const serverVersion = engine === 'postgres' ? `PostgreSQL ${/PostgreSQL ([\d.]+)/.exec(version)?.[1] ?? version}` : `${/mariadb/i.test(version) ? 'MariaDB' : 'MySQL'} ${version.replace(/-MariaDB.*$/i, '')}`;
		return {
			serverVersion: serverVersion.trim(),
			ping: async () => void (await run('select 1')),
			listSchemas: () => catalog.schemas(),
			listObjects: () => catalog.objects(),
			tableInfo: (schema: string, table: string) => catalog.tableInfo(schema, table),
			diagram: (schema: string) => catalog.diagram(schema),
			tableDetails: (schema: string, table: string) => catalog.tableDetails(schema, table),
			columnCatalog: () => catalog.columns(),
			activity: engine === 'postgres' ? postgresActivity(run) : mysqlActivity(run),
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS) {
				const started = Date.now();
				const table = await executeSql(connection, target, sql, maxRows + 1);
				return { columns: table.columns, rows: table.rows.slice(0, maxRows), truncated: table.partial || table.rows.length > maxRows, durationMs: Date.now() - started };
			},
			// Stateless: every statement is its own request.
			close: async () => undefined,
		};
	},
});

/** For the diagnosis: whether the instance allows the Data API at all. */
export async function dataApiAccess(target: GcpTarget): Promise<string | undefined> {
	const client = await auth.getClient();
	const response = await client.request<{ settings?: { dataApiAccess?: string } }>({ url: `https://sqladmin.googleapis.com/v1/${instancePath(target)}` });
	return response.data.settings?.dataApiAccess ?? 'DISALLOW_DATA_API';
}
