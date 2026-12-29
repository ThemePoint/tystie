import { ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { IPC } from '../../shared/ipc';
import type { QueryBookEntry } from '../../shared/queryBook';
import { getVaultData, updateVaultData } from '../storage/vaultStore';
import { entryFromInput } from '../storage/queryBookSchema';

/** The Query Book: entries of the unlocked account, kept in its vault; every input is checked in entryFromInput. */
export function registerQueryBookIpc(): void {
	ipcMain.handle(IPC.QUERY_BOOK_LIST, (): QueryBookEntry[] => getVaultData().queryBook ?? []);

	ipcMain.handle(IPC.QUERY_BOOK_SAVE, (_e, input: unknown): { entries: QueryBookEntry[]; id: string } => {
		const entry = entryFromInput(input, getVaultData().queryBook ?? [], randomUUID);
		const data = updateVaultData(d => {
			const list = [...(d.queryBook ?? [])];
			const index = list.findIndex(e => e.id === entry.id);
			if (index >= 0) list[index] = entry;
			else list.push(entry);
			d.queryBook = list;
		});
		return { entries: data.queryBook ?? [], id: entry.id };
	});

	ipcMain.handle(IPC.QUERY_BOOK_DELETE, (_e, id: unknown): QueryBookEntry[] => {
		if (typeof id !== 'string') throw new Error('Unknown snippet');
		return updateVaultData(d => void (d.queryBook = (d.queryBook ?? []).filter(e => e.id !== id))).queryBook ?? [];
	});
}
