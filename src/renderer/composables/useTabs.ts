import { computed, reactive, ref, watch } from 'vue';
import type { ObjectKind, OpenTab } from '../../shared/ipc';
import { useExplorer } from './useExplorer';
import { useQueryDocs } from './useQueryDocs';
import { useBoards } from './useBoards';
import { BOARD_TAB_SCOPE } from '../../shared/boards';
import { useQueryBook } from './useQueryBook';
import { QUERY_BOOK_TAB_SCOPE } from '../../shared/queryBook';

export type Tab = OpenTab & { key: string };

const keyOf = (tab: OpenTab): string => {
	switch (tab.kind) {
		case 'table':
			return `t:${tab.connectionId}|${tab.schema}|${tab.table}`;
		case 'diagram':
			return `d:${tab.connectionId}|${tab.schema}`;
		case 'design':
			return `s:${tab.connectionId}|${tab.schema}|${tab.table ?? `+${tab.id}`}`;
		case 'object':
			return `o:${tab.connectionId}|${tab.schema}|${tab.id}|${tab.table}`;
		case 'storagefile':
			return `f:${tab.connectionId}|${tab.table}|${tab.id}`;
		case 'compare':
			// One comparison per schema; picking another counterpart updates it in place.
			return `c:${tab.connectionId}|${tab.schema}`;
		default:
			return `${tab.kind}:${tab.id}`;
	}
};

const tabs = ref<Tab[]>([]);
/** Tabs whose page was shown this session; only those are mounted (a restored tab connects only when opened). */
const visited = reactive(new Set<string>());
let loaded = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

const explorer = useExplorer();
const docs = useQueryDocs();
const boards = useBoards();
const queryBook = useQueryBook();

/** The tab the explorer's current selection belongs to, if any. */
const current = computed<OpenTab | null>(() => {
	const table = explorer.selectedTable.value;
	if (table) return { kind: 'table', connectionId: table.connectionId, schema: table.schema, table: table.table };
	const view = explorer.selectedVirtualView.value;
	if (view) return { kind: 'virtual', connectionId: view.connectionId, id: view.id };
	const doc = explorer.selectedDocument.value;
	if (doc) return { kind: doc.kind, connectionId: doc.connectionId, id: doc.id };
	const diagram = explorer.selectedDiagram.value;
	if (diagram) return { kind: 'diagram', connectionId: diagram.connectionId, schema: diagram.schema };
	const compare = explorer.selectedCompare.value;
	if (compare) return { kind: 'compare', connectionId: compare.connectionId, schema: compare.schema, id: compare.other };
	const design = explorer.selectedDesign.value;
	if (design) return { kind: 'design', connectionId: design.connectionId, schema: design.schema, id: design.id, ...(design.table !== null ? { table: design.table } : {}) };
	const cascade = explorer.selectedCascade.value;
	if (cascade) return { kind: 'cascade', connectionId: cascade.connectionId, schema: cascade.schema, table: cascade.table, id: cascade.id };
	const storageFile = explorer.selectedStorageFile.value;
	if (storageFile) return { kind: 'storagefile', connectionId: storageFile.connectionId, table: storageFile.bucket, id: storageFile.key };
	const object = explorer.selectedObject.value;
	if (object) return { kind: 'object', connectionId: object.connectionId, schema: object.schema, table: object.name, id: `${object.kind}|${object.detail ?? ''}` };
	const board = boards.selected.value;
	if (board) return { kind: 'board', connectionId: BOARD_TAB_SCOPE, id: board.id };
	const entryId = queryBook.selectedEntryId.value;
	if (entryId && queryBook.entries.value.some(e => e.id === entryId)) return { kind: 'querybook', connectionId: QUERY_BOOK_TAB_SCOPE, id: entryId };
	return null;
});
const activeKey = computed(() => (current.value ? keyOf(current.value) : null));

// ---- split view ----
// The active tab follows the explorer's selection, as before. With the split view on, one more tab is
// shown in a pane on the right (`sideKey`); the main pane keeps showing its own tab while the right
// one is active (focused), like editor groups.
const sideKey = ref<string | null>(null);
const lastMainKey = ref<string | null>(null);
watch(
	activeKey,
	key => {
		if (key !== sideKey.value) lastMainKey.value = key;
	},
	{ immediate: true },
);
/** The tab of the main pane; null shows the connection overview there. */
const mainKey = computed(() => {
	if (activeKey.value !== sideKey.value || !sideKey.value) return activeKey.value;
	const last = lastMainKey.value;
	return last && last !== sideKey.value && tabs.value.some(t => t.key === last) ? last : null;
});
/** The right pane's tab is the one being worked in. */
const sideActive = computed(() => !!sideKey.value && activeKey.value === sideKey.value);

// Opening anything tab-like adds a tab (next to the active one) and remembers it.
watch(current, tab => {
	if (!tab) return;
	const key = keyOf(tab);
	visited.add(key);
	const open = tabs.value.find(t => t.key === key);
	if (!open) tabs.value = [...tabs.value, { ...tab, key }];
	else if (open.id !== tab.id || open.schema !== tab.schema || open.table !== tab.table) tabs.value = tabs.value.map(t => (t.key === key ? { ...tab, key } : t));
	persist();
});

/** Drops tabs whose console, file, view or connection no longer exists. */
watch(
	() => [explorer.connections.value, explorer.virtualViews.value, docs.consoles.value, docs.files.value, boards.boards.value, queryBook.entries.value],
	() => {
		if (!loaded) return;
		const connections = new Set(explorer.connections.value.map(c => c.id));
		const exists = (tab: Tab): boolean => {
			// Boards ("Views") belong to no connection; kept until their list is known.
			if (tab.kind === 'board') return !boards.loaded.value || boards.boards.value.some(b => b.id === tab.id);
			if (tab.kind === 'querybook') return !queryBook.loaded.value || queryBook.entries.value.some(e => e.id === tab.id);
			if (!connections.has(tab.connectionId)) return false;
			if (tab.kind === 'virtual') return explorer.virtualViews.value.some(v => v.id === tab.id);
			if (tab.kind === 'console') return docs.consoles.value.some(c => c.id === tab.id);
			if (tab.kind === 'file') return docs.files.value.some(f => f.id === tab.id);
			if (tab.kind === 'compare') return !tab.id || connections.has(tab.id.split('|')[0]);
			return true;
		};
		// Keys are recomputed, so tabs saved under an older key scheme (one RabbitMQ tab per connection) fit again.
		const seen = new Set<string>();
		const next = tabs.value
			.filter(exists)
			.map(tab => ({ ...tab, key: keyOf(tab) }))
			.filter(tab => !seen.has(tab.key) && !!seen.add(tab.key));
		if (next.length !== tabs.value.length || next.some((tab, i) => tab.key !== tabs.value[i].key)) {
			tabs.value = next;
			persist();
		}
	},
);

function persist(): void {
	if (!loaded) return;
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => void window.api.workspace.saveTabs(tabs.value.filter(tab => tab.kind !== 'design' && tab.kind !== 'cascade' && tab.kind !== 'storagefile').map(({ key: _key, ...tab }) => tab)), 300);
}

function activate(tab: Tab): void {
	if (tab.kind === 'table') explorer.selectTable({ connectionId: tab.connectionId, schema: tab.schema!, table: tab.table! });
	else if (tab.kind === 'diagram') explorer.selectDiagram(tab.connectionId, tab.schema!);
	else if (tab.kind === 'design') explorer.selectDesign({ connectionId: tab.connectionId, schema: tab.schema ?? '', table: tab.table ?? null, id: tab.id ?? '' });
	else if (tab.kind === 'cascade') explorer.selectCascade({ connectionId: tab.connectionId, schema: tab.schema ?? '', table: tab.table ?? '', id: tab.id ?? '' });
	else if (tab.kind === 'storagefile') explorer.selectStorageFile({ connectionId: tab.connectionId, bucket: tab.table ?? '', key: tab.id ?? '' });
	else if (tab.kind === 'object') {
		const [kind, ...detail] = (tab.id ?? '').split('|');
		explorer.selectObject({ connectionId: tab.connectionId, schema: tab.schema ?? '', kind: kind as ObjectKind, name: tab.table ?? '', detail: detail.join('|') || undefined });
	} else if (tab.kind === 'compare') explorer.selectCompare(tab.connectionId, tab.schema!, tab.id!);
	else if (tab.kind === 'board') return boards.select(tab.id!);
	else if (tab.kind === 'querybook') return queryBook.select(tab.id!);
	else if (tab.kind === 'virtual') {
		const view = explorer.virtualViews.value.find(v => v.id === tab.id);
		if (view) explorer.selectVirtualView(view);
	} else if (tab.kind === 'console' || tab.kind === 'file') explorer.selectDocument({ kind: tab.kind, id: tab.id!, connectionId: tab.connectionId });
	const status = explorer.statusOf(tab.connectionId);
	if (status === 'disconnected' || status === 'error') void explorer.connect(tab.connectionId);
}

/** The nearest tab right (else left) of `index` in `list` that is open and not in the right pane. */
function neighbour(list: Tab[], index: number, skip: Set<string>): Tab | undefined {
	const usable = (tab: Tab | undefined): tab is Tab => !!tab && !skip.has(tab.key) && tab.key !== sideKey.value;
	return list.slice(index + 1).find(usable) ?? list.slice(0, index).reverse().find(usable);
}

/**
 * Closes tabs; when the active one goes, the other pane's tab, else its right (else left) neighbour,
 * else its connection takes over.
 */
function close(keys: string[]): void {
	const closing = new Set(keys);
	const before = tabs.value;
	const index = before.findIndex(t => t.key === activeKey.value);
	const active = before[index];
	const main = before.find(t => t.key === mainKey.value);
	if (sideKey.value && closing.has(sideKey.value)) sideKey.value = null;
	tabs.value = before.filter(t => !closing.has(t.key));
	for (const key of keys) visited.delete(key);
	persist();
	if (!active || !closing.has(active.key)) return;
	const next = (main && !closing.has(main.key) ? main : undefined) ?? neighbour(before, index, closing);
	if (next) activate(next);
	else if (active.kind === 'board') explorer.selectConnection('');
	else if (active.kind === 'querybook') {
		queryBook.selectedEntryId.value = null;
		explorer.selectConnection('');
	} else explorer.selectConnection(active.connectionId);
}

/** Shows a tab in the right pane; the main pane moves on to a neighbour (or the connection overview). */
/**
 * Points a table tab at another table in place (the RabbitMQ dashboard picking another queue), so
 * clicking through a list does not open a tab per row. If that table already has a tab, it is shown
 * instead. Keeps the tab in its pane.
 */
function retarget(key: string, to: { connectionId: string; schema: string; table: string }): void {
	const next: OpenTab = { kind: 'table', connectionId: to.connectionId, schema: to.schema, table: to.table };
	const nextKey = keyOf(next);
	if (nextKey !== key && !tabs.value.some(t => t.key === nextKey) && tabs.value.some(t => t.key === key)) {
		tabs.value = tabs.value.map(t => (t.key === key ? { ...next, key: nextKey } : t));
		if (sideKey.value === key) sideKey.value = nextKey;
		if (lastMainKey.value === key) lastMainKey.value = nextKey;
		visited.add(nextKey);
		persist();
	}
	explorer.selectTable(to);
}

function openToSide(key: string): void {
	const tab = tabs.value.find(t => t.key === key);
	if (!tab) return;
	const wasMain = key === mainKey.value;
	sideKey.value = key;
	visited.add(key);
	if (!wasMain) return;
	const next = neighbour(tabs.value, tabs.value.indexOf(tab), new Set());
	if (next) activate(next);
	else {
		lastMainKey.value = null;
		explorer.selectConnection(tab.connectionId);
	}
}

/** Back to one pane; the right pane's tab stays open as a tab. */
function closeSide(): void {
	sideKey.value = null;
}

/** Puts the main pane's tab on the right and the right one in the main pane. */
function swapSides(): void {
	const side = tabs.value.find(t => t.key === sideKey.value);
	const main = tabs.value.find(t => t.key === mainKey.value);
	if (!side || !main) return;
	sideKey.value = main.key;
	activate(side);
}

/** Makes a pane's tab the active one (clicking into a pane). */
function focusPane(pane: 'main' | 'side'): void {
	const key = pane === 'side' ? sideKey.value : mainKey.value;
	if (!key || key === activeKey.value) return;
	const tab = tabs.value.find(t => t.key === key);
	if (tab) activate(tab);
}

/**
 * Adds tabs without opening them (a workspace, a connection's recent tabs); tabs open already stay where
 * they are. `replace` closes every other tab first, except those in `keep`.
 */
function addTabs(list: OpenTab[], replace: boolean = false, keep: Set<string> = new Set()): void {
	const base = replace ? tabs.value.filter(t => keep.has(t.key)) : tabs.value;
	const known = new Set(base.map(t => t.key));
	const added = list
		.map(({ kind, connectionId, id, schema, table }) => ({ kind, connectionId, ...(id !== undefined ? { id } : {}), ...(schema !== undefined ? { schema } : {}), ...(table !== undefined ? { table } : {}) }) as OpenTab)
		.map(tab => ({ ...tab, key: keyOf(tab) }))
		.filter(tab => !known.has(tab.key) && !!known.add(tab.key));
	if (replace) {
		for (const tab of tabs.value) if (!keep.has(tab.key)) visited.delete(tab.key);
		if (sideKey.value && !keep.has(sideKey.value)) sideKey.value = null;
	}
	tabs.value = [...base, ...added];
	persist();
}

async function load(): Promise<void> {
	const saved = await window.api.workspace.tabs();
	tabs.value = saved.map(tab => ({ ...tab, key: keyOf(tab) }));
	loaded = true;
}

function reset(): void {
	clearTimeout(saveTimer);
	loaded = false;
	tabs.value = [];
	visited.clear();
	sideKey.value = null;
	lastMainKey.value = null;
}

export function useTabs() {
	return { keyOf, retarget, tabs, activeKey, mainKey, sideKey, sideActive, visited, activate, close, addTabs, openToSide, closeSide, swapSides, focusPane, load, reset };
}
