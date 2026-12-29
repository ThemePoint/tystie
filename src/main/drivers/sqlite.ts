import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { Connection } from '../../shared/ipc';
import { MAX_QUERY_ROWS, queryResult, type Driver, type DriverSession, type Exec } from './types';
import { sqliteCatalog } from './catalog';
import type { BoundStatement } from '../../shared/sqlParams';

/** SQLite has no booleans (1 and 0) and no lists. */
function sqliteValues(bound: BoundStatement): (string | number | null)[] {
	return bound.values.map(v => {
		if (Array.isArray(v)) throw new Error('SQLite cannot bind a list. Use one parameter per value, e.g. in (:a, :b)');
		return typeof v === 'boolean' ? (v ? 1 : 0) : v;
	});
}

export const sqliteDriver: Driver = {
	async open(connection: Connection): Promise<DriverSession> {
		const file = connection.filePath ?? '';
		// SQLite would silently create a missing file; a moved or deleted database should be an error.
		if (!existsSync(file)) throw new Error(`File not found: ${file}`);
		// Read-only connections open the file read-only, so SQLite itself refuses writes.
		const db = new DatabaseSync(file, { readOnly: !!connection.readOnly });
		const version = db.prepare('select sqlite_version() as v').get() as { v: string };
		const catalog = sqliteCatalog(async sql => db.prepare(sql).all() as Record<string, unknown>[]);
		return {
			serverVersion: `SQLite ${version.v}`,
			ping: async () => void db.prepare('select 1').get(),
			listSchemas: () => catalog.schemas(),
			listObjects: () => catalog.objects(),
			tableInfo: (schema, table) => catalog.tableInfo(schema, table),
			diagram: schema => catalog.diagram(schema),
			tableDetails: (schema, table) => catalog.tableDetails(schema, table),
			columnCatalog: () => catalog.columns(),
			async transaction(work: (exec: Exec) => Promise<void>) {
				db.exec('begin');
				try {
					await work(async (sql, params) => Number(db.prepare(sql).run(...params).changes));
					db.exec('commit');
				} catch (err) {
					if (db.isTransaction) db.exec('rollback');
					throw err;
				}
			},
			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement) {
				const started = Date.now();
				const statement = db.prepare(sql);
				const values = bound ? sqliteValues(bound) : [];
				const columns = statement.columns().map(c => c.name);
				// Statements without columns (insert, create, …) just run.
				if (columns.length === 0) {
					const { changes } = statement.run(...values);
					return queryResult([], [], started, Number(changes));
				}
				statement.setReturnArrays(true);
				const rows: unknown[][] = [];
				let truncated = false;
				for (const row of statement.iterate(...values)) {
					if (rows.length === maxRows) {
						truncated = true;
						break;
					}
					rows.push(row as unknown as unknown[]);
				}
				return queryResult(columns, rows, started, undefined, maxRows, truncated);
			},
			close: async () => db.close(),
		};
	},
};
