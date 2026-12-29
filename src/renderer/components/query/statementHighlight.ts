import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import type { Extension, Range } from '@codemirror/state';
import { splitStatements, statementAt } from '../../../shared/sqlStatements';
import type { PlatformId } from '../../../shared/platforms';

/** Longer texts are not split on every cursor move. */
const SCAN_MAX = 200_000;
const line = Decoration.line({ class: 'cm-runTarget' });

/**
 * Marks the lines of the statement ⌘↩ runs (the one at the cursor), with a thin bar at the left edge, as
 * soon as the text holds more than one. With a selection nothing is marked: then the selection runs.
 */
function decorations(view: EditorView, engine: PlatformId): DecorationSet {
	const { state } = view;
	const text = state.doc.toString();
	const range = state.selection.main;
	if (!range.empty || text.length > SCAN_MAX || splitStatements(text, engine).length < 2) return Decoration.none;
	const statement = statementAt(text, engine, range.head);
	if (!statement) return Decoration.none;
	const out: Range<Decoration>[] = [];
	const first = state.doc.lineAt(statement.from).number;
	const last = state.doc.lineAt(Math.max(statement.from, statement.to - 1)).number;
	for (let n = first; n <= last; n++) out.push(line.range(state.doc.line(n).from));
	return Decoration.set(out);
}

export function statementHighlight(engine: () => PlatformId): Extension {
	return [
		ViewPlugin.fromClass(
			class {
				decorations: DecorationSet;
				constructor(view: EditorView) {
					this.decorations = decorations(view, engine());
				}
				update(update: ViewUpdate): void {
					if (update.docChanged || update.selectionSet) this.decorations = decorations(update.view, engine());
				}
			},
			{ decorations: v => v.decorations },
		),
		EditorView.baseTheme({ '.cm-runTarget': { boxShadow: 'inset 2px 0 0 var(--color-zinc-300)' } }),
	];
}
