<script setup lang="ts">
	import { appHighlighting } from '../query/highlight';
	import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { EditorView } from '@codemirror/view';
	import { javascript } from '@codemirror/lang-javascript';
	import { EditorState, type Extension } from '@codemirror/state';
	import { basicSetup } from 'codemirror';
	import { json } from '@codemirror/lang-json';
	import { sql } from '@codemirror/lang-sql';
	import { editorDialect } from '../query/dialects';
	import type { PlatformId } from '../../../shared/platforms';

	/**
	 * Read-only code (JSON rows, a CREATE statement): highlighted, with line numbers, folding and ⌘F
	 * search; text can be selected and copied, not changed (unless `editable`).
	 */
	/** `fit`: as high as the text (up to `maxHeight` px, then it scrolls), without line numbers: for short values in a panel. */
	/** `editable`: the text can be changed (the table's text view), every change comes back as `update:text`. */
	/** `extension`: highlighting of another language for `text` (the file tab). `wrap`: long lines wrap (default) or scroll. */
	const props = defineProps<{ text: string; language: 'json' | 'sql' | 'javascript' | 'text'; engine?: PlatformId; fit?: boolean; maxHeight?: number; editable?: boolean; extension?: Extension; wrap?: boolean }>();
	const emit = defineEmits<{ 'update:text': [text: string] }>();

	const host = ref<HTMLElement | null>(null);
	let view: EditorView | null = null;

	const theme = EditorView.theme({
		'&': { height: '100%', fontSize: '12px', backgroundColor: 'var(--color-white)' },
		'&.cm-focused': { outline: 'none' },
		'.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '19px' },
		'.cm-content': { padding: '10px 0' },
		'.cm-gutters': { backgroundColor: 'var(--color-zinc-50)', borderRight: '1px solid var(--color-zinc-100)', color: 'var(--color-zinc-400)' },
		'.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 14px', minWidth: '44px' },
		'.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'transparent' },
		'.cm-foldGutter .cm-gutterElement': { padding: '0 4px', color: 'var(--color-zinc-400)' },
		'.cm-foldPlaceholder': { backgroundColor: 'var(--color-zinc-100)', border: 'none', color: 'var(--color-zinc-500)', borderRadius: '4px', padding: '0 4px' },
		'.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': { backgroundColor: 'var(--color-zinc-200) !important' },
		'.cm-panels': { backgroundColor: 'var(--color-zinc-50)', borderColor: 'var(--color-zinc-200)' },
	});

	const language = (): Extension => (props.language === 'json' ? json() : props.language === 'sql' ? sql({ dialect: editorDialect(props.engine) }) : props.language === 'javascript' ? javascript() : (props.extension ?? []));
	const fitTheme = (): Extension =>
		props.fit
			? EditorView.theme({
					'&': { height: 'auto', maxHeight: `${props.maxHeight ?? 320}px` },
					'.cm-scroller': { overflow: 'auto' },
					'.cm-gutters': { display: 'none' },
					'.cm-content': { padding: '8px 12px' },
				})
			: [];
	const changes = (): Extension =>
		props.editable
			? EditorView.updateListener.of(update => {
					if (update.docChanged) emit('update:text', update.state.doc.toString());
				})
			: [];
	const state = (): EditorState =>
		EditorState.create({ doc: props.text, extensions: [basicSetup, appHighlighting, EditorState.readOnly.of(!props.editable), changes(), language(), theme, fitTheme(), props.wrap === false ? [] : EditorView.lineWrapping] });

	onMounted(() => (view = new EditorView({ parent: host.value!, state: state() })));
	// New text (another page, new rows): a fresh document, scrolled to the top.
	// Typed text that comes back as `text` stays as it is (cursor, undo).
	watch(
		() => [props.text, props.language, props.engine, props.editable, props.extension, props.wrap],
		() => {
			if (view && props.editable && props.text === view.state.doc.toString()) return;
			view?.setState(state());
		},
	);
	onBeforeUnmount(() => view?.destroy());
</script>

<template>
	<div ref="host" :class="fit ? 'overflow-hidden' : 'h-full min-h-0 overflow-hidden'" data-selectable />
</template>
