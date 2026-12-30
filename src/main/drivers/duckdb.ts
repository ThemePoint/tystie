import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DuckDBInstance, ResultReturnType, listValue, type DuckDBConnection, type DuckDBValue } from '@duckdb/node-api';
import type { BoundStatement } from '../../shared/sqlParams';
import type { Connection } from '../../shared/ipc';
import { infoTable, readSection, type PlatformInfo } from '../../shared/platformInfo';
import { toGroups, type Row } from './catalog';
import { infoSchemaCatalog } from './infoSchema';
import { MAX_QUERY_ROWS, queryResult, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * DuckDB files through @duckdb/node-api (native; loaded at runtime, not bundled). One connection runs
 * one statement at a time, so calls are queued. Catalog: information_schema plus duckdb_* functions.
 * MotherDuck: the same, opened as `md:<database>` with an access token (see motherduckDriver).
 */

/** DuckDB's value classes (timestamps, decimals, lists, …) print themselves; plain objects would turn into JSON. */
const plain = (value: DuckDBValue): unknown => {
	if (value === null || typeof value !== 'object') return typeof value === 'bigint' ? value.toString() : value;
	if (value instanceof Uint8Array) return value;
	return String(value);
};
const lit = (value: string): string => `'${value.replace(/'/g, "''")}'`;

export const duckdbDriver: Driver = {
	async open(connection: Connection): Promise<DriverSession> {
		const file = connection.filePath ?? '';
		// DuckDB would create a missing file; a moved or deleted database should be an error.
		if (!existsSync(file)) throw new Error(`File not found: ${file}`);
		// Read-only connections open the file read-only, so DuckDB itself refuses writes (and other processes may open it too).
		const instance = await DuckDBInstance.create(file, connection.readOnly ? { access_mode: 'READ_ONLY' } : {});
		return duckdbSession(instance, 'DuckDB');
	},
};

/**
 * Where DuckDB keeps what MotherDuck needs on this machine (its motherduck extension, about 65 MB,
 * downloaded on first use): tystie's own folder, not ~/.duckdb. Outside the app (scripts, tests): the
 * folder in TYSTIE_DUCKDB_HOME, else one in the temp folder.
 */
async function duckdbHome(): Promise<string> {
	const electron = (await import('electron').catch(() => null)) as { app?: { getPath?: (name: string) => string } } | null;
	const userData = typeof electron?.app?.getPath === 'function' ? electron.app.getPath('userData') : null;
	const home = userData ? path.join(userData, 'duckdb') : process.env.TYSTIE_DUCKDB_HOME || path.join(os.tmpdir(), 'tystie-duckdb');
	mkdirSync(path.join(home, 'extensions'), { recursive: true });
	return home;
}

/**
 * MotherDuck through the bundled DuckDB: `md:<database>` (empty: the account's default database) with
 * the access token. The token is always passed: without one the extension would open the browser
 * for a login, which a desktop app connecting in the background must not do.
 */
export const motherduckDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const token = (endpoint.password ?? '').trim();
		if (!token) throw new Error('MotherDuck needs an access token (Settings → Access tokens in MotherDuck)');
		const database = connection.database.trim().replace(/^md:/i, '');
		if (/[?&\s]/.test(database)) throw new Error(`Not a database name: ${database}`);
		const home = await duckdbHome();
		const instance = await DuckDBInstance.create(`md:${database}`, {
			motherduck_token: token,
			home_directory: home,
			extension_directory: path.join(home, 'extensions'),
			custom_user_agent: 'tystie',
		}).catch((err: unknown) => {
			const message = (err as Error)?.message ?? String(err);
			throw new Error(/token|unauthori[sz]ed|authenticat|401|403/i.test(message) ? `MotherDuck did not accept the access token: ${message}` : message);
		});
		return duckdbSession(instance, 'MotherDuck', true);
	},
};

/** A session on an open DuckDB instance (a file or MotherDuck); `remote`: MotherDuck's databases and its overview. */
async function duckdbSession(instance: DuckDBInstance, product: 'DuckDB' | 'MotherDuck', remote: boolean = false): Promise<DriverSession> {
	const db: DuckDBConnection = await instance.connect();

	let queue: Promise<unknown> = Promise.resolve();
	const serial = <T>(task: () => Promise<T>): Promise<T> => {
		const next = queue.then(task, task);
		queue = next.catch(() => undefined);
		return next;
	};
	const run = (sql: string): Promise<Row[]> =>
		serial(async () => {
			const result = await db.run(sql);
			const names = result.columnNames();
			return (await result.getRows()).map(r => Object.fromEntries(names.map((n, i) => [n, plain(r[i])])));
		});

	const [version, current] = await Promise.all([run('select version() as v'), run('select current_database() as d')]);
	const database = String(current[0]?.d ?? '');

	const catalog = infoSchemaCatalog(run, {
		hidden: ['information_schema', 'pg_catalog'],
		defaultSchema: 'main',
		catalog: database,
		tableStats: () => run(`select schema_name as schema, table_name as name, estimated_size as rows, 0 as size from duckdb_tables() where database_name = ${lit(database)}`),
		ddl: async (schema, table) => {
			const rows = await run(`select sql from duckdb_tables() where database_name = ${lit(database)} and schema_name = ${lit(schema)} and table_name = ${lit(table)}
					union all select sql from duckdb_views() where database_name = ${lit(database)} and schema_name = ${lit(schema)} and view_name = ${lit(table)}`);
			return String(rows[0]?.sql ?? '');
		},
		groups: () =>
			run(`select schema_name as schema, 'function' as kind, function_name as name, function_type as detail
						from duckdb_functions() where not internal and database_name = ${lit(database)}
					union all select schema_name, 'sequence', sequence_name, null from duckdb_sequences() where database_name = ${lit(database)}
					union all select schema_name, 'type', type_name, logical_type from duckdb_types() where not internal and database_name = ${lit(database)}`),
		objects: async () => toGroups(await run(`select 'extension' as kind, extension_name as name, extension_version as detail from duckdb_extensions() where loaded`)),
	});

	return {
		serverVersion: `${product} ${String(version[0]?.v ?? '')}`.trim(),
		...(remote ? { platformInfo: motherduckInfo(run) } : {}),
		ping: async () => void (await run('select 1')),
		listSchemas: () => catalog.schemas(),
		listObjects: () => catalog.objects(),
		tableInfo: (schema, table) => catalog.tableInfo(schema, table),
		diagram: schema => catalog.diagram(schema),
		tableDetails: (schema, table) => catalog.tableDetails(schema, table),
		columnCatalog: () => catalog.columns(),
		transaction: work =>
			serial(async () => {
				await db.run('begin transaction');
				try {
					await work(async (sql, params) => {
						const result = await db.run(sql, params as DuckDBValue[]);
						return result.rowsChanged;
					});
					await db.run('commit');
				} catch (err) {
					await db.run('rollback').catch(() => undefined);
					throw err;
				}
			}),
		useSchema: schema =>
			serial(async () => {
				await db.run(`use "${database.replace(/"/g, '""')}"."${(schema ?? 'main').replace(/"/g, '""')}"`);
			}),
		bindsParams: true,
		async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement) {
			const started = Date.now();
			return serial(async () => {
				// Streamed: `select * from huge_table` reads chunks until the limit, not the whole table.
				const result = bound
					? await db.stream(
							sql,
							bound.values.map(v => (Array.isArray(v) ? listValue(v) : v)),
						)
					: await db.stream(sql);
				const columns = result.columnNames();
				if (result.returnType !== ResultReturnType.QUERY_RESULT) return queryResult([], [], started, result.rowsChanged);
				const rows: unknown[][] = [];
				while (rows.length <= maxRows) {
					const chunk = await result.fetchChunk();
					if (!chunk || chunk.rowCount === 0) break;
					for (const r of chunk.getRows()) rows.push(r.map(plain));
				}
				return queryResult(columns, rows, started, undefined, maxRows);
			});
		},
		cancel: async () => db.interrupt(),
		close: async () => {
			db.closeSync();
			instance.closeSync();
		},
	};
}

/** MotherDuck's overview: the databases of the account (attached by the extension), read-only. */
function motherduckInfo(run: (sql: string) => Promise<Row[]>): () => Promise<PlatformInfo> {
	return async () => {
		const databases = await readSection('databases', 'database', async () => {
			const rows = await run(`select database_name as name, type, readonly, coalesce(path, '') as path from duckdb_databases() where not internal order by database_name`);
			const shown = rows.filter(r => r.name !== 'temp' && r.name !== 'system');
			return {
				stats: [{ label: 'databases', value: shown.length, format: 'count' }],
				table: infoTable(['name', 'type', 'readonly', 'path'], shown, ['name', 'type', 'readonly', 'path'], ['mono', 'text', 'text', 'mono']),
			};
		});
		return { sections: [databases], attention: [] };
	};
}
