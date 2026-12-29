import { computed, reactive, toRaw, type ComputedRef } from 'vue';
import type { CellValue, QueryResult, TableChanges, TableShape } from '../../../shared/ipc';
import { emptyHistory, recordStep, redoStep, undoStep, type EditHistory } from './editHistory';

/** Unsaved edits of one table. Rows are identified by their primary key, so edits survive a reload. */
interface Pending {
	updates: Map<string, Record<string, CellValue>>;
	deletes: Set<string>;
	/** New rows; a column left out gets its default. */
	inserts: Record<string, CellValue>[];
}

/** One row as the grid shows it: `undefined` = default of a new row. */
export interface GridRow {
	cells: (CellValue | undefined)[];
	state?: 'added' | 'deleted';
	/** Column indexes with an unsaved value. */
	modified?: Set<number>;
	/** Primary key of an existing row, index of a new one. */
	key: string;
}

// Kept per table while the window is open, so switching tables does not lose unsaved edits.
const store = reactive(new Map<string, Pending>());
/** Undo / redo steps per table, next to its edits; saving, discarding and reloading start afresh. */
const histories = reactive(new Map<string, EditHistory>());

/** One cell of a change to several cells at once. */
export interface CellEdit {
	row: number;
	col: number;
	value: CellValue | undefined;
}

const serialize = (p: Pending): string => JSON.stringify({ u: [...toRaw(p.updates)], d: [...toRaw(p.deletes)], i: toRaw(p.inserts) });
function deserialize(text: string): Pending {
	const { u, d, i } = JSON.parse(text) as { u: [string, Record<string, CellValue>][]; d: string[]; i: Record<string, CellValue>[] };
	return { updates: new Map(u), deletes: new Set(d), inserts: i };
}

const BINARY = /bytea|blob|binary|image/i;
const EMPTY: Pending = { updates: new Map(), deletes: new Set(), inserts: [] };

export function clearAllTableEdits(): void {
	store.clear();
	histories.clear();
}

/**
 * `options.readOnly`: further result columns that can't be typed into (a console result's expressions
 * and renamed columns).
 */
export function useTableEdits(tableKey: () => string, result: () => QueryResult | null, shape: () => TableShape | null, options: { readOnly?: () => Set<number> | undefined } = {}) {
	const pending = (): Pending => {
		const key = tableKey();
		if (!store.has(key)) store.set(key, { updates: new Map(), deletes: new Set(), inserts: [] });
		return store.get(key)!;
	};
	/** For reading (computeds): no entry is created. */
	const peek = (): Pending => store.get(tableKey()) ?? EMPTY;

	/** Result column index of each key column; null when the result lacks one (then nothing is editable). */
	const keyIndexes = computed(() => {
		const s = shape();
		const r = result();
		if (!s || !r || s.readOnly) return null;
		const indexes = s.primaryKey.map(k => r.columns.indexOf(k));
		return indexes.every(i => i >= 0) ? indexes : null;
	});
	const editable = computed(() => keyIndexes.value !== null);

	/** Columns that can't be typed into: generated, binary or unknown to the table. */
	const readOnlyColumns = computed(() => {
		const s = shape();
		const r = result();
		const set = new Set<number>(options.readOnly?.() ?? []);
		if (!s || !r) return set;
		r.columns.forEach((name, i) => {
			const column = s.columns.find(c => c.name === name);
			if (!column || column.generated || BINARY.test(column.type)) set.add(i);
		});
		return set;
	});

	const rowKey = (row: CellValue[]): string => JSON.stringify(keyIndexes.value?.map(i => row[i]) ?? []);

	const rows: ComputedRef<GridRow[]> = computed(() => {
		const r = result();
		if (!r) return [];
		const p = peek();
		const existing = r.rows.map((row): GridRow => {
			if (!editable.value) return { cells: row, key: '' };
			const key = rowKey(row);
			const edits = p.updates.get(key);
			const modified = new Set<number>();
			const cells = row.map((value, c) => {
				const column = r.columns[c];
				if (edits && column in edits) {
					modified.add(c);
					return edits[column];
				}
				return value;
			});
			return { cells, key, modified, state: p.deletes.has(key) ? 'deleted' : undefined };
		});
		const added = p.inserts.map((values, i): GridRow => ({ cells: r.columns.map(c => (c in values ? values[c] : undefined)), key: `new:${i}`, state: 'added' }));
		return [...existing, ...added];
	});

	const original = (rowIndex: number): CellValue[] | undefined => result()?.rows[rowIndex];

	// ---- undo / redo: every change (or batch of changes) is one step ----
	let depth = 0;
	let before = '';
	/** Runs `change` as one undo step, however many cells it touches. */
	function batch(change: () => void): void {
		if (depth++ === 0) before = serialize(peek());
		try {
			change();
		} finally {
			if (--depth === 0) {
				const key = tableKey();
				if (!histories.has(key)) histories.set(key, emptyHistory());
				recordStep(histories.get(key)!, before, serialize(peek()));
			}
		}
	}
	function restore(text: string): void {
		const next = deserialize(text);
		if (next.updates.size || next.deletes.size || next.inserts.length) store.set(tableKey(), next);
		else store.delete(tableKey());
	}
	function undo(): boolean {
		const history = histories.get(tableKey());
		const target = history ? undoStep(history, serialize(peek())) : null;
		if (target === null) return false;
		restore(target);
		return true;
	}
	function redo(): boolean {
		const history = histories.get(tableKey());
		const target = history ? redoStep(history, serialize(peek())) : null;
		if (target === null) return false;
		restore(target);
		return true;
	}
	const canUndo = computed(() => !!histories.get(tableKey())?.undo.length);
	const canRedo = computed(() => !!histories.get(tableKey())?.redo.length);
	const resetHistory = (): void => void histories.delete(tableKey());

	/** Sets a cell; setting an existing row back to its loaded value drops the edit. */
	function setCell(rowIndex: number, col: number, value: CellValue | undefined): void {
		batch(() => writeCell(rowIndex, col, value));
	}
	/** Several cells as one undo step. */
	function setCells(cells: CellEdit[]): void {
		batch(() => cells.forEach(c => writeCell(c.row, c.col, c.value)));
	}
	function writeCell(rowIndex: number, col: number, value: CellValue | undefined): void {
		const r = result();
		if (!r || !editable.value || readOnlyColumns.value.has(col)) return;
		const column = r.columns[col];
		const p = pending();
		if (rowIndex >= r.rows.length) {
			const insert = p.inserts[rowIndex - r.rows.length];
			if (!insert) return;
			if (value === undefined) delete insert[column];
			else insert[column] = value;
			return;
		}
		const row = original(rowIndex)!;
		const key = rowKey(row);
		const edits = { ...(p.updates.get(key) ?? {}) };
		if (value === undefined || value === row[col]) delete edits[column];
		else edits[column] = value;
		if (Object.keys(edits).length) p.updates.set(key, edits);
		else p.updates.delete(key);
	}

	function addRow(): number {
		let index = 0;
		batch(() => {
			const p = pending();
			p.inserts.push({});
			index = (result()?.rows.length ?? 0) + p.inserts.length - 1;
		});
		return index;
	}

	/** Marks an existing row for deletion (or takes the mark back); a new row is simply removed. */
	function toggleDelete(rowIndex: number): void {
		batch(() => flipDelete(rowIndex));
	}
	/** Several rows as one undo step. */
	const toggleDeletes = (rowIndexes: number[]): void => batch(() => rowIndexes.forEach(flipDelete));
	function flipDelete(rowIndex: number): void {
		const r = result();
		if (!r || !editable.value) return;
		const p = pending();
		if (rowIndex >= r.rows.length) {
			p.inserts.splice(rowIndex - r.rows.length, 1);
			return;
		}
		const key = rowKey(original(rowIndex)!);
		if (p.deletes.has(key)) p.deletes.delete(key);
		else p.deletes.add(key);
	}

	const count = computed(() => {
		const p = peek();
		return p.updates.size + p.deletes.size + p.inserts.length;
	});

	function discard(): void {
		store.delete(tableKey());
		histories.delete(tableKey());
	}

	/** The pending edits in the shape main expects; edits of rows marked for deletion are left out. */
	function changes(): TableChanges {
		const s = shape()!;
		const p = peek();
		const key = (k: string): Record<string, CellValue> => {
			const values = JSON.parse(k) as CellValue[];
			return Object.fromEntries(s.primaryKey.map((name, i) => [name, values[i]]));
		};
		// Plain copies: Vue's reactive proxies can't be sent over IPC ("An object could not be cloned").
		return {
			updates: [...p.updates].filter(([k]) => !p.deletes.has(k)).map(([k, values]) => ({ key: key(k), values: { ...toRaw(values) } })),
			inserts: p.inserts.map(values => ({ values: { ...toRaw(values) } })),
			deletes: [...p.deletes].map(k => ({ key: key(k) })),
		};
	}

	return {
		editable,
		readOnlyColumns,
		rows,
		setCell,
		setCells,
		addRow,
		toggleDelete,
		toggleDeletes,
		batch,
		undo,
		redo,
		canUndo,
		canRedo,
		resetHistory,
		count,
		discard,
		changes,
		isNewRow: (rowIndex: number): boolean => rowIndex >= (result()?.rows.length ?? 0),
	};
}
