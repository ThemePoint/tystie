import type { CatalogColumn } from '../../../shared/ipc';

export type ColumnChange = { name: string; kind: 'added' | 'removed' } | { name: string; kind: 'changed'; left: CatalogColumn; right: CatalogColumn };

export interface TableDiff {
	name: string;
	/** `left`: only on this side; `right`: only on the other; `changed`/`same`: on both. */
	status: 'left' | 'right' | 'changed' | 'same';
	columns: ColumnChange[];
}

/** Type spelling that differs only in case or spaces counts as equal. */
const sameType = (a: string, b: string): boolean => a.replace(/\s+/g, '').toLowerCase() === b.replace(/\s+/g, '').toLowerCase();

/** Tables and columns of two schemas side by side; `added` = only on the right, `removed` = only on the left. */
export function compareSchemas(left: Record<string, CatalogColumn[]>, right: Record<string, CatalogColumn[]>): TableDiff[] {
	const names = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort((a, b) => a.localeCompare(b));
	return names.map(name => {
		const l = left[name];
		const r = right[name];
		if (!r) return { name, status: 'left', columns: [] };
		if (!l) return { name, status: 'right', columns: [] };
		const rightBy = new Map(r.map(c => [c[0], c]));
		const leftNames = new Set(l.map(c => c[0]));
		const columns: ColumnChange[] = [];
		for (const col of l) {
			const other = rightBy.get(col[0]);
			if (!other) columns.push({ name: col[0], kind: 'removed' });
			else if (!sameType(col[1], other[1]) || col[2] !== other[2]) columns.push({ name: col[0], kind: 'changed', left: col, right: other });
		}
		for (const col of r) if (!leftNames.has(col[0])) columns.push({ name: col[0], kind: 'added' });
		return { name, status: columns.length ? 'changed' : 'same', columns };
	});
}
