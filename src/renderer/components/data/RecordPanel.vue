<script setup lang="ts">
	/** A `|` in a template cast reads as a Vue 2 filter to the linter. */
	type DateMode = 'date' | 'time' | 'datetime';
	import { useEscapeClose } from '../../composables/useEscapeClose';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { computed, reactive, watch, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronDown, ChevronUp, KeyRound, Link2, X } from 'lucide-vue-next';
	import type { CellValue } from '../../../shared/ipc';
	import type { GridRow } from './useTableEdits';
	import { kindOf, prettyJson, type ColumnMeta } from './cellKinds';
	import { editorFor, type Editor, type NumberSpec } from './cellEditors';
	import UiSelect from '../ui/UiSelect.vue';
	import UiDateTimeInput from '../ui/UiDateTimeInput.vue';
	import UiNumberInput from '../ui/UiNumberInput.vue';
	import UiJsonEditor from '../ui/UiJsonEditor.vue';
	import UiArrayEditor from '../ui/UiArrayEditor.vue';
	import ValueDecoder from './ValueDecoder.vue';
	import VectorValue from './VectorValue.vue';
	import { decodable } from './valueFormats';

	/** One row as a form: a field per column, editable where the grid would be. */
	const props = defineProps<{
		columns: string[];
		row: GridRow;
		/** Position shown in the header ("Zeile 3 von 120"). */
		index: number;
		total: number;
		meta?: (ColumnMeta | undefined)[];
		editable?: boolean;
		readOnlyColumns?: Set<number>;
	}>();
	const emit = defineEmits<{ edit: [col: number, value: CellValue]; move: [step: number]; close: [] }>();
	const { t } = useI18n();

	const kinds = computed(() => props.columns.map((_c, i) => kindOf([props.row.cells[i] ?? null], props.meta?.[i])));
	const canEdit = (col: number): boolean => !!props.editable && !props.readOnlyColumns?.has(col) && props.row.state !== 'deleted';
	const shownValue = (col: number): string => {
		const value = props.row.cells[col];
		if (value === null || value === undefined) return '';
		return kinds.value[col] === 'json' ? prettyJson(value) : value;
	};
	function commit(col: number, event: Event): void {
		const value = (event.target as HTMLTextAreaElement).value;
		const current = props.row.cells[col];
		if (value === shownValue(col)) return;
		// Formatted JSON that was not changed in substance stays as it was.
		if (kinds.value[col] === 'json' && current && prettyJson(value) === prettyJson(current)) return;
		emit('edit', col, value);
	}
	/** Value list, picker or text per field — the same choice the grid makes. */
	const editors = computed(() => props.columns.map((_c, i) => editorFor(props.meta?.[i], kinds.value[i], props.row.cells[i] ?? '')));
	/** Typed but not yet committed values of date and number fields; dropped when another row is shown. */
	const drafts = reactive<Record<number, string>>({});
	watch(
		() => props.row.key,
		() => Object.keys(drafts).forEach(k => delete drafts[Number(k)]),
	);
	const specOf = (col: number): NumberSpec => {
		const editor = editors.value[col];
		return editor.kind === 'number' ? editor.spec : { integer: false };
	};
	const draftOf = (col: number): string => drafts[col] ?? props.row.cells[col] ?? '';
	function commitDraft(col: number): void {
		if (drafts[col] === undefined) return;
		commitValue(col, drafts[col]);
		delete drafts[col];
	}
	function commitValue(col: number, value: string): void {
		const current = props.row.cells[col];
		if (value === (current ?? '') && current !== null && current !== undefined) return;
		if (value === '' && (current === null || current === undefined)) return;
		emit('edit', col, value);
	}
	const rowsFor = (col: number): number => (kinds.value[col] === 'vector' ? 2 : Math.min(12, Math.max(1, shownValue(col).split('\n').length)));
	const panel = ref<HTMLElement | null>(null);
	/** Width: dragged at the left edge, limited by the space the table and panel share. */
	const area = computed(() => panel.value?.parentElement ?? null);
	const panelSize = useSidePanel('record', area, 352);
	useEscapeClose(panel, () => emit('close'));
</script>

<template>
	<aside ref="panel" class="relative flex h-full shrink-0 flex-col border-l border-zinc-200 bg-white" :style="{ width: `${panelSize.width.value}px` }">
		<div class="panel-edge" role="separator" aria-orientation="vertical" :title="t('data.record.resize')" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
		<header class="flex h-10 shrink-0 items-center gap-1 border-b border-zinc-200 pr-1.5 pl-4">
			<span class="text-xs font-medium text-zinc-700">{{ t('data.record.title') }}</span>
			<span class="text-xs text-zinc-400 tabular-nums">{{ t('data.record.position', { n: index + 1, total }) }}</span>
			<span class="ml-auto" />
			<button type="button" class="tool" :disabled="index === 0" :title="t('data.record.previous')" @click="emit('move', -1)"><ChevronUp class="size-4" /></button>
			<button type="button" class="tool" :disabled="index >= total - 1" :title="t('data.record.next')" @click="emit('move', 1)"><ChevronDown class="size-4" /></button>
			<button type="button" class="tool" :title="t('data.record.close')" @click="emit('close')"><X class="size-4" /></button>
		</header>
		<div class="min-h-0 flex-1 overflow-y-auto px-4 py-3" data-selectable>
			<div v-for="(column, c) in columns" :key="c" class="mb-3 block">
				<span class="mb-1 flex items-center gap-1.5">
					<KeyRound v-if="meta?.[c]?.pk" class="size-3 text-amber-500" />
					<Link2 v-else-if="meta?.[c]?.fk" class="size-3 text-zinc-400" />
					<span class="truncate text-xs font-medium text-zinc-700">{{ column }}</span>
					<span v-if="meta?.[c]?.type" class="truncate font-mono text-[11px] text-zinc-400">{{ meta[c]!.type }}</span>
					<span v-if="row.modified?.has(c)" class="ml-auto size-1.5 shrink-0 rounded-full bg-amber-500" :title="t('data.record.modified')" />
				</span>
				<UiSelect
					v-if="editors[c].kind === 'select' && canEdit(c)"
					:model-value="row.cells[c] ?? ''"
					variant="field"
					:label="column"
					:placeholder="row.cells[c] === null ? 'null' : row.cells[c] === undefined ? t('data.default') : ''"
					:options="(editors[c] as { options: string[] }).options.map(o => ({ value: o, label: o }))"
					@update:model-value="(v: string) => commitValue(c, v)"
				/>
				<UiDateTimeInput
					v-else-if="(editors[c].kind === 'date' || editors[c].kind === 'time' || editors[c].kind === 'datetime') && canEdit(c)"
					:model-value="draftOf(c)"
					variant="field"
					:mode="editors[c].kind as DateMode"
					:placeholder="row.cells[c] === null ? 'null' : undefined"
					@update:model-value="(v: string) => (drafts[c] = v)"
					@commit="commitDraft(c)"
					@cancel="delete drafts[c]"
					@keydown="(e: KeyboardEvent) => e.key === 'Tab' && commitDraft(c)"
				/>
				<UiNumberInput
					v-else-if="editors[c].kind === 'number' && canEdit(c)"
					:model-value="draftOf(c)"
					variant="field"
					:spec="specOf(c)"
					:placeholder="row.cells[c] === null ? 'null' : row.cells[c] === undefined ? t('data.default') : ''"
					@update:model-value="(v: string) => (drafts[c] = v)"
					@commit="commitDraft(c)"
					@cancel="delete drafts[c]"
					@keydown="(e: KeyboardEvent) => e.key === 'Enter' && commitDraft(c)"
				/>
				<UiJsonEditor
					v-else-if="editors[c].kind === 'json' && canEdit(c)"
					:key="`${row.key}:${c}:${row.cells[c]}`"
					:model-value="draftOf(c)"
					variant="field"
					:strict="(editors[c] as { strict: boolean }).strict"
					:placeholder="row.cells[c] === null ? 'null' : ''"
					@update:model-value="(v: string) => (drafts[c] = v)"
					@commit="commitDraft(c)"
					@cancel="delete drafts[c]"
				/>
				<UiArrayEditor
					v-else-if="editors[c].kind === 'array' && canEdit(c)"
					:key="`${row.key}:${c}:${row.cells[c]}`"
					:model-value="draftOf(c)"
					variant="field"
					:item="(editors[c] as { item: Editor }).item"
					:placeholder="row.cells[c] === null ? 'null' : ''"
					@update:model-value="(v: string) => (drafts[c] = v)"
					@commit="commitDraft(c)"
					@cancel="delete drafts[c]"
				/>
				<textarea
					v-else
					:key="`${row.key}:${c}:${row.cells[c]}`"
					:value="shownValue(c)"
					:readonly="!canEdit(c)"
					:placeholder="row.cells[c] === null ? 'null' : row.cells[c] === undefined ? t('data.default') : ''"
					:rows="rowsFor(c)"
					spellcheck="false"
					class="block w-full resize-y rounded-md border border-zinc-200 px-2.5 py-1.5 text-[13px] text-zinc-800 outline-none placeholder:font-mono placeholder:text-xs placeholder:text-zinc-300 read-only:bg-zinc-50 read-only:text-zinc-600 focus:border-zinc-500 focus:ring-2 focus:ring-zinc-900/[0.06]"
					:class="kinds[c] === 'text' ? '' : 'font-mono text-xs'"
					@change="commit(c, $event)"
				/>
				<!-- Serialized or binary content (MessagePack, PHP, Java, pickle, gzip …), readable below the stored value. -->
				<VectorValue v-if="kinds[c] === 'vector' && row.cells[c]" :value="row.cells[c]!" />
				<ValueDecoder v-else-if="decodable(row.cells[c])" :key="`${row.key}:${c}`" :value="row.cells[c]!" :editable="canEdit(c)" @save="emit('edit', c, $event)" />
			</div>
			<!-- Below the fields: what points at this row (TableDataPage). -->
			<slot />
		</div>
	</aside>
</template>

<style scoped>
	@reference '../../style.css';

	.panel-edge {
		@apply absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-zinc-300/50 active:bg-zinc-400/50;
	}
	.field-box {
		@apply block w-full rounded-md border border-zinc-200 bg-white px-2.5 text-zinc-800 outline-none focus:border-zinc-500 focus:ring-2 focus:ring-zinc-900/[0.06];
	}
	.tool {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
</style>
