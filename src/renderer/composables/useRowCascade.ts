import { reactive } from 'vue';
import { GitFork, KeyRound } from 'lucide-vue-next';
import type { CellValue, Connection, TableDetails, TableShape } from '../../shared/ipc';
import { supportsCascade, type RowKey } from '../../shared/rowCascade';
import type { ContextMenuItem } from './useContextMenu';
import { useExplorer } from './useExplorer';

/**
 * "Delete with dependent rows" and "update a key everywhere" open a preview tab of their own (see
 * RowCascadePage). What it is about lives here while the window is open; the tab only holds its id.
 */
export type CascadeTarget = { connectionId: string; schema: string; table: string } & ({ kind: 'delete'; keys: RowKey[] } | { kind: 'updateKey'; key: RowKey; values: RowKey });

const targets = reactive(new Map<string, CascadeTarget>());
/** Called once after the statements ran (a console result updates its rows in place). */
const afterRun = new Map<string, (values: RowKey) => void>();
let opened = 0;

/** Opens the preview in a new tab; `done` runs after the statements ran (with the new key values of a key update). */
export function openRowCascade(target: CascadeTarget, done?: (values: RowKey) => void): void {
	const id = `${target.kind}:${Date.now().toString(36)}${++opened}`;
	// Plain copies: the keys come from reactive rows and go to main later.
	targets.set(id, JSON.parse(JSON.stringify(target)) as CascadeTarget);
	if (done) afterRun.set(id, done);
	useExplorer().selectCascade({ connectionId: target.connectionId, schema: target.schema, table: target.table, id });
}

export const cascadeTarget = (id: string): CascadeTarget | undefined => targets.get(id);
export function cascadeRan(id: string, values: RowKey = {}): void {
	const done = afterRun.get(id);
	afterRun.delete(id);
	done?.(values);
}
/** `delete` or `updateKey`, from the tab's id. */
export const cascadeKind = (id: string | undefined): CascadeTarget['kind'] => (id?.startsWith('updateKey:') ? 'updateKey' : 'delete');

/** What the grid menus (table page, editable console result) need to offer the two actions. */
export interface CascadeMenuInput {
	connection: Connection;
	schema: string;
	table: string;
	shape: TableShape | null;
	details: TableDetails | null;
	/** Result column names. */
	columns: string[];
	/** The row as loaded (undefined: a new row, not saved yet). */
	saved: (row: number) => CellValue[] | undefined;
	/** The row as shown, with unsaved edits. */
	shown: (row: number) => (CellValue | undefined)[] | undefined;
	/** The row and cell clicked, and the rows selected (several: delete only). */
	row: number;
	col: number;
	rows: number[];
	single: boolean;
	/** Puts an unsaved edit of a key cell back (the new value moves into the preview). */
	revert: (row: number, col: number) => void;
	/** After the statements ran (a console result updates its rows). */
	done?: (target: CascadeTarget) => (values: RowKey) => void;
	t: (key: string, values?: Record<string, unknown>) => string;
}

/**
 * Menu entries for "delete with dependent rows" and "update key everywhere", where the table is
 * referenced by foreign keys and the platform supports them; read-only connections get none.
 */
export function cascadeMenu(input: CascadeMenuInput): { remove?: ContextMenuItem; key?: ContextMenuItem; actions: Record<string, () => void> } {
	const { shape, details, columns } = input;
	const pk = shape?.primaryKey ?? [];
	const actions: Record<string, () => void> = {};
	if (!supportsCascade(input.connection.engine) || input.connection.readOnly || shape?.kind !== 'table' || !pk.length || !details?.referencedBy.length) return { actions };
	const indexes = pk.map(k => columns.indexOf(k));
	if (indexes.some(i => i < 0)) return { actions };
	const keyOf = (row: number): RowKey | null => {
		const cells = input.saved(row);
		return cells ? Object.fromEntries(pk.map((k, i) => [k, cells[indexes[i]] ?? null])) : null;
	};
	const base = { connectionId: input.connection.id, schema: input.schema, table: input.table };
	const keys = (input.rows.length ? input.rows : [input.row]).map(keyOf).filter((k): k is RowKey => !!k);
	let remove: ContextMenuItem | undefined;
	if (keys.length) {
		remove = { id: 'cascadeDelete', label: keys.length > 1 ? input.t('rowCascade.menu.deleteRows', { n: keys.length }) : input.t('rowCascade.menu.deleteRow'), icon: GitFork, danger: true };
		actions.cascadeDelete = () => {
			const target: CascadeTarget = { ...base, kind: 'delete', keys };
			openRowCascade(target, input.done?.(target));
		};
	}
	const name = columns[input.col];
	const key = input.single ? keyOf(input.row) : null;
	let keyItem: ContextMenuItem | undefined;
	if (key && pk.includes(name) && details.referencedBy.some(k => k.columns.includes(name))) {
		keyItem = { id: 'cascadeKey', label: input.t('rowCascade.menu.updateKey'), icon: KeyRound };
		actions.cascadeKey = () => {
			const shown = input.shown(input.row);
			const values = Object.fromEntries(pk.map((k, i) => [k, shown?.[indexes[i]] === undefined ? key[k] : (shown[indexes[i]] ?? null)]));
			for (const [i, c] of indexes.entries()) if (values[pk[i]] !== key[pk[i]]) input.revert(input.row, c);
			const target: CascadeTarget = { ...base, kind: 'updateKey', key, values };
			openRowCascade(target, input.done?.(target));
		};
	}
	return { remove, key: keyItem, actions };
}
