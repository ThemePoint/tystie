import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import { findParams } from '../../../shared/sqlParams';
import type { PlatformId } from '../../../shared/platforms';

/** Longer texts are not scanned on every keystroke (a pasted dump would make typing slow). */
const SCAN_MAX = 200_000;
const mark = Decoration.mark({ class: 'cm-param' });

function decorations(view: EditorView, engine: PlatformId): DecorationSet {
	const text = view.state.doc.toString();
	if (text.length > SCAN_MAX) return Decoration.none;
	return Decoration.set(findParams(text, engine).map(ref => mark.range(ref.from, ref.to)));
}

/** Marks `:name` parameters (the same ones the run asks values for), so they read as placeholders. */
export function paramHighlight(engine: PlatformId): Extension {
	return [
		ViewPlugin.fromClass(
			class {
				decorations: DecorationSet;
				constructor(view: EditorView) {
					this.decorations = decorations(view, engine);
				}
				update(update: ViewUpdate): void {
					if (update.docChanged) this.decorations = decorations(update.view, engine);
				}
			},
			{ decorations: v => v.decorations },
		),
		EditorView.baseTheme({ '.cm-param, .cm-param *': { color: 'var(--cm-special) !important', fontWeight: '500' } }),
	];
}
