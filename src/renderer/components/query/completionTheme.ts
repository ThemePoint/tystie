import { EditorView } from '@codemirror/view';
import { autocompletion } from '@codemirror/autocomplete';

/**
 * Code completion styled like the app's own lists (UiSelect): a rounded panel with padding, rounded
 * rows, the typed part in bold instead of underlined, the column type muted on the right. Columns are
 * set in the editor's monospace; keywords are muted, so names stand out.
 */
export const completionTheme = EditorView.theme({
	'.cm-tooltip.cm-tooltip-autocomplete': {
		border: '1px solid var(--color-zinc-200)',
		borderRadius: '12px',
		backgroundColor: 'var(--color-white)',
		boxShadow: '0 10px 30px -10px rgb(0 0 0 / 0.18), 0 2px 6px -2px rgb(0 0 0 / 0.06)',
		padding: '4px',
		overflow: 'hidden',
	},
	'.cm-tooltip.cm-tooltip-autocomplete > ul': {
		fontFamily: 'var(--font-mono)',
		fontSize: '12px',
		maxHeight: '15rem',
		minWidth: '14rem',
		scrollbarWidth: 'thin',
	},
	'.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
		display: 'flex',
		alignItems: 'center',
		gap: '12px',
		height: '28px',
		padding: '0 10px !important',
		borderRadius: '8px',
		color: 'var(--color-zinc-700)',
		lineHeight: '28px',
	},
	'.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: 'var(--color-zinc-100)', color: 'var(--color-zinc-900)' },
	'.cm-tooltip.cm-tooltip-autocomplete > ul > li.cm-kind-keyword': { color: 'var(--color-zinc-500)' },
	'.cm-tooltip.cm-tooltip-autocomplete > ul > li.cm-kind-keyword[aria-selected]': { color: 'var(--color-zinc-900)' },
	'.cm-completionLabel': { flex: '1', overflow: 'hidden', textOverflow: 'ellipsis' },
	'.cm-completionMatchedText': { textDecoration: 'none', fontWeight: '600', color: 'var(--color-zinc-900)' },
	'.cm-completionDetail': { marginLeft: 'auto', fontStyle: 'normal', fontFamily: 'var(--font-sans)', fontSize: '11px', color: 'var(--color-zinc-400)' },
	'.cm-completionInfo': { border: '1px solid var(--color-zinc-200)', borderRadius: '10px', backgroundColor: 'var(--color-white)', padding: '6px 10px', fontSize: '12px', color: 'var(--color-zinc-600)' },
});

/** Marks each row with its kind (keyword, property = column, type, …) for the styles above. */
export const completionKinds = autocompletion({ icons: false, optionClass: option => (option.type ? `cm-kind-${option.type.split(' ')[0]}` : '') });
