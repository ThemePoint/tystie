import { computed, ref, watch } from 'vue';
import type { OpenTab } from '../../shared/ipc';
import { BOARD_TAB_SCOPE } from '../../shared/boards';
import { dialectOf, isSqlPlatform } from '../../shared/platforms';
import { sortOutTabs, type SkippedTab, type Workspace, type WorkspaceTab } from '../../shared/workspaces';
import i18n from '../i18n';
import { useBoards } from './useBoards';
import { useExplorer } from './useExplorer';
import { useHeldTransactions } from './useHeldTransactions';
import { useQueryDocs } from './useQueryDocs';
import { useTabs, type Tab } from './useTabs';
import { showToast } from './useToast';

/**
 * Recent tabs per connection (brought back when a connection without open tabs connects again) and
 * named workspaces (a saved set of tabs with the split view). Both are kept in the vault; tabs whose
 * console, file, view or table is gone by then are skipped with a short note.
 */
const tabsState = useTabs();
const explorer = useExplorer();
const docs = useQueryDocs();
const boards = useBoards();
const { held } = useHeldTransactions();
const t = i18n.global.t;

const workspaces = ref<Workspace[]>([]);
/**
 * The workspace last opened or saved, shown in the tab bar so it is clear where one is. Not a mode: tabs
 * stay free to change, the bar only says the set differs from the saved one and offers to store it.
 */
const currentId = ref<string | null>(null);
const current = computed(() => workspaces.value.find(w => w.id === currentId.value) ?? null);
// Another account has other workspaces.
window.addEventListener('tystie:locked', () => {
	currentId.value = null;
	workspaces.value = [];
});

/** The name the tab bar shows, saved with the tab so a skipped one can be named later. */
function labelOf(tab: OpenTab): string {
	switch (tab.kind) {
		case 'console':
			return docs.consoles.value.find(c => c.id === tab.id)?.name ?? '';
		case 'file':
			return docs.files.value.find(f => f.id === tab.id)?.name ?? '';
		case 'virtual':
			return explorer.virtualViews.value.find(v => v.id === tab.id)?.name ?? '';
		case 'board':
			return boards.boards.value.find(b => b.id === tab.id)?.name ?? '';
		default:
			return [tab.schema, tab.table].filter(Boolean).join('.');
	}
}

const toSaved = ({ key: _key, ...tab }: Tab): WorkspaceTab => {
	const label = labelOf(tab);
	return { ...tab, ...(label ? { label } : {}) };
};

/** Tables are checked against the live schema list only: an older list could miss a table made since. */
function sortOut<T extends WorkspaceTab>(tabs: T[]): { ok: T[]; skipped: SkippedTab[] } {
	return sortOutTabs(
		tabs,
		{
			connections: explorer.connections.value.map(c => ({ id: c.id, sqlTables: isSqlPlatform(c.engine) && dialectOf(c.engine) !== 'opensearch' && dialectOf(c.engine) !== 'rest' })),
			consoles: docs.consoles.value.map(c => c.id),
			files: docs.files.value.map(f => f.id),
			virtualViews: explorer.virtualViews.value.map(v => v.id),
			...(boards.loaded.value ? { boards: boards.boards.value.map(b => b.id) } : {}),
			schemasOf: id => (explorer.statusOf(id) === 'connected' ? explorer.schemas.get(id) : undefined),
		},
		BOARD_TAB_SCOPE,
	);
}

/** Short enough for a toast: the first two names, then how many more. */
function skippedNote(skipped: SkippedTab[]): string {
	if (!skipped.length) return '';
	const names = skipped.map(s => s.name || t(`workspaces.missing.${s.reason}`));
	const list = names.slice(0, 2).join(', ') + (names.length > 2 ? ` ${t('workspaces.more', { n: names.length - 2 })}` : '');
	return t('workspaces.skipped', { list });
}

// ---- recent tabs per connection ----
let recent: Record<string, WorkspaceTab[]> | null = null;
const loadRecent = async (): Promise<Record<string, WorkspaceTab[]>> => (recent ??= await window.api.workspace.recent().catch(() => ({})));
let recentTimer: ReturnType<typeof setTimeout> | undefined;
/** A connection's tabs, as last written, so an unchanged list is not written again. */
const written = new Map<string, string>();

// Every connection that has tabs open remembers them; closing its last tab keeps the list it had.
watch(tabsState.tabs, list => {
	clearTimeout(recentTimer);
	// No tabs: all closed, or the vault was locked. The vault keeps the lists, they are read again next time.
	if (!list.length) {
		recent = null;
		written.clear();
		return;
	}
	recentTimer = setTimeout(async () => {
		const known = await loadRecent();
		const byConnection = new Map<string, WorkspaceTab[]>();
		for (const tab of tabsState.tabs.value) {
			if (tab.kind === 'board' || tab.kind === 'querybook' || tab.kind === 'cascade' || tab.kind === 'storagefile') continue;
			byConnection.set(tab.connectionId, [...(byConnection.get(tab.connectionId) ?? []), toSaved(tab)]);
		}
		for (const [connectionId, tabs] of byConnection) {
			const json = JSON.stringify(tabs);
			if ((written.get(connectionId) ?? JSON.stringify(known[connectionId] ?? [])) === json) continue;
			written.set(connectionId, json);
			known[connectionId] = tabs;
			void window.api.workspace.saveRecent(connectionId, JSON.parse(json)).catch(() => undefined);
		}
	}, 1000);
});

// A connection that connects (not one a reloaded window finds connected) and has no tab open gets its last ones back.
const connecting = new Set<string>();
watch(
	() => explorer.connections.value.map(c => [c.id, explorer.statusOf(c.id), explorer.schemas.has(c.id)] as const),
	async states => {
		for (const [id, status, listed] of states) {
			if (status === 'connecting') connecting.add(id);
			else if (status !== 'connected') connecting.delete(id);
			// Once the schemas are there, so tables can be checked.
			else if (listed && connecting.delete(id)) await bringBack(id);
		}
	},
);

async function bringBack(connectionId: string): Promise<void> {
	if (tabsState.tabs.value.some(tab => tab.connectionId === connectionId)) return;
	const saved = (await loadRecent())[connectionId] ?? [];
	if (!saved.length || tabsState.tabs.value.some(tab => tab.connectionId === connectionId)) return;
	const { ok, skipped } = sortOut(saved);
	if (!ok.length) return;
	tabsState.addTabs(ok);
	const name = explorer.connections.value.find(c => c.id === connectionId)?.name ?? '';
	// Skipped tabs are what needs saying; else which tabs came back.
	if (skipped.length) showToast(skippedNote(skipped), 'error', 6000);
	else showToast(t('workspaces.recentRestored', { n: ok.length, name }, ok.length), 'success', 2500);
}

// ---- named workspaces ----
/** The open tabs as a workspace would store them (Query Book tabs and one-off previews are left out). */
function snapshot(): Pick<Workspace, 'tabs' | 'active' | 'side'> {
	const list = tabsState.tabs.value.filter(tab => tab.kind !== 'querybook' && tab.kind !== 'cascade' && tab.kind !== 'storagefile');
	const index = (key: string | null): number | undefined => {
		const i = list.findIndex(tab => tab.key === key);
		return i < 0 ? undefined : i;
	};
	const active = index(tabsState.mainKey.value);
	const side = index(tabsState.sideKey.value);
	return { tabs: list.map(toSaved), ...(active !== undefined ? { active } : {}), ...(side !== undefined ? { side } : {}) };
}
/** Which tabs are open (and in which pane) differs from the saved workspace. Order of tabs counts too. */
const dirty = computed((): boolean => {
	const saved = current.value;
	if (!saved) return false;
	const now = snapshot();
	const keys = (tabs: WorkspaceTab[]): string[] => tabs.map(tab => tabsState.keyOf(tab));
	const at = (tabs: WorkspaceTab[], i: number | undefined): string => (i === undefined || !tabs[i] ? '' : tabsState.keyOf(tabs[i]));
	return JSON.stringify(keys(now.tabs)) !== JSON.stringify(keys(saved.tabs)) || at(now.tabs, now.active) !== at(saved.tabs, saved.active) || at(now.tabs, now.side) !== at(saved.tabs, saved.side);
});

async function loadWorkspaces(): Promise<void> {
	workspaces.value = await window.api.workspace.list().catch(() => workspaces.value);
}

/** Saves the open tabs and the split view under `name` (an existing one of that name is replaced). */
async function saveWorkspace(name: string): Promise<void> {
	const input = { name, ...snapshot() };
	workspaces.value = await window.api.workspace.save(JSON.parse(JSON.stringify(input)));
	currentId.value = workspaces.value.find(w => w.name.toLowerCase() === name.trim().toLowerCase())?.id ?? null;
	showToast(t('workspaces.saved', { name: name.trim() }), 'success', 2000);
}

/**
 * Opens a workspace in place of the open tabs. Tabs holding an open transaction stay (closing would roll
 * it back). Missing consoles, files, views and tables are skipped and named.
 */
function openWorkspace(workspace: Workspace): void {
	currentId.value = workspace.id;
	const { ok, skipped } = sortOut(workspace.tabs);
	const keep = new Set(tabsState.tabs.value.filter(tab => held.has(tab.key)).map(tab => tab.key));
	tabsState.addTabs(ok, true, keep);
	const find = (i: number | undefined): Tab | undefined => {
		const saved = i === undefined ? undefined : workspace.tabs[i];
		return saved && ok.includes(saved) ? tabsState.tabs.value.find(tab => tab.key === tabsState.keyOf(saved)) : undefined;
	};
	const active = find(workspace.active) ?? tabsState.tabs.value[0];
	const side = find(workspace.side);
	if (side && side !== active) {
		// Activated once so it is mounted, then put on the right (as after a window reload).
		tabsState.activate(side);
		tabsState.openToSide(side.key);
	}
	if (active) tabsState.activate(active);
	else explorer.selectConnection('');
	if (skipped.length) showToast(skippedNote(skipped), 'error', 6000);
	else showToast(keep.size ? t('workspaces.keptHeld') : t('workspaces.restored', { name: workspace.name }), 'success', 2500);
}

async function renameWorkspace(id: string, name: string): Promise<void> {
	workspaces.value = await window.api.workspace.rename(id, name);
}

async function deleteWorkspace(id: string): Promise<void> {
	workspaces.value = await window.api.workspace.remove(id);
	if (currentId.value === id) currentId.value = null;
}

async function reorderWorkspaces(ids: string[]): Promise<void> {
	// Shown at once, then confirmed by what the vault stored.
	const byId = new Map(workspaces.value.map(w => [w.id, w]));
	workspaces.value = ids.map(id => byId.get(id)).filter((w): w is Workspace => !!w);
	workspaces.value = await window.api.workspace.reorder(ids);
}

/** Stores the open tabs into the current workspace. */
async function updateCurrent(): Promise<void> {
	if (current.value) await saveWorkspace(current.value.name);
}

/** Leaves the workspace: the tabs stay open, the tab bar no longer names it. */
function leaveWorkspace(): void {
	currentId.value = null;
}

export function useWorkspaces() {
	return { workspaces, current, dirty, loadWorkspaces, saveWorkspace, openWorkspace, renameWorkspace, deleteWorkspace, reorderWorkspaces, updateCurrent, leaveWorkspace };
}
