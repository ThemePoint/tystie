<script setup lang="ts">
	import { appHighlighting } from '../query/highlight';
	import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { EditorView, keymap, lineNumbers, placeholder as placeholderExt } from '@codemirror/view';
	import { EditorState, Prec } from '@codemirror/state';
	import { minimalSetup } from 'codemirror';
	import { indentWithTab } from '@codemirror/commands';
	import { bracketMatching, foldGutter } from '@codemirror/language';
	import { closeBrackets } from '@codemirror/autocomplete';
	import { json } from '@codemirror/lang-json';
	import { AlignLeft, Minimize2 } from 'lucide-vue-next';
	import { compactJson, formatJson, jsonProblem } from '../data/structuredValues';
	import { usePopover } from './usePopover';
	import { shortcut } from '../../keys';

	/**
	 * JSON value editor: a code editor with checking and formatting. `cell` fills a grid cell and opens
	 * the editor in a popover; `field` sits inline (record panel). `strict` (JSON columns) refuses
	 * invalid JSON, otherwise it is only pointed out.
	 */
	const model = defineModel<string>({ required: true });
	const props = defineProps<{ variant?: 'field' | 'cell'; strict?: boolean; placeholder?: string }>();
	/** `commit`: done (⌘↩, apply, click outside); `cancel`: Escape. */
	const emit = defineEmits<{ commit: []; cancel: [] }>();
	const { t } = useI18n();

	const root = ref<HTMLElement | null>(null);
	const host = ref<HTMLElement | null>(null);
	const text = ref<string>(model.value);
	const problem = computed(() => jsonProblem(text.value));
	const blocked = computed(() => !!props.strict && !!problem.value);
	let view: EditorView | null = null;
	let changed = false;
	let initial = '';
	let resetting = false;

	function apply(): void {
		if (blocked.value) return;
		if (changed) model.value = text.value;
		emit('commit');
	}
	function cancel(): void {
		// Inline, Escape puts the text back as it was.
		if (props.variant !== 'cell') {
			resetting = true;
			setText(initial);
			resetting = false;
			changed = false;
		}
		emit('cancel');
	}
	const { pop, style, place } = usePopover(root, { width: 560, height: 360 }, () => props.variant === 'cell' && apply());

	function setText(next: string): void {
		view?.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } });
	}
	const reformat = (pretty: boolean): void => {
		if (!problem.value) setText(pretty ? formatJson(text.value) : compactJson(text.value));
		view?.focus();
	};

	const theme = EditorView.theme({
		'&': { fontSize: '12px', backgroundColor: 'var(--color-white)' },
		'&.cm-focused': { outline: 'none' },
		'.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '18px' },
		'.cm-content': { padding: '6px 0', caretColor: 'var(--color-zinc-900)' },
		'.cm-gutters': { backgroundColor: 'var(--color-zinc-50)', borderRight: '1px solid var(--color-zinc-100)', color: 'var(--color-zinc-400)' },
		'.cm-activeLine': { backgroundColor: 'transparent' },
		'.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': { backgroundColor: 'var(--cm-selection) !important' },
		'.cm-placeholder': { color: 'var(--color-zinc-300)' },
	});

	onMounted(async () => {
		if (props.variant === 'cell') place();
		await nextTick();
		if (!host.value) return;
		// Valid JSON opens formatted; only typing counts as a change.
		initial = model.value && !jsonProblem(model.value) ? formatJson(model.value) : model.value;
		text.value = initial;
		view = new EditorView({
			parent: host.value,
			state: EditorState.create({
				doc: initial,
				extensions: [
					appHighlighting,
					minimalSetup,
					props.variant === 'cell' ? [lineNumbers(), foldGutter()] : [],
					bracketMatching(),
					closeBrackets(),
					json(),
					EditorView.lineWrapping,
					theme,
					placeholderExt(props.placeholder ?? ''),
					Prec.highest(
						keymap.of([
							{ key: 'Mod-Enter', run: () => (apply(), true) },
							{ key: 'Escape', run: () => (cancel(), true) },
							{ key: 'Shift-Alt-f', run: () => (reformat(true), true) },
						]),
					),
					keymap.of([indentWithTab]),
					EditorView.updateListener.of(update => {
						if (!update.docChanged) return;
						text.value = update.state.doc.toString();
						if (resetting) return;
						changed = true;
						if (props.variant !== 'cell') model.value = text.value;
					}),
					EditorView.domEventHandlers({
						blur: () => {
							if (props.variant !== 'cell' && !blocked.value) emit('commit');
						},
					}),
				],
			}),
		});
		if (props.variant === 'cell') view.focus();
	});
	onBeforeUnmount(() => view?.destroy());
</script>

<template>
	<div ref="root" :class="variant === 'cell' ? 'absolute inset-0 z-10' : 'w-full'">
		<template v-if="variant === 'cell'">
			<div class="flex h-full items-center bg-white px-3 font-mono text-xs text-zinc-500 rounded-[5px] outline-[1.5px] -outline-offset-[1.5px] outline-zinc-800"
				><span class="truncate">{{ compactJson(text) || placeholder }}</span></div
			>
			<Teleport to="body">
				<div ref="pop" class="fixed z-[120] flex flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white text-[13px] shadow-lg" :style="style" @keydown.stop>
					<div ref="host" class="max-h-72 min-h-40 overflow-auto" />
					<div class="flex items-center gap-1 border-t border-zinc-100 px-2 py-1.5">
						<button type="button" class="tool" :title="`${t('json.format')} (${shortcut('Shift-Alt-f')})`" :disabled="!!problem" @click="reformat(true)"><AlignLeft class="size-3.5" /></button>
						<button type="button" class="tool" :title="t('json.compact')" :disabled="!!problem" @click="reformat(false)"><Minimize2 class="size-3.5" /></button>
						<span class="ml-1 min-w-0 flex-1 truncate text-xs" :class="problem ? (strict ? 'text-rose-600' : 'text-amber-600') : 'text-zinc-400'" :title="problem ?? undefined">
							{{ problem ?? t('json.valid') }}
						</span>
						<button type="button" class="h-7 rounded-md px-2.5 text-xs text-zinc-600 hover:bg-zinc-100" @click="cancel">{{ t('json.cancel') }}</button>
						<button type="button" class="h-7 rounded-md bg-zinc-900 px-2.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-40" :disabled="blocked" @click="apply"
							>{{ t('json.apply') }} <span class="ml-0.5 text-zinc-400">{{ shortcut('Mod-Enter') }}</span></button
						>
					</div>
				</div>
			</Teleport>
		</template>
		<template v-else>
			<div
				ref="host"
				class="max-h-80 min-h-16 overflow-auto rounded-md border bg-white focus-within:ring-2"
				:class="problem && strict ? 'border-rose-400 focus-within:ring-rose-500/15' : 'border-zinc-200 focus-within:border-zinc-500 focus-within:ring-zinc-900/[0.06]'"
			/>
			<div class="mt-1 flex items-center gap-1">
				<button type="button" class="tool" :title="`${t('json.format')} (${shortcut('Shift-Alt-f')})`" :disabled="!!problem" @mousedown.prevent @click="reformat(true)"><AlignLeft class="size-3.5" /></button>
				<button type="button" class="tool" :title="t('json.compact')" :disabled="!!problem" @mousedown.prevent @click="reformat(false)"><Minimize2 class="size-3.5" /></button>
				<span v-if="problem" class="min-w-0 flex-1 truncate text-[11px]" :class="strict ? 'text-rose-600' : 'text-amber-600'" :title="problem">{{ problem }}</span>
			</div>
		</template>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-6 place-items-center rounded text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-35;
	}
</style>
