import type { CellValue } from '../../../shared/ipc';

/** A result reduced to what a comparison needs. */
export interface ResultRows {
	columns: string[];
	rows: CellValue[][];
}

/** How rows of two results are paired: by the values of key columns, or by their position. */
export type DiffMatch = { kind: 'columns'; columns: string[] } | { kind: 'position' };

export type DiffStatus = 'same' | 'added' | 'removed' | 'changed';

export interface DiffRow {
	status: DiffStatus;
	/** Values in the order of `Diff.columns` (undefined: the column is not in that result). */
	cells: (CellValue | undefined)[];
	/** Changed rows: the pinned values, same order. */
	before?: (CellValue | undefined)[];
	/** Changed rows: the columns whose value differs. */
	changed?: Set<number>;
	/** 1-based row number in the current result (removed rows: in the pinned one). */
	number: number;
}

export interface Diff {
	/** Current columns, then the pinned result's columns the current one lacks. */
	columns: string[];
	/** Columns only in the current result / only in the pinned one (indexes into `columns`). */
	addedColumns: Set<number>;
	removedColumns: Set<number>;
	rows: DiffRow[];
	counts: Record<DiffStatus, number>;
	/** Keys found on more than one row (paired in order). */
	duplicateKeys: number;
}

const NULL = '\u0000';
const SEP = '\u001f';
const keyText = (cells: CellValue[], at: number[]): string => at.map(i => cells[i] ?? NULL).join(SEP);

/**
 * Compares the current result with the pinned one. One pass over each side with a map of keys,
 * so 10,000 rows take a few milliseconds. Columns are matched by name.
 */
export function diffResults(pinned: ResultRows, current: ResultRows, match: DiffMatch): Diff {
	const columns = [...current.columns, ...pinned.columns.filter(c => !current.columns.includes(c))];
	const fromCurrent = columns.map(c => current.columns.indexOf(c));
	const fromPinned = columns.map(c => pinned.columns.indexOf(c));
	const addedColumns = new Set(columns.flatMap((_c, i) => (fromPinned[i] < 0 ? [i] : [])));
	const removedColumns = new Set(columns.flatMap((_c, i) => (fromCurrent[i] < 0 ? [i] : [])));
	const compared = columns.flatMap((_c, i) => (fromPinned[i] >= 0 && fromCurrent[i] >= 0 ? [i] : []));
	const currentCells = (row: CellValue[]): (CellValue | undefined)[] => fromCurrent.map(i => (i < 0 ? undefined : (row[i] ?? null)));
	const pinnedCells = (row: CellValue[]): (CellValue | undefined)[] => fromPinned.map(i => (i < 0 ? undefined : (row[i] ?? null)));

	// The pinned row each current row pairs with (-1: none).
	const partner = new Int32Array(current.rows.length).fill(-1);
	let duplicateKeys = 0;
	const keyColumns = match.kind === 'columns' ? match.columns.filter(c => current.columns.includes(c) && pinned.columns.includes(c)) : [];
	if (match.kind === 'position' || keyColumns.length === 0) {
		for (let i = 0; i < Math.min(current.rows.length, pinned.rows.length); i++) partner[i] = i;
	} else {
		const pinnedAt = keyColumns.map(c => pinned.columns.indexOf(c));
		const currentAt = keyColumns.map(c => current.columns.indexOf(c));
		const waiting = new Map<string, number[]>();
		pinned.rows.forEach((row, i) => {
			const key = keyText(row, pinnedAt);
			const list = waiting.get(key);
			if (list) {
				if (list.length === 1) duplicateKeys++;
				list.push(i);
			} else waiting.set(key, [i]);
		});
		// Taken from the front, so duplicates pair in order.
		const next = new Map<string, number>();
		current.rows.forEach((row, i) => {
			const key = keyText(row, currentAt);
			const list = waiting.get(key);
			const n = next.get(key) ?? 0;
			if (list && n < list.length) {
				partner[i] = list[n];
				next.set(key, n + 1);
			}
		});
	}

	// Removed rows go right after the current row that took the pinned row before them, so a removal shows where it was.
	const taken = new Int32Array(pinned.rows.length).fill(-1);
	partner.forEach((p, i) => p >= 0 && (taken[p] = i));
	const removedAfter = new Map<number, number[]>();
	let lastTaken = -1;
	for (let p = 0; p < pinned.rows.length; p++) {
		if (taken[p] >= 0) lastTaken = taken[p];
		else {
			const list = removedAfter.get(lastTaken);
			if (list) list.push(p);
			else removedAfter.set(lastTaken, [p]);
		}
	}

	const counts: Record<DiffStatus, number> = { same: 0, added: 0, removed: 0, changed: 0 };
	const rows: DiffRow[] = [];
	const pushRemoved = (after: number): void => {
		for (const p of removedAfter.get(after) ?? []) {
			rows.push({ status: 'removed', cells: pinnedCells(pinned.rows[p]), number: p + 1 });
			counts.removed++;
		}
	};
	pushRemoved(-1);
	current.rows.forEach((row, i) => {
		const p = partner[i];
		const cells = currentCells(row);
		if (p < 0) {
			rows.push({ status: 'added', cells, number: i + 1 });
			counts.added++;
		} else {
			const before = pinnedCells(pinned.rows[p]);
			let changed: Set<number> | undefined;
			for (const c of compared) if (cells[c] !== before[c]) (changed ??= new Set()).add(c);
			if (changed) {
				rows.push({ status: 'changed', cells, before, changed, number: i + 1 });
				counts.changed++;
			} else {
				rows.push({ status: 'same', cells, number: i + 1 });
				counts.same++;
			}
		}
		pushRemoved(i);
	});
	return { columns, addedColumns, removedColumns, rows, counts, duplicateKeys };
}
