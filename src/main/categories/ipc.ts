import { ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { IPC, type Category, type CategoryInput } from '../../shared/ipc';
import { getVaultData, updateVaultData } from '../storage/vaultStore';

// Categories live in the unlocked account's vault. Names and colours are validated by the vault
// schema in updateVaultData — an invalid value throws there and nothing is written.

export function registerCategoriesIpc(): void {
	ipcMain.handle(IPC.CATEGORIES_LIST, (): Category[] => getVaultData().categories);

	ipcMain.handle(IPC.CATEGORY_CREATE, (_e, input: CategoryInput): Category[] => updateVaultData(c => c.categories.push({ id: randomUUID(), name: input?.name, color: input?.color })).categories);

	ipcMain.handle(
		IPC.CATEGORY_UPDATE,
		(_e, id: string, patch: Partial<CategoryInput>): Category[] =>
			updateVaultData(c => {
				const category = c.categories.find(cat => cat.id === id);
				if (!category) throw new Error(`Unknown category: ${id}`);
				if (patch?.name !== undefined) category.name = patch.name;
				if (patch?.color !== undefined) category.color = patch.color;
			}).categories,
	);

	// Connections of a deleted category become uncategorized (done by normalize() in the vault store).
	ipcMain.handle(IPC.CATEGORY_DELETE, (_e, id: string): Category[] => updateVaultData(c => void (c.categories = c.categories.filter(cat => cat.id !== id))).categories);

	ipcMain.handle(
		IPC.CATEGORIES_REORDER,
		(_e, ids: string[]): Category[] =>
			updateVaultData(c => {
				const position = (id: string): number => (ids.includes(id) ? ids.indexOf(id) : Number.MAX_SAFE_INTEGER);
				c.categories.sort((a, b) => position(a.id) - position(b.id));
			}).categories,
	);
}
