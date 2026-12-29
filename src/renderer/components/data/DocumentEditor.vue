<script setup lang="ts">
	import { appHighlighting } from '../query/highlight';
	import { onBeforeUnmount, onMounted, ref } from 'vue';
	import { EditorView, keymap, lineNumbers } from '@codemirror/view';
	import { EditorState, Prec } from '@codemirror/state';
	import { minimalSetup } from 'codemirror';
	import { indentWithTab } from '@codemirror/commands';
	import { bracketMatching, foldGutter } from '@codemirror/language';
	import { closeBrackets } from '@codemirror/autocomplete';
	import { javascript } from '@codemirror/lang-javascript';

	/** A document in mongosh syntax (`ObjectId('…')`, `ISODate('…')`, comments allowed); ⌘↩ saves, Escape cancels. */
	const model = defineModel<string>({ required: true });
	const emit = defineEmits<{ save: []; cancel: [] }>();

	const host = ref<HTMLElement | null>(null);
	let view: EditorView | null = null;

	const theme = EditorView.theme({
		'&': { fontSize: '12px', backgroundColor: 'var(--color-white)', maxHeight: '60vh' },
		'&.cm-focused': { outline: 'none' },
		'.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '18px', overflow: 'auto' },
		'.cm-content': { padding: '8px 0', caretColor: 'var(--color-zinc-900)' },
		'.cm-gutters': { backgroundColor: 'var(--color-zinc-50)', borderRight: '1px solid var(--color-zinc-100)', color: 'var(--color-zinc-400)' },
		'.cm-activeLine': { backgroundColor: 'transparent' },
		'.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': { backgroundColor: 'var(--cm-selection) !important' },
	});

	onMounted(() => {
		if (!host.value) return;
		view = new EditorView({
			parent: host.value,
			state: EditorState.create({
				doc: model.value,
				extensions: [
					appHighlighting,
					minimalSetup,
					lineNumbers(),
					foldGutter(),
					bracketMatching(),
					closeBrackets(),
					javascript(),
					theme,
					Prec.highest(
						keymap.of([
							{ key: 'Mod-Enter', run: () => (emit('save'), true) },
							{ key: 'Escape', run: () => (emit('cancel'), true) },
						]),
					),
					keymap.of([indentWithTab]),
					EditorView.updateListener.of(update => {
						if (update.docChanged) model.value = update.state.doc.toString();
					}),
				],
			}),
		});
		view.focus();
	});
	onBeforeUnmount(() => view?.destroy());
</script>

<template>
	<div ref="host" class="overflow-hidden rounded-md border border-zinc-300" />
</template>
