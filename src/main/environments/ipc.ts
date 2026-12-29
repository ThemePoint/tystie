import { ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { IPC, type EnvironmentDef, type EnvironmentInput } from '../../shared/ipc';
import { getVaultData, updateVaultData } from '../storage/vaultStore';

// Environments live in the unlocked account's vault, like categories. Values are validated by the
// vault schema in updateVaultData: an invalid one throws there and nothing is written.

export function registerEnvironmentsIpc(): void {
	ipcMain.handle(IPC.ENVIRONMENTS_LIST, (): EnvironmentDef[] => getVaultData().environments);

	ipcMain.handle(IPC.ENVIRONMENT_CREATE, (_e, input: EnvironmentInput): EnvironmentDef[] => {
		if (typeof input?.name !== 'string' || !input.name.trim()) throw new Error('An environment needs a name');
		return updateVaultData(c => c.environments.push({ id: randomUUID(), name: input.name, short: input.short ?? '', color: input.color, frame: input.frame === true, confirm: input.confirm === true })).environments;
	});

	ipcMain.handle(
		IPC.ENVIRONMENT_UPDATE,
		(_e, id: string, patch: Partial<EnvironmentInput>): EnvironmentDef[] =>
			updateVaultData(c => {
				const environment = c.environments.find(env => env.id === id);
				if (!environment) throw new Error(`Unknown environment: ${id}`);
				if (patch?.name !== undefined) environment.name = patch.name;
				if (patch?.short !== undefined) environment.short = patch.short;
				if (patch?.color !== undefined) environment.color = patch.color;
				if (patch?.frame !== undefined) environment.frame = patch.frame;
				if (patch?.confirm !== undefined) environment.confirm = patch.confirm;
			}).environments,
	);

	// Connections of a deleted environment lose it (done by normalize() in the vault store).
	ipcMain.handle(IPC.ENVIRONMENT_DELETE, (_e, id: string): EnvironmentDef[] => updateVaultData(c => void (c.environments = c.environments.filter(env => env.id !== id))).environments);

	ipcMain.handle(
		IPC.ENVIRONMENTS_REORDER,
		(_e, ids: string[]): EnvironmentDef[] =>
			updateVaultData(c => {
				const position = (id: string): number => (Array.isArray(ids) && ids.includes(id) ? ids.indexOf(id) : Number.MAX_SAFE_INTEGER);
				c.environments.sort((a, b) => position(a.id) - position(b.id));
			}).environments,
	);
}
