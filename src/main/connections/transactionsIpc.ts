import { ipcMain } from 'electron';
import { IPC, type QueryResult } from '../../shared/ipc';
import { cleanParams } from '../../shared/sqlParams';
import { TRANSACTION_KEY_PATTERN, type HeldTransaction } from '../../shared/transactions';
import * as transactions from '../drivers/transactions';

const keyOf = (raw: unknown): string => {
	if (typeof raw !== 'string' || !TRANSACTION_KEY_PATTERN.test(raw)) throw new Error('Invalid transaction');
	return raw;
};

/** Held transactions of consoles: run in one, commit, roll back, list (see main/drivers/transactions). */
export function registerTransactionsIpc(): void {
	ipcMain.handle(IPC.TRANSACTION_SUPPORTED, (_e, id: unknown): boolean => typeof id === 'string' && transactions.canHold(id));
	ipcMain.handle(IPC.TRANSACTION_QUERY, (_e, key: unknown, id: unknown, sql: unknown, maxRows: unknown, schema: unknown, params: unknown): Promise<QueryResult> => {
		if (typeof id !== 'string') throw new Error('Not connected');
		if (typeof sql !== 'string' || !sql.trim()) throw new Error('Empty statement');
		return transactions.query(keyOf(key), id, sql, typeof maxRows === 'number' && Number.isFinite(maxRows) ? maxRows : undefined, typeof schema === 'string' && schema ? schema.slice(0, 200) : undefined, cleanParams(params));
	});
	ipcMain.handle(IPC.TRANSACTION_COMMIT, (_e, key: unknown) => transactions.commit(keyOf(key)));
	ipcMain.handle(IPC.TRANSACTION_ROLLBACK, (_e, key: unknown) => transactions.rollback(keyOf(key)));
	ipcMain.handle(IPC.TRANSACTION_CANCEL, (_e, key: unknown): Promise<void> => transactions.cancel(keyOf(key)));
	ipcMain.handle(IPC.TRANSACTION_LIST, (): HeldTransaction[] => transactions.list());
}
