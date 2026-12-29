import type { OpenTab } from '../../shared/ipc';
import { useExplorer } from './useExplorer';
import { useTabs } from './useTabs';
import { useView, type ConnectionSection, type SettingsSection, type View } from './useView';

/**
 * ⌘R reloads only the window; main keeps the connections. What the window showed (active tab, open
 * branches, page) goes into sessionStorage, which lives in memory for this window only and is gone
 * when the app quits, so table names never reach the disk this way.
 */
const KEY = 'querynook.reload';

interface Snapshot {
	accountId: string;
	active: OpenTab | null;
	/** The tab of the right pane in the split view. */
	side?: OpenTab | null;
	connectionId: string | null;
	expanded: string[];
	view: View;
	settingsSection: SettingsSection;
	connectionSection: ConnectionSection;
}

export function useReloadState(accountId: () => string | null) {
	const explorer = useExplorer();
	const tabs = useTabs();
	const view = useView();

	function save(): void {
		const account = accountId();
		if (!account) return;
		const strip = (key: string | null): OpenTab | null => {
			const tab = tabs.tabs.value.find(t => t.key === key);
			return tab ? (({ key: _key, ...rest }) => rest)(tab) : null;
		};
		const snapshot: Snapshot = {
			accountId: account,
			// The main pane's tab; the right one comes back as `side`.
			active: strip(tabs.mainKey.value),
			side: strip(tabs.sideKey.value),
			connectionId: explorer.selectedConnectionId.value,
			expanded: explorer.expandedKeys(),
			view: view.view.value,
			settingsSection: view.settingsSection.value,
			connectionSection: view.connectionSection.value,
		};
		sessionStorage.setItem(KEY, JSON.stringify(snapshot));
	}

	/** Brings the snapshot back once tabs are loaded; used only once. */
	function restore(): void {
		const raw = sessionStorage.getItem(KEY);
		sessionStorage.removeItem(KEY);
		if (!raw) return;
		let snapshot: Snapshot;
		try {
			snapshot = JSON.parse(raw) as Snapshot;
		} catch {
			return;
		}
		if (snapshot.accountId !== accountId()) return;
		const known = new Set(explorer.connections.value.map(c => c.id));
		explorer.restoreExpanded((snapshot.expanded ?? []).filter(k => known.has(k.split(':')[1])));
		if (snapshot.connectionId && known.has(snapshot.connectionId)) explorer.selectConnection(snapshot.connectionId);
		view.connectionSection.value = snapshot.connectionSection ?? 'overview';
		const find = (tab: OpenTab | null | undefined) => (tab ? tabs.tabs.value.find(t => t.kind === tab.kind && t.connectionId === tab.connectionId && t.id === tab.id && t.schema === tab.schema && t.table === tab.table) : undefined);
		const active = find(snapshot.active);
		const side = find(snapshot.side);
		if (side && side !== active) {
			// Activate it once so it gets mounted and connected, then put it on the right.
			tabs.activate(side);
			tabs.openToSide(side.key);
		}
		if (active) tabs.activate(active);
		view.settingsSection.value = snapshot.settingsSection ?? 'general';
		view.view.value = snapshot.view ?? 'workspace';
	}

	window.addEventListener('beforeunload', save);
	return { restore };
}
