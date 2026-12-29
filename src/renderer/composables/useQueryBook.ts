import { computed, reactive, ref, watch } from 'vue';
import type { PlatformId } from '../../shared/platforms';
import { freeEntryName, nameFromSql, QUERY_BOOK_SQL_MAX, type QueryBookEntry, type QueryBookInput } from '../../shared/queryBook';
import { pruneSpecs } from '../../shared/paramSpecs';
import i18n from '../i18n';
import { useExplorer } from './useExplorer';
import { useBoards } from './useBoards';
import { useQueryDocs } from './useQueryDocs';
import { showToast } from './useToast';

/**
 * The Query Book: saved queries and snippets of the account, for every connection. Listed in its own
 * explorer section and opened as tabs of kind `querybook`. Module-level state, like the boards'.
 */

const entries = ref<QueryBookEntry[]>([]);
const loaded = ref<boolean>(false);
const selectedEntryId = ref<string | null>(null);
/** The entry whose name the explorer shows as a field (rename from the context menu); cleared when done. */
const renaming = ref<string | null>(null);
/** The connection last worked in: entries open and run there unless another one is picked. */
const lastConnectionId = ref<string | null>(null);
/** Consoles made by "Run": they run once their connection is live (see QueryEditorPage). Reactive, as the console may open before it is added. */
const runRequests = reactive(new Set<string>());
/** Open console and file editors by tab key: the command palette inserts an entry into the active one. */
const editorTargets = reactive(new Map<string, (text: string) => void>());
/** Edits waiting for their (debounced) save. */
const pending = new Map<string, ReturnType<typeof setTimeout>>();
const SAVE_DELAY_MS = 600;
/**
 * Changes typed in an entry's tab, not saved yet: only "Save" (⌘S) writes them. Kept while the app
 * runs, so closing and reopening the tab brings them back; the tab and the explorer row show a dot.
 */
const drafts = reactive(new Map<string, Partial<QueryBookInput>>());
type DraftKey = keyof QueryBookInput;
const same = (a: unknown, b: unknown): boolean => {
	const norm = (v: unknown): unknown => (v === undefined || v === '' || (Array.isArray(v) && !v.length) ? null : v);
	return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
};

const t = i18n.global.t;
const errorText = (err: unknown): string => String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

async function load(): Promise<void> {
	entries.value = await window.api.queryBook.list().catch(() => []);
	loaded.value = true;
}

function reset(): void {
	for (const timer of pending.values()) clearTimeout(timer);
	pending.clear();
	drafts.clear();
	runRequests.clear();
	entries.value = [];
	loaded.value = false;
	selectedEntryId.value = null;
	renaming.value = null;
	lastConnectionId.value = null;
}

const inputOf = (entry: QueryBookEntry): QueryBookInput => {
	const input: Partial<QueryBookEntry> = JSON.parse(JSON.stringify(entry));
	delete input.createdAt;
	delete input.updatedAt;
	return input as QueryBookInput;
};

/** Takes the stored list; entries still being edited keep their local text. */
function merge(stored: QueryBookEntry[]): void {
	const local = new Map(entries.value.map(e => [e.id, e]));
	entries.value = stored.map(e => (pending.has(e.id) && local.has(e.id) ? { ...local.get(e.id)!, updatedAt: e.updatedAt } : e));
}

async function save(input: QueryBookInput): Promise<QueryBookEntry> {
	const result = await window.api.queryBook.save(JSON.parse(JSON.stringify(input)));
	merge(result.entries);
	return result.entries.find(e => e.id === result.id)!;
}

/** Changes an entry right away and saves it shortly after the last change. */
function edit(id: string, change: Partial<QueryBookInput>): void {
	const index = entries.value.findIndex(e => e.id === id);
	if (index < 0) return;
	const current = entries.value[index] as unknown as Record<string, unknown>;
	if (Object.entries(change).every(([key, value]) => JSON.stringify(value ?? null) === JSON.stringify(current[key] ?? null))) return;
	const next = { ...entries.value[index], ...change } as QueryBookEntry;
	for (const key of ['engine', 'tags', 'folder', 'description', 'prefix', 'params'] as const) if (next[key] === undefined || next[key] === '' || (Array.isArray(next[key]) && !next[key].length)) delete next[key];
	entries.value = entries.value.map(e => (e.id === id ? next : e));
	clearTimeout(pending.get(id));
	pending.set(
		id,
		setTimeout(() => void flush(id), SAVE_DELAY_MS),
	);
}

/** Saves an entry's waiting edit now. */
async function flush(id: string): Promise<void> {
	clearTimeout(pending.get(id));
	pending.delete(id);
	const latest = entries.value.find(e => e.id === id);
	if (!latest) return;
	try {
		await save(inputOf(latest));
	} catch (err) {
		showToast(t('queryBook.saveFailed', { message: errorText(err) }), 'error', 5000);
	}
}

async function remove(id: string): Promise<void> {
	clearTimeout(pending.get(id));
	pending.delete(id);
	entries.value = await window.api.queryBook.remove(id);
	if (selectedEntryId.value === id) selectedEntryId.value = null;
}

/** Shows an entry in its tab; nothing in the connection tree stays selected. */
function select(id: string): void {
	const explorer = useExplorer();
	explorer.selectConnection('');
	explorer.selectedConnectionId.value = null;
	useBoards().selectedBoardId.value = null;
	selectedEntryId.value = id;
}

const names = (): string[] => entries.value.map(e => e.name);

/** A new entry with `sql` (written for `engine`), opened in its tab. */
async function create(sql: string, engine?: PlatformId, name?: string): Promise<QueryBookEntry | undefined> {
	if (sql.length > QUERY_BOOK_SQL_MAX) {
		showToast(t('queryBook.tooLong'), 'error', 4000);
		return undefined;
	}
	try {
		const entry = await save({ name: freeEntryName(name ?? nameFromSql(sql, t('queryBook.untitled')), names()), sql, ...(engine ? { engine } : {}) });
		select(entry.id);
		return entry;
	} catch (err) {
		showToast(t('queryBook.saveFailed', { message: errorText(err) }), 'error', 5000);
		return undefined;
	}
}

async function duplicate(id: string): Promise<QueryBookEntry | undefined> {
	const entry = entries.value.find(e => e.id === id);
	if (!entry) return undefined;
	const copy = inputOf(entry);
	delete copy.id;
	copy.name = freeEntryName(t('queryBook.copyName', { name: entry.name }), names());
	try {
		const saved = await save(copy);
		select(saved.id);
		return saved;
	} catch (err) {
		showToast(t('queryBook.saveFailed', { message: errorText(err) }), 'error', 5000);
		return undefined;
	}
}

/**
 * Opens an entry in a new console of `connectionId`; `run` runs it there once the connection is live
 * (its `:name` parameters are asked for then, as for any console run).
 */
async function openInConsole(id: string, connectionId: string, run: boolean): Promise<void> {
	const entry = view(id);
	if (!entry) return;
	if (pending.has(id)) await flush(id);
	try {
		// The console gets a copy of the typed parameters: it keeps working when the snippet changes or is deleted.
		const specs = pruneSpecs(entry.params, entry.sql, useExplorer().connections.value.find(c => c.id === connectionId)?.engine ?? entry.engine ?? 'postgres');
		const created = await useQueryDocs().newConsole(connectionId, entry.name.slice(0, 90), entry.sql, undefined, specs);
		if (run) runRequests.add(created.id);
	} catch (err) {
		showToast(errorText(err), 'error', 5000);
	}
}

/** Notes a change in an entry's tab; a value back to the saved one is no change. */
function draft(id: string, change: Partial<QueryBookInput>): void {
	const entry = entries.value.find(e => e.id === id) as unknown as Record<string, unknown> | undefined;
	if (!entry) return;
	const next: Record<string, unknown> = { ...(drafts.get(id) ?? {}), ...change };
	for (const key of Object.keys(next)) if (same(next[key], entry[key])) delete next[key];
	if (Object.keys(next).length) drafts.set(id, next as Partial<QueryBookInput>);
	else drafts.delete(id);
}
const isDirty = (id: string): boolean => drafts.has(id);
/** The entry as its tab shows it: saved values with the unsaved changes on top. */
function view(id: string): QueryBookEntry | null {
	const entry = entries.value.find(e => e.id === id);
	if (!entry) return null;
	const change = drafts.get(id);
	return change ? ({ ...entry, ...change } as QueryBookEntry) : entry;
}
/** Saves the unsaved changes of an entry now. */
async function commit(id: string): Promise<void> {
	const change = drafts.get(id);
	if (!change) return;
	drafts.delete(id);
	edit(id, change);
	await flush(id);
}
const discard = (id: string): void => void drafts.delete(id);
/** The saved value of one field, for a tab that resets after "Discard". */
const savedValue = <K extends DraftKey>(id: string, key: K): QueryBookInput[K] | undefined => (entries.value.find(e => e.id === id) as QueryBookInput | undefined)?.[key];

/** Whether a console was made to run right away; asks only once. */
const takeRunRequest = (consoleId: string): boolean => runRequests.delete(consoleId);
const hasRunRequest = (consoleId: string): boolean => runRequests.has(consoleId);

// Deferred like useBoards: useSession imports a chain that leads back here.
queueMicrotask(
	() =>
		void import('./useSession').then(({ useSession }) =>
			watch(useSession().phase, next => {
				if (next !== 'unlocked') reset();
			}),
		),
);
// Picking anything in the connection tree, or a View, leaves the entry; the connection is remembered.
queueMicrotask(() => {
	const explorer = useExplorer();
	watch([explorer.selectedConnectionId, explorer.selectedTable, explorer.selectedVirtualView, explorer.selectedDocument, explorer.selectedDiagram, explorer.selectedCompare, useBoards().selectedBoardId], picked => {
		if (picked.some(x => x !== null && x !== '')) selectedEntryId.value = null;
	});
	watch(
		() => explorer.selectedConnectionId.value || explorer.selectedDocument.value?.connectionId || explorer.selectedTable.value?.connectionId || null,
		id => {
			if (id) lastConnectionId.value = id;
		},
	);
});

const selected = computed(() => entries.value.find(e => e.id === selectedEntryId.value) ?? null);

export function useQueryBook() {
	return {
		entries,
		loaded,
		selectedEntryId,
		selected,
		renaming,
		lastConnectionId,
		editorTargets,
		load,
		reset,
		edit,
		flush,
		draft,
		isDirty,
		view,
		commit,
		discard,
		savedValue,
		remove,
		select,
		create,
		duplicate,
		openInConsole,
		takeRunRequest,
		hasRunRequest,
	};
}
