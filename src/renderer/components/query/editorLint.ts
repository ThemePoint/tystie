import { ref, watch } from 'vue';
import { EditorView } from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import { linter, lintGutter, type Diagnostic } from '@codemirror/lint';
import { lintable, lintSql, type LintCatalog } from '../../../shared/sqlLint';
import type { PlatformId } from '../../../shared/platforms';
import i18n from '../../i18n';

const KEY = 'tystie.editorLint';
/** Whether the SQL editor marks risky statements while typing (Settings › General); kept for the next session. */
export const editorLintEnabled = ref<boolean>(localStorage.getItem(KEY) !== '0');
watch(editorLintEnabled, value => localStorage.setItem(KEY, value ? '1' : '0'));

// Quiet marks: a thin line under the words (no wave) and a small dot in the gutter instead of the stock triangle.
const theme = EditorView.theme({
	'& .cm-lintRange-warning': {
		backgroundImage: 'none',
		textDecoration: 'underline solid color-mix(in oklab, var(--color-amber-500, #f59e0b) 70%, transparent)',
		textDecorationThickness: '1px',
		textDecorationSkipInk: 'none',
		textUnderlineOffset: '4px',
	},
	'& .cm-lintRange-info': {
		backgroundImage: 'none',
		textDecoration: 'underline dotted color-mix(in oklab, var(--color-sky-500, #0ea5e9) 70%, transparent)',
		textDecorationThickness: '1px',
		textDecorationSkipInk: 'none',
		textUnderlineOffset: '4px',
	},
	'& .cm-gutter-lint .cm-lint-marker': { content: 'normal', width: '6px', height: '6px', borderRadius: '50%', margin: '7px auto 0', display: 'block' },
	'& .cm-gutter-lint .cm-lint-marker-warning': { backgroundColor: 'var(--color-amber-500, #f59e0b)' },
	'& .cm-gutter-lint .cm-lint-marker-info': { backgroundColor: 'var(--color-sky-500, #0ea5e9)' },
	// The message on hover: the app's own tooltip look (rounded white panel), a small colored dot instead of a side bar.
	'& .cm-tooltip.cm-tooltip-lint': {
		padding: '4px',
		maxWidth: '28rem',
		border: '1px solid var(--color-zinc-200)',
		borderRadius: '10px',
		backgroundColor: 'var(--color-white)',
		boxShadow: '0 10px 30px -10px rgb(0 0 0 / 0.18), 0 2px 6px -2px rgb(0 0 0 / 0.06)',
		fontFamily: 'var(--font-sans)',
		fontSize: '12px',
	},
	'& .cm-diagnostic': { display: 'flex', alignItems: 'baseline', gap: '8px', padding: '5px 8px', border: 'none', borderRadius: '6px', color: 'var(--color-zinc-700)', lineHeight: '18px' },
	'& .cm-diagnostic::before': { content: '""', flexShrink: '0', width: '6px', height: '6px', borderRadius: '50%', transform: 'translateY(-1px)' },
	'& .cm-diagnostic-warning::before': { backgroundColor: 'var(--color-amber-500, #f59e0b)' },
	'& .cm-diagnostic-info::before': { backgroundColor: 'var(--color-sky-500, #0ea5e9)' },
	'& .cm-diagnosticAction': {
		marginLeft: 'auto',
		border: '1px solid var(--color-zinc-200)',
		borderRadius: '6px',
		backgroundColor: 'var(--color-white)',
		color: 'var(--color-zinc-700)',
		padding: '0 6px',
		fontSize: '11px',
		fontWeight: '500',
		lineHeight: '18px',
	},
	'& .cm-diagnosticAction:hover': { backgroundColor: 'var(--color-zinc-100)', color: 'var(--color-zinc-900)' },
	'& .cm-gutter-lint': { width: '12px' },
	'& .cm-gutter-lint .cm-gutterElement': { padding: '0 3px' },
});

/**
 * Warnings while typing (UPDATE without WHERE, = NULL, …; see shared/sqlLint): underlined, with a marker
 * in the gutter and the message on hover. `catalog`: the connection's tables, when known, for names
 * that do not exist. Nothing for platforms without SQL.
 */
export function editorLint(engine: PlatformId, catalog: () => LintCatalog | undefined): Extension {
	if (!lintable(engine)) return [];
	const { t } = i18n.global;
	const source = (view: EditorView): Diagnostic[] =>
		lintSql(view.state.doc.toString(), engine, catalog()).map(issue => ({
			from: issue.from,
			to: issue.to,
			severity: issue.severity,
			message: t(`editorLint.${issue.code}`, issue.params ?? {}),
			...(issue.fix !== undefined
				? {
						actions: [
							{
								name: t('editorLint.fixEqNull', { fix: issue.fix!.trim() }),
								apply: (target: EditorView, from: number, to: number): void => target.dispatch({ changes: { from, to, insert: issue.fix! } }),
							},
						],
					}
				: {}),
		}));
	return [linter(source, { delay: 500 }), lintGutter(), theme];
}
