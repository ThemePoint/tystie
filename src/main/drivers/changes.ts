import type { CellValue, TableChanges, TableShape } from '../../shared/ipc';
import { dialectOf } from '../../shared/platforms';
import type { PlatformId } from '../../shared/platforms';
import { placeholder, qualifiedName, quoteIdent } from '../../shared/sqlNames';
import type { Exec } from './types';

/** More edits than this in one go are refused; the data view shows at most a page of rows anyway. */
const MAX_CHANGES = 10_000;

interface Statement {
	sql: string;
	params: CellValue[];
	/** Exactly one row must change (update and delete by primary key), otherwise everything is rolled back. */
	exactlyOne: boolean;
}

/** Checks the changes against the table's columns and key and turns them into parameterized statements. */
export function buildStatements(engine: PlatformId, schema: string, table: string, shape: TableShape, changes: TableChanges): Statement[] {
	const { updates = [], inserts = [], deletes = [] } = changes;
	if (updates.length + inserts.length + deletes.length > MAX_CHANGES) throw new Error(`At most ${MAX_CHANGES} changes can be saved at once`);
	const writable = new Set(shape.columns.filter(c => !c.generated).map(c => c.name));
	const key = shape.primaryKey;
	const name = qualifiedName(engine, schema, table);
	const q = (column: string): string => quoteIdent(engine, column);

	const checkValues = (values: Record<string, CellValue>): [string, CellValue][] => {
		const entries = Object.entries(values ?? {});
		for (const [column, value] of entries) {
			if (!writable.has(column)) throw new Error(`Column ${column} can't be written`);
			if (value !== null && typeof value !== 'string') throw new Error(`Invalid value for ${column}`);
		}
		return entries;
	};
	const where = (keyValues: Record<string, CellValue>, params: CellValue[]): string => {
		const columns = Object.keys(keyValues ?? {});
		if (columns.length !== key.length || !key.every(k => columns.includes(k))) throw new Error('A row is not identified by its primary key');
		return key
			.map(k => {
				const value = keyValues[k];
				if (value === null || typeof value !== 'string') throw new Error('A row is not identified by its primary key');
				params.push(value);
				return `${q(k)} = ${placeholder(engine, params.length)}`;
			})
			.join(' and ');
	};

	const statements: Statement[] = [];
	// Deletes first, so a row can be removed and added again with the same key.
	for (const change of deletes) {
		const params: CellValue[] = [];
		statements.push({ sql: `delete from ${name} where ${where(change.key, params)}`, params, exactlyOne: true });
	}
	for (const change of updates) {
		const entries = checkValues(change.values);
		if (entries.length === 0) continue;
		const params: CellValue[] = [];
		const set = entries
			.map(([column, value]) => {
				params.push(value);
				return `${q(column)} = ${placeholder(engine, params.length)}`;
			})
			.join(', ');
		statements.push({ sql: `update ${name} set ${set} where ${where(change.key, params)}`, params, exactlyOne: true });
	}
	for (const change of inserts) {
		const entries = checkValues(change.values);
		const params = entries.map(([, value]) => value);
		const sql =
			entries.length === 0
				? dialectOf(engine) === 'mysql'
					? `insert into ${name} () values ()`
					: `insert into ${name} default values`
				: `insert into ${name} (${entries.map(([column]) => q(column)).join(', ')}) values (${params.map((_v, i) => placeholder(engine, i + 1)).join(', ')})`;
		statements.push({ sql, params, exactlyOne: false });
	}
	return statements;
}

/** Runs the statements inside a transaction (see DriverSession.transaction). */
export async function runStatements(exec: Exec, statements: Statement[]): Promise<void> {
	for (const statement of statements) {
		const changed = await exec(statement.sql, statement.params);
		if (!statement.exactlyOne || changed === 1) continue;
		// The messages name no values: they end up in the log.
		throw new Error(changed === 0 ? 'An edited row no longer exists in the table. Nothing was saved; reload the data and try again.' : `The primary key of an edited row matched ${changed} rows. Nothing was saved.`);
	}
}
