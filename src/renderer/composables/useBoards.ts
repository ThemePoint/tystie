import { computed, ref, watch } from 'vue';
import { BOARD_COLUMNS, plainCopy, type Board, type BoardInput, type BoardWidget } from '../../shared/boards';
import { useExplorer } from './useExplorer';

/**
 * Boards — "Views" in the UI: pages of charts and numbers, listed in their own explorer section and
 * opened as tabs of kind `board`. Module-level state, like the explorer's.
 */

const boards = ref<Board[]>([]);
const loaded = ref<boolean>(false);
const selectedBoardId = ref<string | null>(null);
/** The open name dialog: a new View (optionally starting with a widget of `connectionId`), a rename or a copy. */
const nameDialog = ref<{ mode: 'new' | 'rename' | 'duplicate'; boardId?: string; connectionId?: string } | null>(null);
/** Asks a board page to open its widget editor right away (a View made from a connection's menu). */
const editorRequest = ref<{ boardId: string; connectionId?: string } | null>(null);

const errorText = (err: unknown): string => String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

async function load(): Promise<void> {
	boards.value = await window.api.boards.list();
	loaded.value = true;
}

function reset(): void {
	boards.value = [];
	loaded.value = false;
	selectedBoardId.value = null;
	nameDialog.value = null;
	editorRequest.value = null;
}

// Deferred: useSession's module imports a chain that leads back here (useSession → useTabs → useBoards), so
// it is loaded only once this module is done. A static import would make the order of first imports decide.
queueMicrotask(
	() =>
		void import('./useSession').then(({ useSession }) =>
			watch(useSession().phase, next => {
				if (next !== 'unlocked') reset();
			}),
		),
);

const inputOf = (board: Board): BoardInput => ({
	id: board.id,
	name: board.name,
	widgets: board.widgets,
	variables: board.variables,
	selection: board.selection,
	values: board.values ?? {},
	refreshSeconds: board.refreshSeconds,
	...(board.categoryId ? { categoryId: board.categoryId } : {}),
});

/** Saves a new or changed board and returns it as stored. */
async function save(input: BoardInput): Promise<Board> {
	const result = await window.api.boards.save(plainCopy(input));
	boards.value = result.boards;
	return result.boards.find(b => b.id === result.id)!;
}

/** Applies a change to a stored board (the page's edits go through here). */
async function update(boardId: string, change: (draft: BoardInput) => void): Promise<Board | undefined> {
	const board = boards.value.find(b => b.id === boardId);
	if (!board) return undefined;
	const draft = plainCopy(inputOf(board));
	change(draft);
	return save(draft);
}

async function remove(boardId: string): Promise<void> {
	boards.value = await window.api.boards.remove(boardId);
	if (selectedBoardId.value === boardId) selectedBoardId.value = null;
}

async function duplicate(boardId: string, name: string): Promise<Board | undefined> {
	const board = boards.value.find(b => b.id === boardId);
	if (!board) return undefined;
	const copy = plainCopy(inputOf(board));
	delete copy.id;
	copy.name = name;
	copy.widgets = copy.widgets.map(w => ({ ...w, id: crypto.randomUUID() }));
	return save(copy);
}

/** Shows a board in the workspace (as a tab); nothing in the connection tree stays selected. */
function select(boardId: string): void {
	// selectConnection clears every other selection (and closes the settings); then no connection is picked.
	const explorer = useExplorer();
	explorer.selectConnection('');
	explorer.selectedConnectionId.value = null;
	selectedBoardId.value = boardId;
}

// Picking anything in the connection tree leaves the board. Deferred like the phase watch above (same import cycle).
queueMicrotask(() => {
	const explorer = useExplorer();
	watch([explorer.selectedConnectionId, explorer.selectedTable, explorer.selectedVirtualView, explorer.selectedDocument, explorer.selectedDiagram, explorer.selectedCompare], picked => {
		if (picked.some(x => x !== null && x !== '')) selectedBoardId.value = null;
	});
});

const selected = computed(() => boards.value.find(b => b.id === selectedBoardId.value) ?? null);

/** "View", then "View 2", … — whichever is still free. */
function freeName(base: string): string {
	const taken = new Set(boards.value.map(b => b.name));
	if (!taken.has(base)) return base;
	for (let n = 2; ; n++) if (!taken.has(`${base} ${n}`)) return `${base} ${n}`;
}

/** A widget with sensible defaults, for the editor's "add". */
export function newWidget(chart: BoardWidget['chart'], connectionId?: string): BoardWidget {
	return {
		id: crypto.randomUUID(),
		title: '',
		source: { kind: 'sql', sql: '', ...(connectionId ? { connectionId } : {}) },
		chart,
		mapping: {},
		width: chart === 'kpi' ? 1 : chart === 'table' ? BOARD_COLUMNS : 2,
		height: chart === 'kpi' ? 'sm' : 'md',
	};
}

export function useBoards() {
	return { boards, loaded, selectedBoardId, selected, nameDialog, editorRequest, load, reset, save, update, remove, duplicate, select, freeName, errorText };
}
