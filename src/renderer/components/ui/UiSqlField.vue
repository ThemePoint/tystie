<script setup lang="ts">
	import { appHighlighting } from '../query/highlight';
	import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { EditorView, keymap, lineNumbers, placeholder as placeholderExt } from '@codemirror/view';
	import { Compartment, EditorState } from '@codemirror/state';
	import { minimalSetup } from 'codemirror';
	import { indentWithTab } from '@codemirror/commands';
	import { bracketMatching } from '@codemirror/language';
	import { closeBrackets } from '@codemirror/autocomplete';
	import { sql } from '@codemirror/lang-sql';
	import { editorDialect } from '../query/dialects';
	import type { PlatformId } from '../../../shared/platforms';

	/**
	 * A small SQL code field (trigger and function bodies): highlighted for the platform, with line
	 * numbers, Tab indents. Nothing runs from here, the text only goes into the model.
	 */
	const model = defineModel<string>({ required: true });
	const props = defineProps<{ engine?: PlatformId; placeholder?: string; disabled?: boolean; label?: string }>();

	const host = ref<HTMLElement | null>(null);
	let view: EditorView | null = null;
	const editable = new Compartment();

	const theme = EditorView.theme({
		'&': { fontSize: '12px', backgroundColor: 'var(--color-white)' },
		'&.cm-focused': { outline: 'none' },
		'.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '18px', minHeight: '72px' },
		'.cm-content': { padding: '6px 0', caretColor: 'var(--color-zinc-900)' },
		'.cm-gutters': { backgroundColor: 'var(--color-zinc-50)', borderRight: '1px solid var(--color-zinc-100)', color: 'var(--color-zinc-400)' },
		'.cm-lineNumbers .cm-gutterElement': { padding: '0 6px 0 10px', minWidth: '32px' },
		'.cm-activeLine': { backgroundColor: 'transparent' },
		'.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': { backgroundColor: 'var(--cm-selection) !important' },
		'.cm-placeholder': { color: 'var(--color-zinc-300)' },
	});
	const editableState = (): ReturnType<typeof EditorView.editable.of>[] => [EditorView.editable.of(!props.disabled), EditorState.readOnly.of(!!props.disabled)];

	onMounted(() => {
		view = new EditorView({
			parent: host.value!,
			state: EditorState.create({
				doc: model.value,
				extensions: [
					appHighlighting,
					minimalSetup,
					lineNumbers(),
					bracketMatching(),
					closeBrackets(),
					sql({ dialect: editorDialect(props.engine) }),
					theme,
					placeholderExt(props.placeholder ?? ''),
					keymap.of([indentWithTab]),
					editable.of(editableState()),
					EditorView.contentAttributes.of(props.label ? { 'aria-label': props.label } : {}),
					EditorView.updateListener.of(update => {
						if (update.docChanged) model.value = update.state.doc.toString();
					}),
				],
			}),
		});
	});
	// Text set from outside (a template, a reload): the document follows.
	watch(model, value => {
		if (view && value !== view.state.doc.toString()) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
	});
	watch(
		() => props.disabled,
		() => view?.dispatch({ effects: editable.reconfigure(editableState()) }),
	);
	onBeforeUnmount(() => view?.destroy());
</script>

<template>
	<div ref="host" class="max-h-80 min-h-[74px] overflow-auto rounded-md border border-zinc-200 bg-white focus-within:border-zinc-500 focus-within:ring-2 focus-within:ring-zinc-900/[0.06]" />
</template>
