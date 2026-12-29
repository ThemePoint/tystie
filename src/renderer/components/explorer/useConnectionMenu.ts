import { hasQueries, isSqlPlatform } from '../../../shared/platforms';
import { useI18n } from 'vue-i18n';
import { ArchiveRestore, Copy, DatabaseBackup, FileUp, FolderInput, LayoutDashboard, Pencil, Plug, RefreshCw, Logs, SquareTerminal, Star, Trash2, Unplug } from 'lucide-vue-next';
import { backupFamily } from '../../../shared/backup';
import { useBackup } from '../../composables/useBackup';
import { useBoards } from '../../composables/useBoards';
import { useQueryDocs } from '../../composables/useQueryDocs';
import { useLogs } from '../../composables/useLogs';
import type { Connection } from '../../../shared/ipc';
import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu';
import { useConfirm } from '../../composables/useConfirm';
import { useExplorer } from '../../composables/useExplorer';
import { useView } from '../../composables/useView';
import { useConnectionSelection } from './useConnectionSelection';

/** Context menu of a connection in the explorer (right click / two-finger click); of all selected ones when it is part of a selection. */
export function useConnectionMenu(): (event: MouseEvent, connection: Connection) => Promise<void> {
	const { t } = useI18n();
	const { connections, categories, statusOf, connect, disconnect, refresh, toggleFavorite, duplicateConnection, selectConnection, arrangeConnections } = useExplorer();
	const { openConnectionDialog, openExportDialog } = useView();
	const selection = useConnectionSelection();
	const { showContextMenu } = useContextMenu();
	const { showConnectionLogs } = useLogs();
	const docs = useQueryDocs();

	const deleteConnections = useConnectionDelete();
	const confirmDelete = (connection: Connection): Promise<void> => deleteConnections([connection.id]);

	/** "TMS (copy)", then "TMS (copy 2)", … — whichever name is still free. */
	function copyName(name: string): string {
		const taken = new Set(connections.value.map(c => c.name));
		for (let n = 1; ; n++) {
			const candidate = t('explorer.copyName', { name, n }, n);
			if (!taken.has(candidate)) return candidate;
		}
	}

	async function duplicate(connection: Connection): Promise<void> {
		// Open the copy right away, so it can be renamed or pointed elsewhere.
		openConnectionDialog(await duplicateConnection(connection.id, copyName(connection.name)));
	}

	async function bulkMenu(event: MouseEvent, ids: string[]): Promise<void> {
		const list = ids.map(id => connections.value.find(c => c.id === id)).filter((c): c is Connection => !!c);
		const n = list.length;
		const anyOpen = list.some(c => statusOf(c.id) === 'connected' || statusOf(c.id) === 'connecting');
		const anyClosed = list.some(c => statusOf(c.id) === 'disconnected' || statusOf(c.id) === 'error');
		const allFavorite = list.every(c => c.favorite);
		const items: ContextMenuItem[] = [
			{ id: 'connect', label: t('explorer.bulk.connect', { n }), icon: Plug, enabled: anyClosed },
			{ id: 'disconnect', label: t('explorer.bulk.disconnect', { n }), icon: Unplug, enabled: anyOpen },
			{ type: 'separator' },
			{
				id: 'move',
				label: t('explorer.bulk.move'),
				icon: FolderInput,
				children: [
					...categories.value.map(c => ({ id: `move:${c.id}`, label: c.name, checked: list.every(x => x.categoryId === c.id) })),
					{ type: 'separator' as const },
					{ id: 'move:', label: t('explorer.uncategorized'), checked: list.every(x => !x.categoryId) },
				],
			},
			{ id: 'favorite', label: t('explorer.menu.favorite'), icon: Star, checked: allFavorite },
			{ id: 'export', label: t('explorer.bulk.export', { n }), icon: FileUp },
			{ type: 'separator' },
			{ id: 'delete', label: t('explorer.bulk.delete', { n }), icon: Trash2, danger: true },
		];
		const choice = await showContextMenu(event, items);
		if (!choice) return;
		if (choice.startsWith('move:')) {
			await arrangeConnections({ ids, target: null, position: 'after', categoryId: choice.slice(5) || null });
			return;
		}
		switch (choice) {
			case 'connect':
				for (const c of list) if (statusOf(c.id) === 'disconnected' || statusOf(c.id) === 'error') void connect(c.id);
				break;
			case 'disconnect':
				await Promise.all(list.filter(c => statusOf(c.id) !== 'disconnected').map(c => disconnect(c.id)));
				break;
			case 'favorite':
				for (const c of list) if (c.favorite === allFavorite) await toggleFavorite(c.id);
				break;
			case 'export':
				openExportDialog(ids);
				break;
			case 'delete':
				await deleteConnections(ids);
				break;
		}
	}

	return async (event, connection) => {
		const id = connection.id;
		const scope = selection.scope(id);
		if (scope.length > 1) return bulkMenu(event, scope);
		selection.clear();
		selectConnection(id);
		const status = statusOf(id);
		const live = status === 'connected';
		const items: ContextMenuItem[] = [
			live ? { id: 'disconnect', label: t('explorer.menu.disconnect'), icon: Unplug } : { id: 'connect', label: t('explorer.menu.connect'), icon: Plug, enabled: status !== 'connecting' },
			{ id: 'refresh', label: t('explorer.menu.refresh'), icon: RefreshCw, enabled: live },
			{ type: 'separator' },
			...(hasQueries(connection.engine)
				? [{ id: 'console', label: t('query.newConsole'), icon: SquareTerminal }, ...(isSqlPlatform(connection.engine) ? [{ id: 'board', label: t('boards.newWithConnection'), icon: LayoutDashboard }] : []), { type: 'separator' as const }]
				: []),
			// Dump tools need the live session (its tunnel and login); SQLite only its file.
			...(backupFamily(connection.engine)
				? [
						{
							id: 'backupMenu',
							label: t('backup.menu.group'),
							icon: DatabaseBackup,
							children: [
								{ id: 'backup', label: t('backup.menu.backup'), icon: DatabaseBackup, enabled: live || connection.engine === 'sqlite' },
								{ id: 'restore', label: t('backup.menu.restore'), icon: ArchiveRestore, enabled: (live || connection.engine === 'sqlite') && !connection.readOnly },
							],
						},
						{ type: 'separator' as const },
					]
				: []),
			{ id: 'edit', label: t('explorer.menu.edit'), icon: Pencil },
			{ id: 'duplicate', label: t('explorer.menu.duplicate'), icon: Copy },
			{ id: 'favorite', label: t('explorer.menu.favorite'), icon: Star, checked: connection.favorite },
			{ id: 'logs', label: t('explorer.menu.logs'), icon: Logs },
			{ type: 'separator' },
			{ id: 'delete', label: t('explorer.menu.delete'), icon: Trash2, danger: true },
		];
		const actions: Record<string, () => Promise<void> | void> = {
			connect: () => connect(id),
			disconnect: () => disconnect(id),
			refresh: () => refresh(id),
			console: async () => {
				await docs.newConsole(id, t('query.consoleName'));
				if (status === 'disconnected' || status === 'error') void connect(id);
			},
			board: () => void (useBoards().nameDialog.value = { mode: 'new', connectionId: id }),
			backup: () => useBackup().openBackup(id),
			restore: () => useBackup().openRestore(id),
			edit: () => openConnectionDialog(id),
			duplicate: () => duplicate(connection),
			favorite: () => toggleFavorite(id),
			logs: () => showConnectionLogs(id),
			delete: () => confirmDelete(connection),
		};
		const choice = await showContextMenu(event, items);
		if (choice) await actions[choice]?.();
	};
}

/**
 * Deletes connections after asking: one by name, several with their names listed. Used by the
 * context menus and ⌘⌫ in the explorer.
 */
export function useConnectionDelete(): (ids: string[]) => Promise<void> {
	const { t } = useI18n();
	const { connections, deleteConnection } = useExplorer();
	const { confirm } = useConfirm();
	const selection = useConnectionSelection();

	/** Up to 6 names, then "and 3 more". */
	function nameList(list: Connection[]): string {
		const shown = list.slice(0, 6).map(c => c.name);
		return list.length > 6 ? t('explorer.bulk.andMore', { names: shown.join(', '), n: list.length - 6 }) : shown.join(', ');
	}

	return async ids => {
		const list = ids.map(id => connections.value.find(c => c.id === id)).filter((c): c is Connection => !!c);
		if (!list.length) return;
		const n = list.length;
		const ok = await confirm(
			n === 1
				? {
						title: t('explorer.deleteConfirm.title', { name: list[0].name }),
						message: t('explorer.deleteConfirm.message'),
						confirmLabel: t('explorer.deleteConfirm.confirm'),
						cancelLabel: t('explorer.deleteConfirm.cancel'),
						destructive: true,
					}
				: {
						title: t('explorer.bulk.deleteTitle', { n }),
						message: t('explorer.bulk.deleteMessage', { names: nameList(list) }),
						confirmLabel: t('explorer.bulk.deleteConfirm', { n }),
						cancelLabel: t('explorer.deleteConfirm.cancel'),
						destructive: true,
					},
		);
		if (!ok) return;
		for (const c of list) await deleteConnection(c.id);
		selection.clear();
	};
}
