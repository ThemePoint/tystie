import { ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { IPC } from '../../shared/ipc';
import { WORKSPACE_VERSION, WORKSPACES_MAX, type Workspace, type WorkspaceInput, type WorkspaceTab } from '../../shared/workspaces';
import { getVaultData, updateVaultData } from '../storage/vaultStore';
import { readableWorkspaces, workspaceSchema, workspaceTabSchema } from '../storage/workspaceSchema';

const tabsOf = (raw: unknown): WorkspaceTab[] => {
	if (!Array.isArray(raw)) throw new Error('Invalid tabs');
	return raw.map(tab => workspaceTabSchema.parse(tab));
};

const nameOf = (raw: unknown): string => {
	const name = typeof raw === 'string' ? raw.trim() : '';
	if (!name) throw new Error('A name is needed');
	return name;
};

/** Recent tabs per connection and named workspaces (see shared/workspaces). */
export function registerWorkspacesIpc(): void {
	ipcMain.handle(IPC.WORKSPACE_RECENT_GET, (): Record<string, WorkspaceTab[]> => (getVaultData().recentTabs ?? {}) as Record<string, WorkspaceTab[]>);
	ipcMain.handle(IPC.WORKSPACE_RECENT_SAVE, (_e, connectionId: unknown, tabs: unknown): void => {
		if (typeof connectionId !== 'string' || !getVaultData().connections.some(c => c.id === connectionId)) return;
		const list = tabsOf(tabs).filter(t => t.connectionId === connectionId);
		if (!list.length) return;
		updateVaultData(d => void (d.recentTabs = { ...(d.recentTabs ?? {}), [connectionId]: list }));
	});

	/** In the order the user gave them (Manage workspaces); new ones go last. */
	const list = (): Workspace[] => readableWorkspaces(getVaultData().workspaces);
	ipcMain.handle(IPC.WORKSPACES_LIST, (): Workspace[] => list());
	/** Saves under `name`; a workspace of that name is replaced (same id), as "save" over an older state. */
	ipcMain.handle(IPC.WORKSPACE_SAVE, (_e, input: WorkspaceInput): Workspace[] => {
		const name = nameOf(input?.name);
		const now = new Date().toISOString();
		const existing = readableWorkspaces(getVaultData().workspaces).find(w => w.name.toLowerCase() === name.toLowerCase());
		const workspace = workspaceSchema.parse({
			v: WORKSPACE_VERSION,
			id: existing?.id ?? randomUUID(),
			name,
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
			tabs: tabsOf(input?.tabs),
			...(typeof input?.active === 'number' ? { active: input.active } : {}),
			...(typeof input?.side === 'number' ? { side: input.side } : {}),
		});
		updateVaultData(d => {
			const all = d.workspaces ?? [];
			const at = all.findIndex(w => (w as { id?: unknown }).id === workspace.id);
			// Saving over one keeps its place in the list.
			if (at >= 0) d.workspaces = all.map((w, i) => (i === at ? workspace : w));
			else if (all.length >= WORKSPACES_MAX) throw new Error(`At most ${WORKSPACES_MAX} workspaces`);
			else d.workspaces = [...all, workspace];
		});
		return list();
	});
	ipcMain.handle(IPC.WORKSPACE_RENAME, (_e, id: unknown, rawName: unknown): Workspace[] => {
		const name = nameOf(rawName);
		if (readableWorkspaces(getVaultData().workspaces).some(w => w.id !== id && w.name.toLowerCase() === name.toLowerCase())) throw new Error('A workspace of this name exists already');
		updateVaultData(d => void (d.workspaces = (d.workspaces ?? []).map(w => ((w as Workspace).id === id ? workspaceSchema.parse({ ...(w as Workspace), name, updatedAt: new Date().toISOString() }) : w))));
		return list();
	});
	/** New order by id; ids left out keep their relative order after the given ones. */
	ipcMain.handle(IPC.WORKSPACE_REORDER, (_e, ids: unknown): Workspace[] => {
		if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new Error('Invalid order');
		const rank = new Map((ids as string[]).map((id, i) => [id, i]));
		updateVaultData(d => {
			const all = d.workspaces ?? [];
			const pos = (w: unknown, i: number): number => rank.get((w as { id?: string }).id ?? '') ?? ids.length + i;
			d.workspaces = all
				.map((w, i) => ({ w, k: pos(w, i) }))
				.sort((a, b) => a.k - b.k)
				.map(x => x.w);
		});
		return list();
	});
	ipcMain.handle(IPC.WORKSPACE_DELETE, (_e, id: unknown): Workspace[] => {
		updateVaultData(d => void (d.workspaces = (d.workspaces ?? []).filter(w => (w as Workspace).id !== id)));
		return list();
	});
}
