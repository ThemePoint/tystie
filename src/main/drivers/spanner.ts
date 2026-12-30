import { GoogleAuth } from 'google-auth-library';
import type { BoundStatement } from '../../shared/sqlParams';
import { isDateOnly } from '../../shared/sqlParams';
import type { ColumnInfo, Connection, ForeignKeyRef, QueryResult, SchemaInfo, TableChanges, TableDetails, TableIndex, TableShape } from '../../shared/ipc';
import type { TableFilter } from '../../shared/sqlNames';
import { spannerCommand } from '../../shared/spanner';
import { flag, text, toColumnNames, toDiagramTables, type Row } from './catalog';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, queryResult, toNumber, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Google Cloud Spanner through its REST API (no client library: grpc and its proto files stay out of
 * the bundle). The connection's database is the project; every database of its instances is a schema
 * `instance.database` (named schemas: `instance.database.schema`). Statements run on one session per
 * database: reads in a single-use read-only transaction (strong), DML in a read-write transaction
 * that is committed right after, DDL through the admin API (a long-running operation, polled).
 * Results stream (executeStreamingSql) and are cut at the row limit. Table edits are mutations,
 * committed together in one transaction.
 *
 * GoogleSQL databases take the console's SQL as written. PostgreSQL-dialect databases get backtick
 * names (what tystie quotes with, the platform's dialect being GoogleSQL) as double-quoted names, and
 * `$1` parameters instead of `@p1`.
 */

const DEFAULT_HOST = 'spanner.googleapis.com';
const SCOPES = ['https://www.googleapis.com/auth/spanner.data', 'https://www.googleapis.com/auth/spanner.admin'];
/** Databases whose catalog is read at most for the editor's completion. */
const MAX_CATALOG_DATABASES = 20;

type Dialect = 'google' | 'pg';
interface Database {
	instance: string;
	id: string;
	/** projects/…/instances/…/databases/… */
	path: string;
	dialect: Dialect;
	state: string;
	dropProtection: boolean;
	retention: string;
	defaultLeader: string;
	earliestVersion: string;
}
interface SpannerType {
	code: string;
	arrayElementType?: SpannerType;
	structType?: { fields: Field[] };
}
interface Field {
	name?: string;
	type?: SpannerType;
}
interface PartialResultSet {
	metadata?: { rowType?: { fields?: Field[] }; transaction?: { id?: string } };
	values?: unknown[];
	chunkedValue?: boolean;
	stats?: { rowCountExact?: string; rowCountLowerBound?: string };
	error?: { message?: string };
}
interface Executed {
	fields: Field[];
	rows: unknown[][];
	truncated: boolean;
	rowCount: number | undefined;
	transactionId?: string;
}
type Transaction = { singleUse: { readOnly: { strong: true } } } | { begin: { readWrite: Record<string, never> } } | { id: string };

/** The key file pasted as the password; never echoed in errors. */
function serviceAccount(value: string | undefined): Record<string, unknown> {
	try {
		const key = JSON.parse(value ?? '') as Record<string, unknown>;
		if (key && typeof key === 'object' && typeof key.client_email === 'string' && typeof key.private_key === 'string') return key;
	} catch {
		// Reported below without the content.
	}
	throw new Error('The service account key must be the JSON key file of a service account (with client_email and private_key)');
}

/** `instance.database[.schema]` of the explorer → its parts. */
export function splitSpannerSchema(schema: string): { instance: string; database: string; named: string } {
	const [instance = '', database = '', ...rest] = schema.split('.');
	return { instance, database, named: rest.join('.') };
}

const lit = (value: string, dialect: Dialect): string => (dialect === 'pg' ? `'${value.replace(/'/g, "''")}'` : `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`);
export const quoteName = (name: string, dialect: Dialect): string => (dialect === 'pg' ? `"${name.replace(/"/g, '""')}"` : `\`${name.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``);

/**
 * PostgreSQL dialect: backtick names (tystie's own quoting, and the GoogleSQL habit) as double-quoted
 * names. Strings, double-quoted names, dollar-quoted bodies and comments are left as they are.
 */
export function backticksToQuotes(sql: string): string {
	let out = '';
	let i = 0;
	while (i < sql.length) {
		const ch = sql[i];
		const next = sql[i + 1];
		const skip = (end: number): void => {
			out += sql.slice(i, end);
			i = end;
		};
		if (ch === '-' && next === '-') {
			const end = sql.indexOf('\n', i);
			skip(end < 0 ? sql.length : end);
		} else if (ch === '/' && next === '*') {
			const end = sql.indexOf('*/', i + 2);
			skip(end < 0 ? sql.length : end + 2);
		} else if (ch === "'" || ch === '"') {
			let j = i + 1;
			while (j < sql.length && !(sql[j] === ch && sql[j + 1] !== ch)) j += sql[j] === ch ? 2 : 1;
			skip(Math.min(sql.length, j + 1));
		} else if (ch === '$' && /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.test(sql.slice(i))) {
			const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))![0];
			const end = sql.indexOf(tag, i + tag.length);
			skip(end < 0 ? sql.length : end + tag.length);
		} else if (ch === '`') {
			let j = i + 1;
			let name = '';
			while (j < sql.length && sql[j] !== '`') {
				if (sql[j] === '\\' && j + 1 < sql.length) {
					name += sql[j + 1];
					j += 2;
				} else name += sql[j++];
			}
			out += `"${name.replace(/"/g, '""')}"`;
			i = j + 1;
		} else {
			out += ch;
			i++;
		}
	}
	return out;
}

/** `?` placeholders of a bound statement (see shared/sqlParams) as `@p1` (GoogleSQL) or `$1` (PostgreSQL). */
export function numberPlaceholders(sql: string, dialect: Dialect): string {
	let n = 0;
	let out = '';
	let i = 0;
	while (i < sql.length) {
		const ch = sql[i];
		if (ch === "'" || ch === '"' || ch === '`') {
			let j = i + 1;
			while (j < sql.length && sql[j] !== ch) j += sql[j] === '\\' && dialect === 'google' ? 2 : 1;
			out += sql.slice(i, j + 1);
			i = j + 1;
		} else if (ch === '-' && sql[i + 1] === '-') {
			const end = sql.indexOf('\n', i);
			out += sql.slice(i, end < 0 ? sql.length : end);
			i = end < 0 ? sql.length : end;
		} else if (ch === '?') {
			n++;
			out += dialect === 'pg' ? `$${n}` : `@p${n}`;
			i++;
		} else {
			out += ch;
			i++;
		}
	}
	return out;
}

/** Bound values as Spanner parameters (`p1`, `p2`, … in both dialects) with their types. */
export function spannerParams(bound: BoundStatement): { params: Record<string, unknown>; paramTypes: Record<string, SpannerType> } {
	const params: Record<string, unknown> = {};
	const paramTypes: Record<string, SpannerType> = {};
	bound.values.forEach((v, i) => {
		const name = `p${i + 1}`;
		const type = bound.types[i];
		if (Array.isArray(v)) {
			const ints = v.length > 0 && v.every(x => typeof x === 'number' && Number.isInteger(x));
			const floats = v.length > 0 && v.every(x => typeof x === 'number');
			paramTypes[name] = { code: 'ARRAY', arrayElementType: { code: ints ? 'INT64' : floats ? 'FLOAT64' : 'STRING' } };
			params[name] = v.map(x => (floats && !ints ? x : String(x)));
			return;
		}
		if (typeof v === 'boolean' || type === 'boolean') {
			paramTypes[name] = { code: 'BOOL' };
			params[name] = v === null ? null : v === true || /^(true|1|t|yes)$/i.test(String(v));
		} else if (typeof v === 'number' || type === 'number') {
			const textValue = v === null ? '' : String(v);
			const integer = /^-?\d+$/.test(textValue);
			paramTypes[name] = { code: integer ? 'INT64' : 'FLOAT64' };
			params[name] = v === null ? null : integer ? textValue : Number(textValue);
		} else if (type === 'datetime') {
			paramTypes[name] = { code: v !== null && isDateOnly(String(v)) ? 'DATE' : 'TIMESTAMP' };
			params[name] = v;
		} else {
			paramTypes[name] = { code: 'STRING' };
			params[name] = v;
		}
	});
	return { params, paramTypes };
}

/** Merges a value split over two stream chunks: strings are joined, lists joined with their seam merged. */
function mergeChunk(a: unknown, b: unknown): unknown {
	if (typeof a === 'string' && typeof b === 'string') return a + b;
	if (Array.isArray(a) && Array.isArray(b)) {
		if (!a.length || !b.length) return [...a, ...b];
		const last = a[a.length - 1];
		const first = b[0];
		const seam = (typeof last === 'string' && typeof first === 'string') || (Array.isArray(last) && Array.isArray(first));
		return seam ? [...a.slice(0, -1), mergeChunk(last, first), ...b.slice(1)] : [...a, ...b];
	}
	return b;
}

/** A grid value (text) as a mutation value for a column of this Spanner type (INT64 as text, as the API wants). */
export function mutationValue(value: string | null, type: string): unknown {
	if (value === null) return null;
	const t = type.trim().toUpperCase();
	const array = /^ARRAY<(.+)>$/.exec(t) ?? /^(.+)\[\]$/.exec(t);
	if (array) {
		let list: unknown;
		try {
			list = JSON.parse(value);
		} catch {
			throw new Error(`Enter the array as JSON, e.g. ["a", "b"] (got: ${value.slice(0, 40)})`);
		}
		if (!Array.isArray(list)) throw new Error('Enter the array as JSON, e.g. ["a", "b"]');
		return list.map(x => mutationValue(x === null ? null : typeof x === 'string' ? x : JSON.stringify(x), array[1]));
	}
	if (/^(BOOL|BOOLEAN)$/.test(t)) {
		if (/^(true|t|1|yes)$/i.test(value)) return true;
		if (/^(false|f|0|no)$/i.test(value)) return false;
		throw new Error(`Not a boolean: ${value.slice(0, 40)}`);
	}
	if (/^(FLOAT64|FLOAT32|DOUBLE PRECISION|REAL|FLOAT8|FLOAT4)$/.test(t)) {
		if (/^(NaN|-?Infinity)$/.test(value)) return value;
		const n = Number(value);
		if (!Number.isFinite(n)) throw new Error(`Not a number: ${value.slice(0, 40)}`);
		return n;
	}
	if (/^(INT64|BIGINT|INT8)$/.test(t) && !/^-?\d+$/.test(value.trim())) throw new Error(`Not an integer: ${value.slice(0, 40)}`);
	return /^(INT64|BIGINT|INT8)$/.test(t) ? value.trim() : value;
}

/**
 * Reads a streamed answer object by object: Google's REST API sends a JSON array of PartialResultSet,
 * the emulator's gateway one `{"result": …}` (or `{"error": …}`) per line.
 */
async function* streamObjects(body: ReadableStream<Uint8Array>): AsyncGenerator<PartialResultSet> {
	const decoder = new TextDecoder();
	let buffer = '';
	let depth = 0;
	let inString = false;
	let escaped = false;
	let start = -1;
	let pos = 0;
	/** Depth of the objects: 1 inside the array, 0 for one object per line. */
	let level = -1;
	for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
		buffer += decoder.decode(chunk, { stream: true });
		for (; pos < buffer.length; pos++) {
			const ch = buffer[pos];
			if (inString) {
				if (escaped) escaped = false;
				else if (ch === '\\') escaped = true;
				else if (ch === '"') inString = false;
				continue;
			}
			if (level < 0 && /\S/.test(ch)) level = ch === '[' ? 1 : 0;
			if (ch === '"') inString = true;
			else if (ch === '{' || ch === '[') {
				if (ch === '{' && depth === level) start = pos;
				depth++;
			} else if (ch === '}' || ch === ']') {
				depth--;
				if (ch === '}' && depth === level && start >= 0) {
					const one = JSON.parse(buffer.slice(start, pos + 1)) as PartialResultSet & { result?: PartialResultSet };
					yield one.result ?? one;
					buffer = buffer.slice(pos + 1);
					pos = -1;
					start = -1;
				}
			}
		}
	}
}

const DDL = /^(create|alter|drop|grant|revoke|rename|analyze)\b/i;
const DML = /^(insert|update|delete)\b/i;
/** The first word, after comments and opening parentheses. */
const firstWord = (sql: string): string =>
	sql
		.replace(/^(\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/|\()+/, '')
		.match(/^[A-Za-z]+/)?.[0]
		.toLowerCase() ?? '';

export const spannerDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = (endpoint.host ?? connection.host ?? '').trim() || DEFAULT_HOST;
		const port = endpoint.port ?? connection.port ?? 443;
		const emulator = connection.auth === 'none';
		const emulatorEnv = process.env.SPANNER_EMULATOR_HOST?.trim();
		// The emulator's REST port is 9020 (its gRPC port 9010 does not speak JSON).
		const root =
			emulator && host === DEFAULT_HOST && emulatorEnv ? `http://${emulatorEnv.replace(/:9010$/, ':9020')}` : `${emulator && port !== 443 ? 'http' : 'https'}://${host.includes(':') ? `[${host}]` : host}${port === 443 ? '' : `:${port}`}`;
		const key = connection.auth === 'password' ? serviceAccount(endpoint.password) : null;
		const auth = emulator ? null : new GoogleAuth({ scopes: SCOPES, ...(key ? { credentials: key } : {}) });
		const project = connection.database?.trim() || (key && typeof key.project_id === 'string' ? key.project_id : '') || (auth ? await auth.getProjectId().catch(() => '') : '');
		if (!project) throw new Error('Enter the Google Cloud project whose Spanner instances to show');
		const onlyInstance = param(connection, 'instance')?.trim() || '';
		const onlyDatabase = param(connection, 'spannerDatabase')?.trim() || '';
		const readOnly = !!connection.readOnly;
		const running = new Set<AbortController>();

		async function headers(): Promise<Headers> {
			const out = new Headers({ 'Content-Type': 'application/json', 'User-Agent': 'tystie/1.0' });
			if (auth) {
				const client = await auth.getClient();
				// google-auth-library 10+ returns a Headers object.
				new Headers((await client.getRequestHeaders()) as HeadersInit).forEach((v, k) => out.set(k, v));
			}
			return out;
		}
		/** One request; `controller`: the caller's (a console statement it can stop, also while the answer streams). */
		async function send(path: string, init: { method?: string; body?: unknown; timeout?: number; controller?: AbortController } = {}): Promise<Response> {
			const controller = init.controller ?? new AbortController();
			const timer = setTimeout(() => controller.abort(new Error('Spanner did not answer in time')), init.timeout ?? 30_000);
			try {
				const response = await fetch(`${root}/v1/${path}`, { method: init.method ?? 'GET', headers: await headers(), body: init.body === undefined ? undefined : JSON.stringify(init.body), signal: controller.signal });
				if (!response.ok) {
					// Google's API: `{ error: { message } }` (in a list for streams), the emulator's gateway: `{ code, message }`.
					const body = (await response.json().catch(() => ({}))) as { error?: { message?: string }; message?: string } | { error?: { message?: string } }[];
					const error = Array.isArray(body) ? body[0]?.error : (body.error ?? (body.message ? { message: body.message } : undefined));
					if (response.status === 401 || response.status === 403) throw new Error(error?.message ? `Spanner refused the login: ${error.message}` : 'Spanner refused the login (no access to this project, or the Google sign-in expired)');
					// The emulator's REST gateway loses the reason of a failed statement.
					const message =
						error?.message && error.message !== 'failed to marshal error message'
							? error.message
							: `Spanner refused the request (HTTP ${response.status})${emulator ? '. The emulator’s REST gateway does not pass on the reason, check names and syntax' : ''}`;
					throw Object.assign(new Error(message), { status: response.status });
				}
				return response;
			} catch (err) {
				throw failure(err, controller);
			} finally {
				// A streamed answer keeps its own timer (see execute).
				if (!init.controller) clearTimeout(timer);
				else controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
			}
		}
		/** Network errors and stops as one line. */
		function failure(err: unknown, controller: AbortController): Error {
			const cause = (err as { cause?: { code?: string } }).cause?.code;
			if (cause === 'ECONNREFUSED') return new Error(`Nothing answers at ${root}${emulator ? ' (the emulator’s REST port is 9020)' : ''}`);
			if (controller.signal.aborted) return controller.signal.reason instanceof Error ? controller.signal.reason : new Error('Stopped');
			return err instanceof Error ? err : new Error(String(err));
		}
		const call = async <T>(path: string, init: { method?: string; body?: unknown; timeout?: number } = {}): Promise<T> => (await (await send(path, init)).json().catch(() => ({}))) as T;

		async function pages<T>(path: string, field: string): Promise<T[]> {
			const items: T[] = [];
			let token: string | undefined;
			do {
				const page = await call<Record<string, unknown> & { nextPageToken?: string }>(`${path}${path.includes('?') ? '&' : '?'}pageSize=500${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`);
				items.push(...((page[field] as T[] | undefined) ?? []));
				token = page.nextPageToken || undefined;
			} while (token && items.length < 5000);
			return items;
		}

		const projectPath = `projects/${encodeURIComponent(project)}`;
		interface InstanceResource {
			name: string;
			config?: string;
			displayName?: string;
			nodeCount?: number;
			processingUnits?: number;
			state?: string;
			edition?: string;
		}
		const instanceId = (name: string): string => name.split('/').pop() ?? name;
		async function instances(): Promise<InstanceResource[]> {
			if (onlyInstance) return [await call<InstanceResource>(`${projectPath}/instances/${encodeURIComponent(onlyInstance)}`)];
			return (await pages<InstanceResource>(`${projectPath}/instances`, 'instances')).sort((a, b) => a.name.localeCompare(b.name));
		}
		let known: Database[] = [];
		async function databases(): Promise<Database[]> {
			const list = await instances();
			const all = await Promise.all(
				list.map(async i => {
					const raw = onlyDatabase
						? [await call<Record<string, unknown>>(`${i.name}/databases/${encodeURIComponent(onlyDatabase)}`).catch(() => null)].filter((d): d is Record<string, unknown> => !!d)
						: await pages<Record<string, unknown>>(`${i.name}/databases`, 'databases');
					return raw.map((d): Database => ({
						instance: instanceId(i.name),
						id: text(d.name).split('/').pop() ?? '',
						path: text(d.name),
						dialect: d.databaseDialect === 'POSTGRESQL' ? 'pg' : 'google',
						state: text(d.state),
						dropProtection: d.enableDropProtection === true,
						retention: text(d.versionRetentionPeriod),
						defaultLeader: text(d.defaultLeader),
						earliestVersion: text(d.earliestVersionTime),
					}));
				}),
			);
			known = all.flat().sort((a, b) => `${a.instance}.${a.id}`.localeCompare(`${b.instance}.${b.id}`));
			return known;
		}
		async function databaseOf(schema: string): Promise<Database> {
			const { instance, database } = splitSpannerSchema(schema);
			const hit = known.find(d => d.instance === instance && d.id === database) ?? (await databases()).find(d => d.instance === instance && d.id === database);
			if (!hit) throw new Error(`No Spanner database ${instance}/${database}`);
			return hit;
		}

		// One session per database, made when first needed and made again when Spanner dropped it (idle for an hour).
		const sessions = new Map<string, Promise<string>>();
		function sessionOf(db: Database): Promise<string> {
			let session = sessions.get(db.path);
			if (!session) {
				session = call<{ name: string }>(`${db.path}/sessions`, { method: 'POST', body: { session: { labels: { client: 'tystie' } } } }).then(s => s.name);
				session.catch(() => sessions.delete(db.path));
				sessions.set(db.path, session);
			}
			return session;
		}
		async function withSession<T>(db: Database, work: (session: string) => Promise<T>): Promise<T> {
			const session = await sessionOf(db);
			try {
				return await work(session);
			} catch (err) {
				if ((err as { status?: number }).status === 404 && /session not found/i.test((err as Error).message)) {
					sessions.delete(db.path);
					return work(await sessionOf(db));
				}
				throw err;
			}
		}

		/** Runs one statement and reads at most `limit` rows (the stream is closed after them). */
		async function execute(db: Database, sql: string, options: { limit: number; transaction: Transaction; bound?: BoundStatement; console?: boolean; seqno?: number }): Promise<Executed> {
			const statement = db.dialect === 'pg' ? backticksToQuotes(sql) : sql;
			const parameters = options.bound ? spannerParams(options.bound) : null;
			return withSession(db, async session => {
				const controller = new AbortController();
				if (options.console) running.add(controller);
				try {
					const body = {
						sql: options.bound ? numberPlaceholders(db.dialect === 'pg' ? backticksToQuotes(options.bound.sql) : options.bound.sql, db.dialect) : statement,
						transaction: options.transaction,
						...(parameters ? parameters : {}),
						...(options.seqno !== undefined ? { seqno: String(options.seqno) } : {}),
					};
					const response = await send(`${session}:executeStreamingSql`, { method: 'POST', body, timeout: options.console ? 15 * 60_000 : 120_000, controller });
					let fields: Field[] = [];
					let transactionId: string | undefined;
					const values: unknown[] = [];
					let chunked = false;
					let rowCount: number | undefined;
					let truncated = false;
					try {
						for await (const part of streamObjects(response.body ?? new ReadableStream<Uint8Array>())) {
							if (part.error) throw new Error(part.error.message ?? 'The statement failed');
							if (part.metadata?.rowType?.fields) fields = part.metadata.rowType.fields;
							if (part.metadata?.transaction?.id) transactionId = part.metadata.transaction.id;
							const incoming = part.values ?? [];
							if (chunked && incoming.length && values.length) {
								values[values.length - 1] = mergeChunk(values[values.length - 1], incoming[0]);
								values.push(...incoming.slice(1));
							} else values.push(...incoming);
							chunked = !!part.chunkedValue;
							if (part.stats?.rowCountExact !== undefined) rowCount = Number(part.stats.rowCountExact);
							else if (part.stats?.rowCountLowerBound !== undefined) rowCount = Number(part.stats.rowCountLowerBound);
							// Enough rows (one more than asked tells that there are more): the rest is not read.
							if (fields.length && values.length >= fields.length * (options.limit + 1) + (chunked ? 1 : 0)) {
								truncated = true;
								break;
							}
						}
					} catch (err) {
						throw failure(err, controller);
					}
					const width = Math.max(1, fields.length);
					const rows: unknown[][] = [];
					for (let i = 0; i + width <= values.length && rows.length < options.limit; i += width) rows.push(values.slice(i, i + width));
					if (fields.length && values.length > width * options.limit) truncated = true;
					return { fields, rows, truncated, rowCount, transactionId };
				} finally {
					running.delete(controller);
					controller.abort(new Error('Done'));
				}
			});
		}
		const READ: Transaction = { singleUse: { readOnly: { strong: true } } };

		/** DML in a read-write transaction of its own, committed right away. */
		async function runDml(db: Database, sql: string, limit: number, bound?: BoundStatement): Promise<Executed> {
			if (readOnly) throw new Error('This connection is read-only. Only statements that read are allowed');
			const result = await execute(db, sql, { limit, transaction: { begin: { readWrite: {} } }, bound, console: true, seqno: 1 });
			if (!result.transactionId) throw new Error('Spanner started no transaction for this statement');
			const session = await sessionOf(db);
			try {
				await call(`${session}:commit`, { method: 'POST', body: { transactionId: result.transactionId } });
			} catch (err) {
				await call(`${session}:rollback`, { method: 'POST', body: { transactionId: result.transactionId } }).catch(() => undefined);
				throw err;
			}
			return result;
		}

		/** Schema changes go through the admin API; waits for the operation (index backfills can take a while). */
		async function runDdl(db: Database, sql: string): Promise<void> {
			if (readOnly) throw new Error('This connection is read-only. Only statements that read are allowed');
			const statement = db.dialect === 'pg' ? backticksToQuotes(sql) : sql;
			let operation = await call<{ name?: string; done?: boolean; error?: { message?: string } }>(`${db.path}/ddl`, { method: 'PATCH', body: { statements: [statement] } });
			const deadline = Date.now() + 15 * 60_000;
			while (operation.name && !operation.done) {
				if (Date.now() > deadline) throw new Error(`The schema change still runs (operation ${operation.name})`);
				await new Promise(resolve => setTimeout(resolve, 700));
				operation = await call(operation.name.startsWith('projects/') ? operation.name : `${db.path}/operations/${operation.name}`);
			}
			if (operation.error) throw new Error(operation.error.message ?? 'The schema change failed');
		}

		const rowsOf = (r: Executed): Row[] => r.rows.map(row => Object.fromEntries(r.fields.map((f, i) => [(f.name ?? '').toLowerCase(), row[i]])));
		const read = async (db: Database, sql: string): Promise<Row[]> => rowsOf(await execute(db, sql, { limit: 100_000, transaction: READ }));
		const optional = (db: Database, sql: string): Promise<Row[]> => read(db, sql).catch(() => [] as Row[]);

		const SYSTEM = (alias: string): string => `upper(${alias}.table_schema) not in ('INFORMATION_SCHEMA', 'SPANNER_SYS', 'PG_CATALOG')`;
		const defaultSchema = (db: Database): string => (db.dialect === 'pg' ? 'public' : '');
		/** The explorer's schema of a table schema in this database. */
		const schemaName = (db: Database, tableSchema: string): string => (tableSchema === defaultSchema(db) ? `${db.instance}.${db.id}` : `${db.instance}.${db.id}.${tableSchema}`);
		const inSchema = (db: Database, schema: string, alias: string): string => `${alias}.table_schema = ${lit(splitSpannerSchema(schema).named || defaultSchema(db), db.dialect)}`;
		const oneTable = (db: Database, schema: string, table: string, alias: string): string => `${inSchema(db, schema, alias)} and ${alias}.table_name = ${lit(table, db.dialect)}`;
		const qualified = (db: Database, schema: string, table: string): string => {
			const named = splitSpannerSchema(schema).named;
			return `${named ? `${quoteName(named, db.dialect)}.` : ''}${quoteName(table, db.dialect)}`;
		};
		/** The table's name in mutations (`schema.table` for named schemas). */
		const mutationTable = (schema: string, table: string): string => {
			const named = splitSpannerSchema(schema).named;
			return named ? `${named}.${table}` : table;
		};
		const COLUMNS = (where: string): string =>
			`select c.table_schema, c.table_name, c.column_name, c.spanner_type, c.is_nullable, c.column_default, c.is_generated, c.ordinal_position from information_schema.columns c where ${where} order by c.table_schema, c.table_name, c.ordinal_position`;
		const PRIMARY = (where: string): string =>
			`select ic.table_schema, ic.table_name, ic.column_name, ic.ordinal_position from information_schema.index_columns ic where ic.index_type = 'PRIMARY_KEY' and ${where} order by ic.table_name, ic.ordinal_position`;
		const FOREIGN = (where: string): string => `select k.table_schema, k.table_name, k.constraint_name as name, k.column_name, k.ordinal_position as seq, u.table_schema as other_schema, u.table_name as other_table, u.column_name as other_column
				from information_schema.referential_constraints r
				join information_schema.key_column_usage k on k.constraint_schema = r.constraint_schema and k.constraint_name = r.constraint_name
				join information_schema.key_column_usage u on u.constraint_schema = r.unique_constraint_schema and u.constraint_name = r.unique_constraint_name and u.ordinal_position = k.position_in_unique_constraint
				where ${where} order by k.constraint_name, k.ordinal_position`;
		const generated = (r: Row): boolean => /^always$/i.test(text(r.is_generated));
		const toColumn = (r: Row): ColumnInfo => ({
			name: text(r.column_name),
			type: text(r.spanner_type),
			nullable: /^y/i.test(text(r.is_nullable)),
			hasDefault: (r.column_default !== null && r.column_default !== undefined) || generated(r),
			generated: generated(r),
		});
		function toKeys(db: Database, rows: Row[]): (ForeignKeyRef & { from: string })[] {
			const map = new Map<string, Row[]>();
			for (const r of rows) map.set(`${text(r.table_name)}\u001f${text(r.name)}`, [...(map.get(`${text(r.table_name)}\u001f${text(r.name)}`) ?? []), r]);
			return [...map.values()].map(group => {
				const sorted = [...group].sort((a, b) => toNumber(a.seq) - toNumber(b.seq));
				const first = sorted[0];
				return {
					from: text(first.table_name),
					name: text(first.name),
					schema: schemaName(db, text(first.other_schema)),
					table: text(first.other_table),
					columns: sorted.map(r => text(r.column_name)),
					otherColumns: sorted.map(r => text(r.other_column)),
				};
			});
		}

		/** Default database of the console: the one named in the connection, else the first. */
		let current: { schema: string } | null = null;
		async function consoleDatabase(): Promise<{ db: Database; schema: string }> {
			if (current) return { db: await databaseOf(current.schema), schema: current.schema };
			const first = (known.length ? known : await databases())[0];
			if (!first) throw new Error('This project has no Spanner database to run statements in');
			return { db: first, schema: `${first.instance}.${first.id}` };
		}

		async function adminRows(kind: 'instances' | 'databases', started: number): Promise<QueryResult> {
			if (kind === 'databases') {
				const list = await databases();
				return queryResult(
					['schema', 'dialect', 'state', 'drop_protection', 'version_retention', 'default_leader', 'earliest_version'],
					list.map(d => [`${d.instance}.${d.id}`, d.dialect === 'pg' ? 'PostgreSQL' : 'GoogleSQL', d.state, d.dropProtection, d.retention, d.defaultLeader, d.earliestVersion]),
					started,
					undefined,
					10_000,
				);
			}
			const list = await instances();
			const configs = new Map<string, string>();
			await Promise.all(
				[...new Set(list.map(i => i.config ?? '').filter(Boolean))].map(async c => {
					const config = await call<{ displayName?: string }>(c).catch(() => null);
					configs.set(c, config?.displayName ? `${config.displayName} (${c.split('/').pop()})` : (c.split('/').pop() ?? c));
				}),
			);
			return queryResult(
				['instance', 'display_name', 'config', 'nodes', 'processing_units', 'state', 'edition'],
				list.map(i => [instanceId(i.name), i.displayName ?? '', configs.get(i.config ?? '') ?? '', i.nodeCount ?? null, i.processingUnits ?? null, i.state ?? '', i.edition ?? '']),
				started,
				undefined,
				10_000,
			);
		}

		// Checks login, project and network right away.
		await databases();

		const native = {
			async rows(schema: string, table: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
				const started = Date.now();
				const db = await databaseOf(schema);
				const where = filter.where?.trim() ? ` where ${filter.where.trim()}` : '';
				const orderBy = filter.orderBy?.trim() ? ` order by ${filter.orderBy.trim()}` : '';
				const skip = Math.max(0, Math.floor(offset));
				const result = await execute(db, `select * from ${qualified(db, schema, table)}${where}${orderBy} limit ${limit + 1}${skip ? ` offset ${skip}` : ''}`, { limit, transaction: READ, console: true });
				return queryResult(
					result.fields.map(f => f.name ?? ''),
					result.rows,
					started,
					undefined,
					limit,
					result.truncated,
				);
			},
			async count(schema: string, table: string, filter: TableFilter): Promise<number> {
				const db = await databaseOf(schema);
				const where = filter.where?.trim() ? ` where ${filter.where.trim()}` : '';
				const result = await execute(db, `select count(*) from ${qualified(db, schema, table)}${where}`, { limit: 1, transaction: READ, console: true });
				return Number(result.rows[0]?.[0] ?? 0);
			},
			preview(schema: string, table: string, shape: TableShape, changes: TableChanges): string[] {
				const type = new Map(shape.columns.map(c => [c.name, c.type]));
				const show = (column: string, value: string | null): string => {
					if (value === null) return 'NULL';
					const t = (type.get(column) ?? '').toUpperCase();
					return /^(INT64|BIGINT|INT8|FLOAT64|FLOAT32|NUMERIC|BOOL|BOOLEAN)$/.test(t) ? value : `'${value.replace(/'/g, "''")}'`;
				};
				const name = mutationTable(schema, table);
				const keyText = (key: Record<string, string | null>): string => shape.primaryKey.map(k => `${k} = ${show(k, key[k] ?? null)}`).join(', ');
				return [
					...changes.updates.map(
						u =>
							`update ${name} (${keyText(u.key)}): ${Object.entries(u.values)
								.map(([c, v]) => `${c} = ${show(c, v)}`)
								.join(', ')}`,
					),
					...changes.inserts.map(
						i =>
							`insert ${name}: ${Object.entries(i.values)
								.map(([c, v]) => `${c} = ${show(c, v)}`)
								.join(', ')}`,
					),
					...changes.deletes.map(d => `delete ${name} (${keyText(d.key)})`),
				];
			},
			async apply(schema: string, table: string, shape: TableShape, changes: TableChanges): Promise<void> {
				if (readOnly) throw new Error('This connection is read-only');
				const db = await databaseOf(schema);
				const type = new Map(shape.columns.map(c => [c.name, c.type]));
				const value = (column: string, v: string | null): unknown => mutationValue(v, type.get(column) ?? 'STRING');
				const name = mutationTable(schema, table);
				const mutations: unknown[] = [];
				for (const u of changes.updates) {
					// A changed key is a new row: the old one goes, the new one is written whole.
					const keyChanged = shape.primaryKey.some(k => k in u.values && u.values[k] !== u.key[k]);
					const columns = [...new Set([...shape.primaryKey, ...Object.keys(u.values)])];
					if (keyChanged) {
						mutations.push({ delete: { table: name, keySet: { keys: [shape.primaryKey.map(k => value(k, u.key[k] ?? null))] } } });
						mutations.push({ insert: { table: name, columns, values: [columns.map(c => value(c, c in u.values ? u.values[c] : (u.key[c] ?? null)))] } });
					} else mutations.push({ update: { table: name, columns, values: [columns.map(c => value(c, c in u.values ? u.values[c] : (u.key[c] ?? null)))] } });
				}
				for (const i of changes.inserts) {
					const columns = Object.keys(i.values).filter(c => !shape.columns.find(x => x.name === c)?.generated);
					mutations.push({ insert: { table: name, columns, values: [columns.map(c => value(c, i.values[c]))] } });
				}
				if (changes.deletes.length) mutations.push({ delete: { table: name, keySet: { keys: changes.deletes.map(d => shape.primaryKey.map(k => value(k, d.key[k] ?? null))) } } });
				if (!mutations.length) return;
				await withSession(db, session => call(`${session}:commit`, { method: 'POST', body: { singleUseTransaction: { readWrite: {} }, mutations } }));
			},
		};

		return {
			serverVersion: emulator ? `Spanner emulator (${root.replace(/^https?:\/\//, '')}) · ${project}` : `Google Cloud Spanner · ${project}`,
			ping: async () => void (await call(`${projectPath}/instances?pageSize=1`, { timeout: CONNECT_TIMEOUT_MS })),
			async listSchemas(): Promise<SchemaInfo[]> {
				const list = await databases();
				const out: SchemaInfo[] = [];
				await Promise.all(
					list.map(async db => {
						const base = `${db.instance}.${db.id}`;
						if (db.state && db.state !== 'READY' && db.state !== 'READY_OPTIMIZING') {
							out.push({ name: base, tables: [] });
							return;
						}
						const rows = await optional(db, `select t.table_schema, t.table_name, t.table_type from information_schema.tables t where ${SYSTEM('t')}`);
						const bySchema = new Map<string, SchemaInfo>([[base, { name: base, tables: [] }]]);
						for (const r of rows) {
							const name = schemaName(db, text(r.table_schema));
							if (!bySchema.has(name)) bySchema.set(name, { name, tables: [] });
							bySchema.get(name)?.tables.push({ name: text(r.table_name), kind: /VIEW/i.test(text(r.table_type)) ? 'view' : 'table', rowEstimate: 0, sizeBytes: 0 });
						}
						for (const s of bySchema.values()) s.tables.sort((a, b) => a.name.localeCompare(b.name));
						out.push(...bySchema.values());
					}),
				);
				return out.sort((a, b) => a.name.localeCompare(b.name));
			},
			listObjects: async () => [],
			async tableInfo(schema: string, table: string) {
				const db = await databaseOf(schema);
				const [kind, columns, keys] = await Promise.all([
					read(db, `select t.table_type from information_schema.tables t where ${oneTable(db, schema, table, 't')}`),
					read(db, COLUMNS(oneTable(db, schema, table, 'c'))),
					optional(db, PRIMARY(oneTable(db, schema, table, 'ic'))),
				]);
				return { kind: /VIEW/i.test(text(kind[0]?.table_type)) ? ('view' as const) : ('table' as const), columns: columns.map(toColumn), primaryKey: keys.map(r => text(r.column_name)) };
			},
			async diagram(schema: string) {
				const db = await databaseOf(schema);
				const [columns, kinds, keys, foreign] = await Promise.all([
					read(db, COLUMNS(inSchema(db, schema, 'c'))),
					read(db, `select t.table_name, t.table_type from information_schema.tables t where ${inSchema(db, schema, 't')}`),
					optional(db, PRIMARY(inSchema(db, schema, 'ic'))),
					optional(db, FOREIGN(inSchema(db, schema, 'k'))),
				]);
				const kindOf = new Map(kinds.map(r => [text(r.table_name), /VIEW/i.test(text(r.table_type)) ? 'view' : 'table']));
				const pk = new Set(keys.map(r => `${text(r.table_name)}\u001f${text(r.column_name)}`));
				const tables = toDiagramTables(
					columns.map(r => ({
						table: r.table_name,
						name: r.column_name,
						type: r.spanner_type,
						nullable: /^y/i.test(text(r.is_nullable)),
						pos: r.ordinal_position,
						kind: kindOf.get(text(r.table_name)) ?? 'table',
						pk: pk.has(`${text(r.table_name)}\u001f${text(r.column_name)}`),
					})),
				);
				const relations = toKeys(db, foreign).map((k, i) => ({ name: k.name || `fk_${i}`, from: k.from, fromColumns: k.columns, to: k.table, toSchema: k.schema, toColumns: k.otherColumns }));
				return { tables, relations };
			},
			async tableDetails(schema: string, table: string): Promise<TableDetails> {
				const db = await databaseOf(schema);
				const named = splitSpannerSchema(schema).named || defaultSchema(db);
				const [indexes, indexColumns, outgoing, incoming, ddl, parent] = await Promise.all([
					optional(db, `select i.index_name, i.index_type, i.is_unique, i.is_null_filtered, i.index_state from information_schema.indexes i where ${oneTable(db, schema, table, 'i')}`),
					optional(db, `select ic.index_name, ic.column_name, ic.ordinal_position, ic.column_ordering from information_schema.index_columns ic where ${oneTable(db, schema, table, 'ic')} order by ic.index_name, ic.ordinal_position`),
					optional(db, FOREIGN(oneTable(db, schema, table, 'k'))),
					optional(db, FOREIGN(`u.table_schema = ${lit(named, db.dialect)} and u.table_name = ${lit(table, db.dialect)}`)),
					call<{ statements?: string[] }>(`${db.path}/ddl`).catch(() => ({ statements: [] as string[] })),
					optional(db, `select t.parent_table_name, t.on_delete_action from information_schema.tables t where ${oneTable(db, schema, table, 't')}`),
				]);
				const columnsOf = (index: string): string[] =>
					indexColumns.filter(r => text(r.index_name) === index && r.ordinal_position !== null && r.ordinal_position !== undefined).map(r => `${text(r.column_name)}${/desc/i.test(text(r.column_ordering)) ? ' DESC' : ''}`);
				const storing = (index: string): string[] => indexColumns.filter(r => text(r.index_name) === index && (r.ordinal_position === null || r.ordinal_position === undefined)).map(r => text(r.column_name));
				const tableIndexes: TableIndex[] = indexes
					.map(r => {
						const name = text(r.index_name);
						const primary = /^PRIMARY_KEY$/i.test(text(r.index_type)) || name === 'PRIMARY_KEY';
						const extra = [storing(name).length ? `STORING (${storing(name).join(', ')})` : '', flag(r.is_null_filtered) ? 'NULL_FILTERED' : '', text(r.index_state) && !/READ_WRITE/i.test(text(r.index_state)) ? text(r.index_state) : '']
							.filter(Boolean)
							.join(' ');
						return { name, columns: columnsOf(name), unique: primary || flag(r.is_unique), primary, ...(extra ? { definition: extra } : {}) };
					})
					.sort((a, b) => (a.primary ? -1 : b.primary ? 1 : a.name.localeCompare(b.name)));
				const foreignKeys = toKeys(db, outgoing).map(({ from: _from, ...k }) => k);
				const referencedBy = toKeys(db, incoming).map(k => ({ name: k.name, schema, table: k.from, columns: k.otherColumns, otherColumns: k.columns }));
				const pk = tableIndexes.find(i => i.primary)?.columns ?? [];
				// The table's own statements from the database's DDL: CREATE TABLE, its indexes and ALTERs.
				const escaped = mutationTable(schema, table).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
				const mine = new RegExp(`^\\s*(CREATE\\s+TABLE\\s+[\`"]?${escaped}[\`"]?\\s*\\(|CREATE\\s+(UNIQUE\\s+)?(NULL_FILTERED\\s+)?INDEX\\s+\\S+\\s+ON\\s+[\`"]?${escaped}[\`"]?[\\s(]|ALTER\\s+TABLE\\s+[\`"]?${escaped}[\`"]?\\s)`, 'i');
				const interleave = text(parent[0]?.parent_table_name);
				return {
					foreignKeys,
					referencedBy,
					indexes: tableIndexes,
					constraints: [
						...(pk.length ? [{ name: 'PRIMARY KEY', type: 'primary' as const, definition: `PRIMARY KEY (${pk.join(', ')})` }] : []),
						...(interleave ? [{ name: 'INTERLEAVE', type: 'foreign' as const, definition: `INTERLEAVE IN PARENT ${interleave}${text(parent[0]?.on_delete_action) ? ` ON DELETE ${text(parent[0]?.on_delete_action)}` : ''}` }] : []),
						...foreignKeys.map(k => ({ name: k.name, type: 'foreign' as const, definition: `FOREIGN KEY (${k.columns.join(', ')}) REFERENCES ${k.table} (${k.otherColumns.join(', ')})` })),
					],
					triggers: [],
					ddl: (ddl.statements ?? []).filter(s => mine.test(s)).join(';\n\n') + ((ddl.statements ?? []).some(s => mine.test(s)) ? ';' : ''),
				};
			},
			async columnCatalog() {
				const list = (known.length ? known : await databases()).slice(0, MAX_CATALOG_DATABASES);
				const parts = await Promise.all(
					list.map(async db =>
						(await optional(db, COLUMNS(SYSTEM('c')))).map(r => ({ schema: schemaName(db, text(r.table_schema)), table: r.table_name, name: r.column_name, type: r.spanner_type, nullable: /^y/i.test(text(r.is_nullable)) })),
					),
				);
				return toColumnNames(parts.flat());
			},
			async useSchema(schema: string | null) {
				current = schema ? { schema } : onlyDatabase && known[0] ? { schema: `${known[0].instance}.${known[0].id}` } : null;
			},
			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement): Promise<QueryResult> {
				const started = Date.now();
				const statement = sql.trim().replace(/;\s*$/, '');
				const command = spannerCommand(statement);
				if (command) return adminRows(command, started);
				const { db } = await consoleDatabase();
				const word = firstWord(statement);
				if (DDL.test(word)) {
					await runDdl(db, statement);
					return { ...queryResult([], [], started), notices: [`Schema of ${db.instance}/${db.id} changed`] };
				}
				// Spanner has no DML inside WITH: the first word tells.
				const dml = DML.test(word);
				const result = dml ? await runDml(db, statement, maxRows, bound) : await execute(db, statement, { limit: maxRows, transaction: READ, bound, console: true });
				// DML without THEN RETURN / RETURNING: the rows it changed.
				if (dml && !result.fields.length) return queryResult([], [], started, result.rowCount ?? 0);
				return queryResult(
					result.fields.map(f => f.name || ''),
					result.rows,
					started,
					dml ? result.rowCount : undefined,
					maxRows,
					result.truncated,
				);
			},
			async cancel() {
				for (const controller of running) {
					running.delete(controller);
					controller.abort(new Error('Stopped'));
				}
			},
			native,
			async close() {
				for (const controller of running) controller.abort(new Error('Closed'));
				// Sessions are freed on the server; one that stays goes away after an hour by itself.
				await Promise.all(
					[...sessions.values()].map(async s =>
						call(await s, { method: 'DELETE', timeout: 3000 })
							.then(() => undefined)
							.catch(() => undefined),
					),
				);
			},
		};
	},
};
