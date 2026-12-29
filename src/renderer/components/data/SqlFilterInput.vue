<script setup lang="ts">
	import { appHighlighting } from '../query/highlight';
	import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { EditorView, keymap, placeholder as placeholderExt, tooltips } from '@codemirror/view';
	import { Compartment, EditorState, Prec, type Extension } from '@codemirror/state';
	import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
	import { autocompletion, completionKeymap, completionStatus, startCompletion } from '@codemirror/autocomplete';
	import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
	import { sql } from '@codemirror/lang-sql';
	import { editorDialect } from '../query/dialects';
	import { mongoFilterLanguage } from '../query/mongoEditor';
	import { dialectOf, isSqlPlatform } from '../../../shared/platforms';
	import type { PlatformId } from '../../../shared/platforms';
	import { completionKinds, completionTheme } from '../query/completionTheme';

	/**
	 * A one-line SQL field (the WHERE and ORDER BY of the data view) that completes the table's columns
	 * and SQL keywords, with highlighting. Enter submits unless a suggestion is open (then it takes it).
	 */
	const props = defineProps<{ modelValue: string; engine: PlatformId; columns: { name: string; type?: string }[]; placeholder?: string; label?: string }>();
	const emit = defineEmits<{ 'update:modelValue': [value: string]; submit: [] }>();

	const TABLE = 'this';

	// The columns go in as an unnamed default table, so they complete without a prefix.
	// Redis filters are glob patterns: plain text.
	const language = (): Extension => (isSqlPlatform(props.engine) ? sqlLanguage() : dialectOf(props.engine) === 'redis' ? [] : mongoFilterLanguage(() => props.columns));
	const sqlLanguage = (): ReturnType<typeof sql> =>
		sql({
			dialect: editorDialect(props.engine),
			schema: { [TABLE]: props.columns.map(c => ({ label: c.name, type: 'property', detail: c.type, boost: 1 })) },
			defaultTable: TABLE,
			upperCaseKeywords: true,
		});

	const host = ref<HTMLElement | null>(null);
	let view: EditorView | null = null;
	const languageSlot = new Compartment();

	const theme = EditorView.theme({
		// The editor is one line high and centred in the bar by its host (CodeMirror aligns lines to the top).
		'&': { width: '100%', fontSize: '12px', backgroundColor: 'transparent' },
		'&.cm-focused': { outline: 'none' },
		'.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '20px', overflowX: 'auto', overflowY: 'hidden', scrollbarWidth: 'none' },
		'.cm-content': { padding: '0', caretColor: 'var(--color-zinc-900)', color: 'var(--color-zinc-800)' },
		'.cm-line': { padding: '0' },
		'.cm-placeholder': { color: 'var(--color-zinc-300)', fontFamily: 'var(--font-sans)', verticalAlign: 'baseline' },
		'.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': { backgroundColor: 'var(--color-zinc-200) !important' },
	});

	/** Enter: take the open suggestion, else submit. */
	function submit(target: EditorView): boolean {
		if (completionStatus(target.state) === 'active') return false;
		emit('submit');
		return true;
	}

	onMounted(() => {
		view = new EditorView({
			parent: host.value!,
			state: EditorState.create({
				doc: props.modelValue,
				extensions: [
					appHighlighting,
					// One line: pasted line breaks become spaces.
					EditorState.transactionFilter.of(tr => (tr.newDoc.lines > 1 ? [tr, { changes: { from: 0, to: tr.newDoc.length, insert: tr.newDoc.sliceString(0).replace(/\r?\n/g, ' ') }, sequential: true }] : tr)),
					Prec.highest(keymap.of([{ key: 'Enter', run: submit }])),
					history(),
					autocompletion({ activateOnTyping: true }),
					completionKinds,
					completionTheme,
					keymap.of([...completionKeymap, { key: 'Mod-Space', run: startCompletion }, ...defaultKeymap, ...historyKeymap]),
					syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
					// The suggestion list lives on <body>, so the filter bar's overflow cannot clip it.
					tooltips({ parent: document.body }),
					languageSlot.of(language()),
					placeholderExt(props.placeholder ?? ''),
					EditorView.contentAttributes.of({ 'aria-label': props.label ?? '', spellcheck: 'false' }),
					theme,
					EditorView.updateListener.of(update => {
						if (update.docChanged) emit('update:modelValue', update.state.doc.toString());
					}),
				],
			}),
		});
	});

	// Outside changes (a filter set from a cell's menu, a sorted column) replace the text.
	watch(
		() => props.modelValue,
		value => {
			if (view && value !== view.state.doc.toString()) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
		},
	);
	watch(
		() => [props.engine, props.columns],
		() => view?.dispatch({ effects: languageSlot.reconfigure(language()) }),
	);
	onBeforeUnmount(() => view?.destroy());

	defineExpose({ focus: (): void => view?.focus() });
</script>

<template>
	<div ref="host" class="flex h-full min-w-0 flex-1 items-center pr-3" data-selectable />
</template>
