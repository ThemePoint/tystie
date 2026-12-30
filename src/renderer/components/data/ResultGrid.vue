<script setup lang="ts">
	import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowDown, ArrowUp, ArrowUpRight, ChevronDown, KeyRound, Link2 } from 'lucide-vue-next';
	import type { CellValue, QueryResult } from '../../../shared/ipc';
	import type { PlatformId } from '../../../shared/platforms';
	import { copyFormat, copyFormatLabel, copyText } from './copyFormat';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { formatCount } from '../../format';
	import type { CellEdit, GridRow } from './useTableEdits';
	import { showToast } from '../../composables/useToast';
	import { compact, isTrue, kindOf, splitTime, type CellKind, type ColumnMeta } from './cellKinds';
	import { editorFor, toggled, type Editor } from './cellEditors';
	import { parseVector, vectorDims, vectorHead } from '../../../shared/vectors';
	import UiSelect from '../ui/UiSelect.vue';
	import UiDateTimeInput from '../ui/UiDateTimeInput.vue';
	import UiNumberInput from '../ui/UiNumberInput.vue';
	import UiJsonEditor from '../ui/UiJsonEditor.vue';
	import UiArrayEditor from '../ui/UiArrayEditor.vue';

	export type SortDirection = 'asc' | 'desc';
	export interface GridSort {
		col: number;
		dir: SortDirection;
	}

	const props = defineProps<{
		result: QueryResult;
		/** Rows with unsaved edits (data editor); defaults to the result's rows. */
		rows?: GridRow[];
		editable?: boolean;
		readOnlyColumns?: Set<number>;
		/** Types and keys per column (tables only). */
		columns?: (ColumnMeta | undefined)[];
		/** Number of the first row minus one (a table page further down). */
		rowOffset?: number;
		/** Set: the parent sorts (in SQL) and this is its order; unset: the grid sorts the rows it has. */
		sort?: GridSort | null;
		/** For copying as SQL INSERT: the dialect and the table to insert into. */
		engine?: PlatformId;
		table?: { schema: string; name: string };
	}>();
	const emit = defineEmits<{
		edit: [row: number, col: number, value: CellValue];
		/** Several cells at once (filling the selection, pasting a block): one undo step. */
		editCells: [cells: CellEdit[]];
		/** ⌘Z / ⇧⌘Z while the grid has focus and no cell editor is open. */
		undo: [];
		redo: [];
		cellMenu: [event: MouseEvent, row: number, col: number];
		headerMenu: [event: MouseEvent, col: number];
		/** ⌘⌫ on a selection of rows: one undo step. */
		deleteRows: [rows: number[]];
		submit: [];
		selectRow: [row: number | null];
		/** Size of the selected range (shown in the footer). */
		selectionSize: [size: { rows: number; cols: number } | null];
		sort: [sort: GridSort | null];
		/** A foreign key value's link: `newTab` with ⌘ / Ctrl (else a quick look at the row). */
		follow: [row: number, col: number, newTab: boolean];
		openRecord: [row: number];
	}>();
	const { t } = useI18n();

	const data = computed<GridRow[]>(() => props.rows ?? props.result.rows.map((cells, i) => ({ cells, key: String(i) })));
	const kinds = computed<CellKind[]>(() =>
		props.result.columns.map((_c, i) =>
			kindOf(
				props.result.rows.map(r => r[i] ?? null),
				props.columns?.[i],
			),
		),
	);
	const rightAligned = (c: number): boolean => kinds.value[c] === 'number';
	const monospaced = (c: number): boolean => ['number', 'id', 'time', 'vector'].includes(kinds.value[c]);
	/** A vector cell in short: its dimensions and first values (the record panel shows all of them). */
	function vectorCell(cell: string): { dims: number; head: string } | null {
		const v = parseVector(cell);
		return v ? { dims: vectorDims(v), head: vectorHead(v) } : null;
	}

	// ---- sorting: by the parent (SQL) or here (rows already loaded) ----
	const localSort = ref<GridSort | null>(null);
	const activeSort = computed(() => (props.sort !== undefined ? props.sort : localSort.value));
	function compare(a: CellValue | undefined, b: CellValue | undefined, kind: CellKind): number {
		if (a === b) return 0;
		if (a === null || a === undefined) return 1;
		if (b === null || b === undefined) return -1;
		return kind === 'number' ? Number(a) - Number(b) : a.localeCompare(b, undefined, { numeric: true });
	}
	/** Positions in `data`, in display order. */
	const order = computed<number[]>(() => {
		const indexes = data.value.map((_r, i) => i);
		const s = localSort.value;
		if (props.sort !== undefined || !s) return indexes;
		const sign = s.dir === 'asc' ? 1 : -1;
		return indexes.sort((a, b) => sign * compare(data.value[a].cells[s.col], data.value[b].cells[s.col], kinds.value[s.col]));
	});
	const shown = computed(() => order.value.map(i => data.value[i]));
	/** Cycles ascending → descending → unsorted. */
	function toggleSort(col: number): void {
		const current = activeSort.value;
		const next: GridSort | null = current?.col !== col ? { col, dir: 'asc' } : current.dir === 'asc' ? { col, dir: 'desc' } : null;
		if (props.sort !== undefined) emit('sort', next);
		else localSort.value = next;
	}

	// ---- column widths: drag the edge of a header ----
	const widths = ref<Record<number, number>>({});
	watch(
		() => props.result.columns.join('\u001f'),
		() => (widths.value = {}),
	);
	function startResize(event: PointerEvent, col: number): void {
		const th = (event.target as HTMLElement).closest('th');
		if (!th) return;
		const startX = event.clientX;
		const startWidth = th.getBoundingClientRect().width;
		const move = (e: PointerEvent): void => void (widths.value = { ...widths.value, [col]: Math.max(56, Math.round(startWidth + e.clientX - startX)) });
		const up = (): void => {
			window.removeEventListener('pointermove', move);
			window.removeEventListener('pointerup', up);
		};
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', up);
	}
	const widthStyle = (col: number): Record<string, string> | undefined => {
		const w = widths.value[col];
		return w ? { width: `${w}px`, minWidth: `${w}px`, maxWidth: `${w}px` } : undefined;
	};

	// ---- selection: a focused cell and a range (shift extends, ⌘A selects all); positions are display rows ----
	const focus = ref<{ row: number; col: number } | null>(null);
	const anchor = ref<{ row: number; col: number } | null>(null);
	watch(
		() => props.result,
		() => {
			focus.value = null;
			anchor.value = null;
			editing.value = null;
			emit('selectRow', null);
		},
	);
	const range = computed(() => {
		const f = focus.value;
		const a = anchor.value ?? f;
		if (!f || !a) return null;
		return { top: Math.min(a.row, f.row), bottom: Math.max(a.row, f.row), left: Math.min(a.col, f.col), right: Math.max(a.col, f.col) };
	});
	watch(range, g => emit('selectionSize', g ? { rows: g.bottom - g.top + 1, cols: g.right - g.left + 1 } : null));
	const inRange = (r: number, c: number): boolean => {
		const g = range.value;
		return !!g && (g.top !== g.bottom || g.left !== g.right) && r >= g.top && r <= g.bottom && c >= g.left && c <= g.right;
	};
	/** Rounds the outer corners of a selected range, so it reads as one rounded area. */
	function rangeCorners(r: number, c: number): string {
		const g = range.value;
		if (!g || !inRange(r, c)) return '';
		const corners = [];
		if (r === g.top && c === g.left) corners.push('rounded-tl-md');
		if (r === g.top && c === g.right) corners.push('rounded-tr-md');
		if (r === g.bottom && c === g.left) corners.push('rounded-bl-md');
		if (r === g.bottom && c === g.right) corners.push('rounded-br-md');
		return corners.join(' ');
	}
	const grid = ref<HTMLElement | null>(null);
	function selectAt(position: number, col: number, extend: boolean = false): void {
		if (!extend || !anchor.value) anchor.value = { row: position, col };
		focus.value = { row: position, col };
		emit('selectRow', order.value[position] ?? null);
		grid.value?.focus({ preventScroll: true });
		void nextTick(() => grid.value?.querySelector('[data-focus]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
	}
	/** Selects a cell by its index in `rows` (what the parent knows). */
	const select = (row: number, col: number): void => selectAt(Math.max(0, order.value.indexOf(row)), col);
	/** Rows (indexes in `rows`) and columns of the selection, for copying and exporting. */
	function selection(): { rows: number[]; cols: number[] } | null {
		const g = range.value;
		if (!g) return null;
		const rows = [];
		for (let r = g.top; r <= g.bottom; r++) rows.push(order.value[r]);
		const cols = [];
		for (let c = g.left; c <= g.right; c++) cols.push(c);
		return { rows, cols };
	}

	// ---- editing: Enter, F2, double-click or just typing; Enter/Tab commit, Escape cancels ----
	const editing = ref<{ row: number; col: number } | null>(null);
	const draft = ref<string>('');
	const input = ref<(HTMLInputElement | HTMLSelectElement)[] | HTMLInputElement | HTMLSelectElement | null>(null);
	const canEdit = (position: number, col: number): boolean => !!props.editable && !props.readOnlyColumns?.has(col) && shown.value[position]?.state !== 'deleted';

	const editor = ref<Editor>({ kind: 'text' });
	/** The edit was opened from the cell's chevron: show the list / calendar right away. */
	const pickerOpen = ref<boolean>(false);
	/** Typed into a number cell: keep the typed digit instead of selecting it. */
	const typedStart = ref<boolean>(false);
	const selectEditor = ref<{ show(): Promise<void> }[] | { show(): Promise<void> } | null>(null);
	/** Columns with a value list or picker show an opener on hover (editable cells only). */
	const pickable = (c: number): boolean => !!props.editable && !props.readOnlyColumns?.has(c) && (kinds.value[c] === 'bool' || !!props.columns?.[c]?.options?.length || editorFor(props.columns?.[c], kinds.value[c], '').kind !== 'text');

	function startEditAt(position: number, col: number, initial?: string, openPicker: boolean = false): void {
		if (!canEdit(position, col)) return;
		// Editing the focused cell keeps a larger selection, so ⌘↩ can write the value into all of it.
		if (focus.value?.row !== position || focus.value?.col !== col) anchor.value = focus.value = { row: position, col };
		editing.value = { row: position, col };
		const value = shown.value[position]?.cells[col] ?? '';
		editor.value = editorFor(props.columns?.[col], kinds.value[col], value);
		// JSON and arrays open their editor on the current value; a typed key does not replace it.
		if ((editor.value.kind === 'json' || editor.value.kind === 'array') && initial !== undefined) initial = undefined;
		const options = editor.value.kind === 'select' ? editor.value.options : undefined;
		// Double-click, Enter or the chevron open the calendar right away; typing goes straight into the text.
		pickerOpen.value = openPicker || initial === undefined;
		typedStart.value = initial !== undefined;
		// An enum takes one of its values: typing picks the first that starts with the key.
		draft.value = options ? (initial !== undefined ? (options.find(o => o.toLowerCase().startsWith(initial.toLowerCase())) ?? value) : value) : (initial ?? value);
		void nextTick(() => {
			if (editor.value.kind === 'select') {
				const list = Array.isArray(selectEditor.value) ? selectEditor.value[0] : selectEditor.value;
				void list?.show();
				return;
			}
			if (editor.value.kind !== 'text') return;
			const el = Array.isArray(input.value) ? input.value[0] : input.value;
			el?.focus();
			if (initial === undefined && el instanceof HTMLInputElement) el.select();
		});
	}
	const startEdit = (row: number, col: number, openPicker: boolean = false): void => startEditAt(Math.max(0, order.value.indexOf(row)), col, undefined, openPicker);
	/** Opens the editor on the focused cell; its value goes into every selected cell. */
	function editSelection(): void {
		const f = focus.value;
		if (!f) return;
		startEditAt(f.row, f.col);
		fillOnCommit.value = true;
	}
	defineExpose({ select, startEdit, selection, fillSelection, editSelection, copySelection });

	/** Cells a change of several cells writes to: key columns (a row's identity) and read-only cells are left out. */
	const fillable = (position: number, col: number): boolean => canEdit(position, col) && !props.columns?.[col]?.pk;
	/** A selected cell that takes the value being typed: shows it live. */
	const previewing = (position: number, col: number): boolean => fillCount.value > 1 && inRange(position, col) && fillable(position, col) && !(editing.value?.row === position && editing.value?.col === col);
	/** Emits the cells as one change and says how many were left out. */
	function emitCells(cells: CellEdit[], skipped: number): void {
		if (cells.length) emit('editCells', cells);
		if (skipped && props.editable) showToast(t('editing.skipped', { n: skipped }, skipped), 'success', 2600);
	}
	/** Writes one value into every editable cell of the selection. */
	function fillSelection(value: CellValue): number {
		const g = range.value;
		if (!g) return 0;
		const cells: CellEdit[] = [];
		let skipped = 0;
		for (let r = g.top; r <= g.bottom; r++)
			for (let c = g.left; c <= g.right; c++)
				if (fillable(r, c)) cells.push({ row: order.value[r], col: c, value });
				else skipped++;
		emitCells(cells, skipped);
		return cells.length;
	}
	/** The selection spans more than one cell. */
	const multi = (): boolean => !!range.value && (range.value.top !== range.value.bottom || range.value.left !== range.value.right);
	/** Cells the open editor's value goes into, 0: only its own. They show the typed value while it is typed. */
	const fillCount = computed(() => (editing.value && fillOnCommit.value && range.value ? (range.value.bottom - range.value.top + 1) * (range.value.right - range.value.left + 1) : 0));
	/** The open edit writes into the whole selection when committed (⌘↩, or opened via „set for selection“). */
	const fillOnCommit = ref<boolean>(false);

	function commit(move?: [number, number], fill: boolean = false): void {
		const e = editing.value;
		if (!e) return;
		editing.value = null;
		if ((fill || fillOnCommit.value) && multi()) {
			fillOnCommit.value = false;
			fillSelection(draft.value);
			grid.value?.focus({ preventScroll: true });
			return;
		}
		fillOnCommit.value = false;
		const current = shown.value[e.row]?.cells[e.col];
		// An untouched NULL or default stays as it is.
		const untouched = current === null || current === undefined ? draft.value === '' : draft.value === current;
		if (!untouched) emit('edit', order.value[e.row], e.col, draft.value);
		if (move) selectAt(clampRow(e.row + move[0]), clampCol(e.col + move[1]));
		else grid.value?.focus({ preventScroll: true });
	}
	function cancel(): void {
		editing.value = null;
		fillOnCommit.value = false;
		grid.value?.focus({ preventScroll: true });
	}
	const clampRow = (row: number): number => Math.min(shown.value.length - 1, Math.max(0, row));
	const clampCol = (col: number): number => Math.min(props.result.columns.length - 1, Math.max(0, col));

	/** Copies the selection in the chosen copy format (TSV without header unless changed, the way spreadsheets paste it). */
	function copySelection(): void {
		const g = range.value;
		if (!g) return;
		const columns = [];
		for (let c = g.left; c <= g.right; c++) columns.push(props.result.columns[c]);
		const rows: CellValue[][] = [];
		for (let r = g.top; r <= g.bottom; r++) {
			const cells: CellValue[] = [];
			for (let c = g.left; c <= g.right; c++) cells.push(shown.value[r]?.cells[c] ?? null);
			rows.push(cells);
		}
		const single = rows.length === 1 && columns.length === 1;
		const message = single ? t('clipboard.copiedValue') : t('clipboard.copiedRows', { n: formatCount(rows.length), format: copyFormatLabel(copyFormat.value) }, rows.length);
		void copyToClipboard(copyText({ columns, rows }, { engine: props.engine ?? 'postgres', table: props.table }), message).then(ok => ok && flash({ ...g }));
	}

	// The copied cells light up once, so it is clear what went to the clipboard.
	const flashed = ref<{ top: number; bottom: number; left: number; right: number; id: number } | null>(null);
	let flashTimer: ReturnType<typeof setTimeout> | undefined;
	function flash(area: { top: number; bottom: number; left: number; right: number }): void {
		clearTimeout(flashTimer);
		flashed.value = { ...area, id: (flashed.value?.id ?? 0) + 1 };
		flashTimer = setTimeout(() => (flashed.value = null), 600);
	}
	const isFlashed = (r: number, c: number): boolean => {
		const f = flashed.value;
		return !!f && r >= f.top && r <= f.bottom && c >= f.left && c <= f.right;
	};

	function onKeydown(event: KeyboardEvent): void {
		if (editing.value) return;
		const mod = event.metaKey || event.ctrlKey;
		// Undo / redo of unsaved edits; an open cell editor keeps its own (it returned above).
		if (mod && !event.altKey && event.key.toLowerCase() === 'z' && props.editable) {
			event.preventDefault();
			if (event.shiftKey) emit('redo');
			else emit('undo');
			return;
		}
		// ⌥↩ opens the editor on the focused cell; its value then goes into the whole selection.
		if (event.altKey && !mod && event.key === 'Enter' && focus.value && props.editable) {
			event.preventDefault();
			editSelection();
			return;
		}
		if (mod && event.key === 'Enter') {
			event.preventDefault();
			emit('submit');
			return;
		}
		if (mod && event.key === 'a' && shown.value.length) {
			event.preventDefault();
			anchor.value = { row: 0, col: 0 };
			focus.value = { row: shown.value.length - 1, col: props.result.columns.length - 1 };
			return;
		}
		const s = focus.value;
		if (!s) return;
		if (mod && event.key === 'c') {
			event.preventDefault();
			copySelection();
			return;
		}
		if (mod && event.key === 'Backspace') {
			event.preventDefault();
			const g = range.value;
			const rows: number[] = [];
			for (let r = g?.top ?? s.row; r <= (g?.bottom ?? s.row); r++) rows.push(order.value[r]);
			emit('deleteRows', rows);
			return;
		}
		if (mod && event.key === 'v' && props.editable) {
			event.preventDefault();
			void paste();
			return;
		}
		if (event.key === 'Enter' || event.key === 'F2') {
			event.preventDefault();
			startEditAt(s.row, s.col);
			if (multi()) fillOnCommit.value = true;
			return;
		}
		// Space flips a boolean in place.
		if (event.key === ' ' && !mod && kinds.value[s.col] === 'bool' && canEdit(s.row, s.col) && !props.columns?.[s.col]?.options) {
			event.preventDefault();
			const cell = shown.value[s.row]?.cells[s.col];
			emit('edit', order.value[s.row], s.col, toggled(props.columns?.[s.col], cell));
			return;
		}
		// Typing starts editing the focused cell; with several cells selected, Enter writes the value into all of them.
		if (event.key.length === 1 && !mod && !event.altKey && canEdit(s.row, s.col)) {
			event.preventDefault();
			startEditAt(s.row, s.col, event.key);
			if (multi()) fillOnCommit.value = true;
			return;
		}
		const moves: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1], Tab: [0, event.shiftKey ? -1 : 1] };
		const move = moves[event.key];
		if (!move) return;
		event.preventDefault();
		selectAt(clampRow(s.row + move[0]), clampCol(s.col + move[1]), event.shiftKey && event.key !== 'Tab');
	}
	function onInputKeydown(event: KeyboardEvent): void {
		// ⌘↩ or ⌥↩: the typed value goes into every selected cell.
		if (event.key === 'Enter' && (event.metaKey || event.ctrlKey || event.altKey)) {
			event.preventDefault();
			commit(undefined, true);
		} else if (event.key === 'Enter') {
			event.preventDefault();
			commit(fillOnCommit.value ? undefined : [1, 0]);
		} else if (event.key === 'Tab') {
			event.preventDefault();
			commit([0, event.shiftKey ? -1 : 1]);
		} else if (event.key === 'Escape') {
			event.preventDefault();
			cancel();
		}
	}

	/** Pasted tab-separated text: one value fills the selection, a block goes in from its top-left cell. */
	async function paste(): Promise<void> {
		const g = range.value;
		if (!g) return;
		const text = (await navigator.clipboard.readText()).replace(/\r\n?/g, '\n').replace(/\n$/, '');
		const block = text.split('\n').map(line => line.split('\t'));
		if (block.length === 1 && block[0].length === 1) {
			if (multi()) fillSelection(block[0][0]);
			else if (canEdit(g.top, g.left)) emit('edit', order.value[g.top], g.left, block[0][0]);
			return;
		}
		const cells: CellEdit[] = [];
		let skipped = 0;
		block.forEach((values, i) =>
			values.forEach((value, j) => {
				const r = g.top + i;
				const c = g.left + j;
				if (r >= shown.value.length || c >= props.result.columns.length) return;
				if (fillable(r, c)) cells.push({ row: order.value[r], col: c, value });
				else skipped++;
			}),
		);
		emitCells(cells, skipped);
		anchor.value = { row: g.top, col: g.left };
		focus.value = { row: Math.min(shown.value.length - 1, g.top + block.length - 1), col: Math.min(props.result.columns.length - 1, g.left + Math.max(...block.map(b => b.length)) - 1) };
	}

	// ---- dragging: cells select a rectangle, row numbers whole rows ----
	const dragging = ref<'cells' | 'rows' | null>(null);
	const stopDragging = (): void => {
		dragging.value = null;
		window.removeEventListener('mouseup', stopDragging);
	};
	function startDragging(kind: 'cells' | 'rows'): void {
		dragging.value = kind;
		window.addEventListener('mouseup', stopDragging);
	}
	onBeforeUnmount(stopDragging);
	function onMouseDown(event: MouseEvent, position: number, col: number): void {
		if (event.button !== 0) return;
		if (editing.value?.row === position && editing.value?.col === col) return;
		// ⌘-click on a foreign key value opens the row it points at.
		if ((event.metaKey || event.ctrlKey) && linkable(position, col)) {
			event.preventDefault();
			emit('follow', order.value[position], col, true);
			return;
		}
		// No browser text selection: dragging selects cells, ⌘C copies them.
		event.preventDefault();
		if (editing.value) commit();
		selectAt(position, col, event.shiftKey);
		startDragging('cells');
	}
	function onCellEnter(position: number, col: number): void {
		if (dragging.value === 'cells') focus.value = { row: position, col };
		else if (dragging.value === 'rows') focus.value = { row: position, col: props.result.columns.length - 1 };
	}
	function onRowNumberDown(event: MouseEvent, position: number): void {
		if (event.button !== 0) return;
		if (editing.value) commit();
		const last = props.result.columns.length - 1;
		if (event.shiftKey && anchor.value) anchor.value = { row: anchor.value.row, col: 0 };
		else anchor.value = { row: position, col: 0 };
		focus.value = { row: position, col: last };
		emit('selectRow', order.value[position] ?? null);
		grid.value?.focus({ preventScroll: true });
		startDragging('rows');
	}
	function onContextMenu(event: MouseEvent, position: number, col: number): void {
		if (editing.value) commit();
		// Right-clicking inside the selection keeps it, to copy or export the range.
		if (!inRange(position, col)) selectAt(position, col);
		emit('cellMenu', event, order.value[position], col);
	}

	const isFocusRow = (r: number): boolean => focus.value?.row === r;
	/** A foreign key value that points somewhere (not NULL, not a deleted row). */
	const linkable = (position: number, col: number): boolean => {
		const row = shown.value[position];
		const cell = row?.cells[col];
		return !!props.columns?.[col]?.fk && cell !== null && cell !== undefined && row?.state !== 'deleted';
	};
	function cellTone(row: GridRow, r: number, c: number): string {
		if (row.state === 'deleted') return 'bg-rose-50/70 text-zinc-400 line-through';
		if (row.modified?.has(c)) return 'bg-amber-50 text-amber-950';
		if (row.state === 'added') return 'bg-emerald-50/60';
		if (inRange(r, c)) return 'bg-zinc-200/60 text-zinc-900';
		return isFocusRow(r) ? 'bg-zinc-50' : 'group-hover:bg-zinc-50';
	}
	const rowHeight = computed(() => (compact.value ? 'h-6' : 'h-8'));
</script>

<template>
	<p v-if="result.columns.length === 0" class="px-4 py-3 text-zinc-500">
		{{ result.affected !== undefined ? t('query.affectedLong', { n: result.affected }, result.affected) : t('data.noResultSet') }}
	</p>
	<div v-else ref="grid" class="h-full overflow-auto outline-none" tabindex="0" data-selectable @keydown="onKeydown">
		<table class="min-w-full border-separate border-spacing-0 text-[13px]">
			<thead>
				<tr>
					<th class="sticky top-0 left-0 z-30 min-w-12 border-b border-zinc-200 bg-white" />
					<th
						v-for="(column, c) in result.columns"
						:key="c"
						class="group/head sticky top-0 z-20 cursor-default border-b border-zinc-200 bg-white px-3 text-left font-normal whitespace-nowrap select-none hover:bg-zinc-50"
						:class="columns ? 'h-11' : 'h-8'"
						:style="widthStyle(c)"
						:title="column"
						@click="toggleSort(c)"
						@contextmenu.prevent="emit('headerMenu', $event, c)"
					>
						<span class="flex items-center gap-1.5" :class="rightAligned(c) ? 'justify-end' : ''">
							<KeyRound v-if="columns?.[c]?.pk" class="size-3.5 shrink-0 text-amber-500" />
							<Link2 v-else-if="columns?.[c]?.fk" class="size-3.5 shrink-0 text-zinc-400" />
							<span class="truncate text-xs font-medium text-zinc-700">{{ column }}</span>
							<component :is="activeSort.dir === 'asc' ? ArrowUp : ArrowDown" v-if="activeSort?.col === c" class="size-3 shrink-0 text-zinc-700" />
						</span>
						<span v-if="columns?.[c]?.type" class="mt-0.5 block truncate font-mono text-[11px] text-zinc-400" :class="rightAligned(c) ? 'text-right' : ''">{{ columns[c]!.type }}</span>
						<span class="absolute inset-y-2 right-0 w-1.5 cursor-col-resize border-r border-transparent group-hover/head:border-zinc-200 hover:!border-zinc-400" @click.stop @pointerdown.stop.prevent="startResize($event, c)" />
					</th>
					<th class="sticky top-0 z-20 w-full border-b border-zinc-200 bg-white" />
				</tr>
			</thead>
			<tbody>
				<tr v-for="(row, r) in shown" :key="row.key" class="group">
					<td
						class="sticky left-0 z-10 cursor-default border-b border-zinc-900/[0.06] bg-white px-3 text-right font-mono text-[11px] tabular-nums select-none hover:text-zinc-600"
						@mousedown.prevent="onRowNumberDown($event, r)"
						@mouseenter="onCellEnter(r, 0)"
						:class="[rowHeight, row.state === 'added' ? 'text-emerald-600' : row.state === 'deleted' ? 'text-rose-500' : isFocusRow(r) ? 'text-zinc-700 shadow-[inset_2px_0_0_var(--color-zinc-800)]' : 'text-zinc-300']"
					>
						{{ row.state === 'added' ? '+' : r + 1 + (rowOffset ?? 0) }}
					</td>
					<td
						v-for="(cell, c) in row.cells"
						:key="c"
						class="group/cell relative max-w-96 cursor-default truncate select-none border-b border-zinc-900/[0.06] px-3 whitespace-nowrap text-zinc-800"
						:class="[
							rowHeight,
							rightAligned(c) ? 'text-right' : '',
							monospaced(c) ? 'font-mono text-xs tabular-nums' : '',
							// Room for the follow arrow, so it never covers the value.
							columns?.[c]?.fk || pickable(c) ? 'pr-7' : '',
							cellTone(row, r, c),
							rangeCorners(r, c),
							// Two names, so copying the same cells again restarts the animation.
							isFlashed(r, c) ? (flashed!.id % 2 ? 'copy-flash-a' : 'copy-flash-b') : '',
							// While editing, the editor draws the frame; the cell's own (around its bottom border too) would show 1px below it.
							focus?.row === r && focus?.col === c ? `rounded-[5px] bg-white! text-zinc-900 ${editing?.row === r && editing?.col === c ? '' : 'outline-[1.5px] -outline-offset-[1.5px] outline-zinc-800'}` : '',
						]"
						:style="widthStyle(c)"
						:data-focus="focus?.row === r && focus?.col === c ? '' : undefined"
						:title="typeof cell === 'string' && cell.length > 40 ? cell : undefined"
						@mousedown="onMouseDown($event, r, c)"
						@mouseenter="onCellEnter(r, c)"
						@dblclick="startEditAt(r, c)"
						@contextmenu.prevent="onContextMenu($event, r, c)"
					>
						<UiSelect
							v-if="editing?.row === r && editing?.col === c && editor.kind === 'select'"
							ref="selectEditor"
							v-model="draft"
							variant="cell"
							:label="result.columns[c]"
							:placeholder="draft || 'null'"
							:options="editor.options.map(o => ({ value: o, label: o }))"
							@close="(chosen: boolean) => (chosen ? commit() : cancel())"
						/>
						<UiDateTimeInput
							v-else-if="editing?.row === r && editing?.col === c && (editor.kind === 'date' || editor.kind === 'time' || editor.kind === 'datetime')"
							v-model="draft"
							variant="cell"
							:mode="editor.kind"
							:auto-open="pickerOpen"
							@keydown="onInputKeydown"
							@commit="commit()"
							@cancel="cancel"
						/>
						<UiNumberInput
							v-else-if="editing?.row === r && editing?.col === c && editor.kind === 'number'"
							v-model="draft"
							variant="cell"
							:spec="editor.spec"
							:select-all="!typedStart"
							@keydown="onInputKeydown"
							@commit="commit()"
							@cancel="cancel"
						/>
						<UiJsonEditor v-else-if="editing?.row === r && editing?.col === c && editor.kind === 'json'" v-model="draft" variant="cell" :strict="editor.strict" placeholder="null" @commit="commit()" @cancel="cancel" />
						<UiArrayEditor v-else-if="editing?.row === r && editing?.col === c && editor.kind === 'array'" v-model="draft" variant="cell" :item="editor.item" placeholder="null" @commit="commit()" @cancel="cancel" />
						<input
							v-else-if="editing?.row === r && editing?.col === c"
							ref="input"
							v-model="draft"
							class="absolute inset-0 w-full bg-white px-3 font-mono text-xs text-zinc-900 no-underline rounded-[5px] outline-[1.5px] -outline-offset-[1.5px] outline-zinc-800"
							:class="rightAligned(c) ? 'text-right' : ''"
							:inputmode="kinds[c] === 'number' ? 'decimal' : undefined"
							spellcheck="false"
							@keydown.stop="onInputKeydown"
							@blur="commit()"
						/>
						<span v-if="previewing(r, c)" class="text-zinc-900">{{ draft }}</span>
						<span v-else-if="cell === undefined" class="font-sans text-xs text-zinc-400">{{ t('data.default') }}</span>
						<span v-else-if="cell === null" class="font-mono text-[11px] text-zinc-300">null</span>
						<template v-else-if="kinds[c] === 'time'">
							<span>{{ splitTime(cell).date }}</span>
							<span v-if="splitTime(cell).time" class="ml-1.5 text-zinc-400">{{ splitTime(cell).time }}</span>
						</template>
						<span v-else-if="kinds[c] === 'bool'" class="text-xs" :class="isTrue(cell) ? 'text-zinc-700' : 'text-zinc-400'">{{ cell }}</span>
						<button v-else-if="kinds[c] === 'json'" type="button" class="max-w-full truncate rounded px-1 font-mono text-xs text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" @click.stop="emit('openRecord', order[r])">{{
							cell
						}}</button>
						<button
							v-else-if="kinds[c] === 'vector' && vectorCell(cell)"
							type="button"
							class="max-w-full truncate rounded px-1 font-mono text-xs text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900"
							:title="t('vector.value.dims', { n: vectorCell(cell)!.dims })"
							@click.stop="emit('openRecord', order[r])"
						>
							<span class="mr-1.5 rounded bg-zinc-100 px-1 text-[10px] text-zinc-500 tabular-nums">{{ vectorCell(cell)!.dims }}d</span>{{ vectorCell(cell)!.head }}
						</button>
						<span v-else-if="linkable(r, c)" class="decoration-zinc-300 decoration-dotted underline-offset-[3px] group-hover/cell:underline">{{ cell }}</span>
						<template v-else>{{ cell }}</template>
						<button
							v-if="pickable(c) && !columns?.[c]?.fk && row.state !== 'deleted' && !(editing?.row === r && editing?.col === c)"
							type="button"
							class="absolute top-1/2 right-1.5 grid size-5 -translate-y-1/2 place-items-center rounded text-zinc-300 opacity-0 transition-opacity group-hover/cell:opacity-100 hover:bg-zinc-100 hover:text-zinc-700"
							:title="t('data.edit.choose')"
							@mousedown.stop
							@click.stop="startEditAt(r, c, undefined, true)"
						>
							<ChevronDown class="size-3.5" />
						</button>
						<button
							v-if="linkable(r, c)"
							type="button"
							class="absolute top-1/2 right-1.5 grid size-5 -translate-y-1/2 place-items-center rounded text-zinc-300 opacity-0 transition-opacity group-hover/cell:opacity-100 hover:bg-zinc-100 hover:text-zinc-800"
							:title="t('results.links.follow')"
							@mousedown.stop
							@click.stop="emit('follow', order[r], c, $event.metaKey || $event.ctrlKey)"
						>
							<ArrowUpRight class="size-3.5" />
						</button>
					</td>
					<td class="border-b border-zinc-900/[0.06]" :class="[rowHeight, isFocusRow(r) ? 'bg-zinc-50' : 'group-hover:bg-zinc-50']" />
				</tr>
			</tbody>
		</table>
	</div>
</template>

<style scoped>
	/* Copied cells light up green and fade back (see flash()). */
	.copy-flash-a {
		animation: copy-flash-a 600ms ease-out;
	}
	.copy-flash-b {
		animation: copy-flash-b 600ms ease-out;
	}
	@keyframes copy-flash-a {
		from {
			/* An inset shadow paints over any cell background (the active cell's is forced white). */
			box-shadow: inset 0 0 0 100vmax color-mix(in oklab, var(--color-emerald-400) 28%, transparent);
		}
	}
	@keyframes copy-flash-b {
		from {
			/* An inset shadow paints over any cell background (the active cell's is forced white). */
			box-shadow: inset 0 0 0 100vmax color-mix(in oklab, var(--color-emerald-400) 28%, transparent);
		}
	}
</style>
