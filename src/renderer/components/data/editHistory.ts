/**
 * Undo / redo of unsaved grid edits, as snapshots of the pending state (serialized, so a step never
 * shares objects with what is edited later). A step is recorded only when something changed.
 */
export interface EditHistory {
	undo: string[];
	redo: string[];
}

/** Steps kept per table; older ones fall off. */
export const HISTORY_LIMIT = 200;

export const emptyHistory = (): EditHistory => ({ undo: [], redo: [] });

/** After an edit: `before` becomes an undo step, and the redo steps no longer apply. */
export function recordStep(history: EditHistory, before: string, after: string): boolean {
	if (before === after) return false;
	history.undo.push(before);
	if (history.undo.length > HISTORY_LIMIT) history.undo.splice(0, history.undo.length - HISTORY_LIMIT);
	history.redo.length = 0;
	return true;
}

/** The state to go back to (null: nothing to undo); `current` can be redone. */
export function undoStep(history: EditHistory, current: string): string | null {
	const previous = history.undo.pop();
	if (previous === undefined) return null;
	history.redo.push(current);
	return previous;
}

/** The state undone last (null: nothing to redo); `current` can be undone again. */
export function redoStep(history: EditHistory, current: string): string | null {
	const next = history.redo.pop();
	if (next === undefined) return null;
	history.undo.push(current);
	return next;
}
