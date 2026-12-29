<script setup lang="ts">
	import { nextTick, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronDown, ClipboardCopy, Download, Rows3, Rows4 } from 'lucide-vue-next';
	import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu';
	import { COPY_FORMATS, copyFormat, copyFormatLabel, copyHeader, headerOptional } from './copyFormat';
	import type { QueryResult } from '../../../shared/ipc';
	import { formatCount } from '../../format';
	import { compact } from './cellKinds';
	import { MAX_ROWS, ROW_LIMITS, rowLimit } from './rowLimit';
	import { CURSOR_CHUNK_ROWS } from '../../../shared/cursors';

	const props = defineProps<{
		result: QueryResult | null;
		selection?: { rows: number; cols: number } | null;
		loading?: boolean;
		statements?: number;
		canLoadMore?: boolean;
		canContinueScan?: boolean;
		notice?: string;
		exportable?: boolean;
		limitable?: boolean;
		/** The statement's own LIMIT: shown in place of the limit menu. */
		queryLimit?: number;
		/** The result comes from an open cursor: "load more" fetches its next rows, past MAX_ROWS too. */
		unbounded?: boolean;
		/** "All" from a cursor is reading chunks (rows loaded so far); `stop` ends it. */
		streaming?: number | null;
	}>();
	const emit = defineEmits<{ more: [rows: number]; continueScan: []; export: [event: MouseEvent]; stop: [] }>();
	const { t } = useI18n();
	const { showContextMenu } = useContextMenu();
	const limitLabel = (n: number): string => (n >= MAX_ROWS ? t('data.limitAll') : formatCount(n));
	/**
	 * Rows per run and per "load more" (console, views). A higher limit on a cut-off result loads the
	 * missing rows right away; a lower one applies from the next run.
	 */
	async function limitMenu(event: MouseEvent, shown: number, truncated: boolean): Promise<void> {
		const custom = !(ROW_LIMITS as readonly number[]).includes(rowLimit.value);
		const items: ContextMenuItem[] = [
			...ROW_LIMITS.map(n => ({
				id: String(n),
				label: n >= MAX_ROWS ? (props.unbounded ? t('paging.limitAll', { n: formatCount(CURSOR_CHUNK_ROWS) }) : t('data.limitAllUpTo', { n: formatCount(MAX_ROWS) })) : formatCount(n),
				checked: n === rowLimit.value,
			})),
			{ type: 'separator' as const },
			{ id: 'custom', label: custom ? t('data.limitCustomValue', { n: formatCount(rowLimit.value) }) : t('data.limitCustom'), checked: custom },
		];
		const choice = await showContextMenu(event, items);
		if (choice === 'custom') return editCustom(shown, truncated);
		if (choice) setLimit(Number(choice), shown, truncated);
	}
	function setLimit(n: number, shown: number, truncated: boolean): void {
		rowLimit.value = n;
		if (truncated && n > shown) emit('more', n - shown);
	}
	// ---- a custom limit: typed into a small field in place of the button ----
	const editing = ref<{ shown: number; truncated: boolean } | null>(null);
	const draft = ref<string>('');
	const field = ref<HTMLInputElement | null>(null);
	function editCustom(shown: number, truncated: boolean): void {
		editing.value = { shown, truncated };
		draft.value = String(rowLimit.value);
		void nextTick(() => field.value?.select());
	}
	function applyCustom(): void {
		const at = editing.value;
		editing.value = null;
		const n = Math.floor(Number(draft.value.replace(/[.,\s]/g, '')));
		if (at && Number.isFinite(n) && n >= 1) setLimit(Math.min(n, MAX_ROWS), at.shown, at.truncated);
	}
	/** Picks what ⌘C copies, for every result grid. */
	async function copyMenu(event: MouseEvent): Promise<void> {
		const items: ContextMenuItem[] = [
			...COPY_FORMATS.map(f => ({ id: f.id, label: f.label, checked: f.id === copyFormat.value })),
			{ type: 'separator' },
			{ id: 'header', label: t('export.copyHeader'), checked: copyHeader.value || !headerOptional(copyFormat.value), enabled: headerOptional(copyFormat.value) },
		];
		const choice = await showContextMenu(event, items);
		if (choice === 'header') copyHeader.value = !copyHeader.value;
		else if (choice) copyFormat.value = choice as typeof copyFormat.value;
	}
</script>

<template>
	<footer class="flex h-8 shrink-0 items-center gap-1.5 border-t border-zinc-200 bg-white pr-1.5 pl-4 text-xs text-zinc-500 tabular-nums">
		<template v-if="loading">{{ t('data.loading') }}</template>
		<template v-else-if="result">
			<template v-if="statements && statements > 1">{{ t('query.statements', { n: statements }) }}<span class="text-zinc-300">·</span></template>
			<!-- A pager (tables) replaces the row count and "load more". -->
			<slot v-if="$slots.pager" name="pager" />
			<template v-else-if="result.columns.length === 0 && result.affected !== undefined">{{ t('query.affected', { n: formatCount(result.affected) }, result.affected) }}</template>
			<template v-else>{{ t('data.rows', { n: formatCount(result.rows.length) }, result.rows.length) }}</template>
			<span class="text-zinc-300">·</span>
			{{ result.durationMs }} ms
			<!-- Console and views: the row limit, and "load more" when the result was cut off. -->
			<template v-if="limitable && result.columns.length && !$slots.pager">
				<span class="text-zinc-300">·</span>
				<span v-if="queryLimit !== undefined" class="px-1.5 text-zinc-500" :title="t('data.limitFromQueryHint')">{{ t('data.limitFromQuery', { n: formatCount(queryLimit) }) }}</span>
				<input
					v-else-if="editing"
					ref="field"
					v-model="draft"
					inputmode="numeric"
					class="h-6 w-20 rounded border border-zinc-300 bg-white px-1.5 text-xs text-zinc-900 tabular-nums outline-none focus:border-zinc-500"
					:aria-label="t('data.limitCustom')"
					@keydown.enter.prevent="applyCustom"
					@keydown.escape.prevent="editing = null"
					@blur="applyCustom"
				/>
				<button
					v-else
					type="button"
					class="flex h-6 items-center gap-1 rounded px-1.5 text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800"
					:title="t('data.limitHint')"
					data-testid="row-limit"
					@click="limitMenu($event, result.rows.length, !!result.truncated)"
				>
					{{ t('data.limit', { n: limitLabel(rowLimit) }) }}<ChevronDown class="size-3 text-zinc-400" />
				</button>
				<template v-if="streaming !== null && streaming !== undefined">
					<span class="text-zinc-500" data-testid="streaming">{{ t('paging.streaming') }}</span>
					<button
						type="button"
						class="flex h-6 items-center rounded-md border border-zinc-200 px-2 font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-950"
						data-testid="stop-streaming"
						@click="emit('stop')"
					>
						{{ t('paging.stop') }}
					</button>
				</template>
				<button
					v-else-if="result.truncated && canLoadMore && (unbounded || result.rows.length < MAX_ROWS)"
					type="button"
					class="flex h-6 items-center rounded-md border border-zinc-200 px-2 font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-950"
					:title="unbounded ? t('paging.cursorHint') : undefined"
					data-testid="load-more"
					@click="emit('more', rowLimit)"
				>
					{{ rowLimit >= MAX_ROWS ? (unbounded ? t('paging.loadAll') : t('data.loadAll', { n: formatCount(MAX_ROWS) })) : t('data.loadMore', { n: formatCount(rowLimit) }) }}
				</button>
				<span v-else-if="result.truncated" class="text-zinc-400">{{ t('data.moreExist') }}</span>
			</template>
			<template v-else-if="result.truncated && !$slots.pager">
				<span class="text-zinc-300">·</span>
				{{ t('data.truncated', { n: formatCount(result.rows.length) }) }}
				<button v-if="canLoadMore" type="button" class="ml-1 font-medium text-zinc-700 underline decoration-zinc-300 underline-offset-2 hover:text-zinc-950" @click="emit('more', rowLimit)">{{
					t('data.loadMore', { n: formatCount(rowLimit) })
				}}</button>
			</template>
			<!-- Redis scans come a page at a time: complete, or where to go on from. -->
			<template v-if="result.cursor !== undefined && !$slots.pager">
				<span class="text-zinc-300">·</span>
				<template v-if="result.cursor === '0'">{{ t('query.scanComplete') }}</template>
				<template v-else>
					<span :title="t('query.scanCursorHint', { cursor: result.cursor })">{{ t('query.scanPartial') }}</span>
					<button v-if="canContinueScan" type="button" class="ml-1 font-medium text-zinc-700 underline decoration-zinc-300 underline-offset-2 hover:text-zinc-950" @click="emit('continueScan')">{{ t('query.scanContinue') }}</button>
				</template>
			</template>
		</template>
		<template v-if="result && selection && selection.rows * selection.cols > 1">
			<span class="text-zinc-300">·</span>
			<span class="text-zinc-700">{{ t('data.selected', { cells: formatCount(selection.rows * selection.cols), rows: formatCount(selection.rows), cols: formatCount(selection.cols) }) }}</span>
		</template>
		<span class="ml-auto truncate pl-3 text-zinc-500">{{ notice }}</span>
		<!-- Tools of the page (a console's "pin result"). -->
		<slot name="tools" />
		<!-- View setting first; copying and exporting (getting data out) together at the end. -->
		<button type="button" class="tool" :title="t(compact ? 'data.densityComfortable' : 'data.densityCompact')" @click="compact = !compact">
			<component :is="compact ? Rows3 : Rows4" class="size-3.5" />
		</button>
		<template v-if="result && result.columns.length">
			<span class="mx-1 h-4 w-px shrink-0 bg-zinc-200" />
			<button
				type="button"
				class="flex h-6 shrink-0 items-center gap-1.5 rounded pr-1.5 pl-1 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800"
				:title="t('export.copyFormat', { format: copyFormatLabel(copyFormat) })"
				@click="copyMenu"
			>
				<ClipboardCopy class="size-3.5" />
				<span class="text-[11px] leading-none font-medium text-zinc-500">{{ copyFormatLabel(copyFormat) }}</span>
				<ChevronDown class="size-3 text-zinc-300" />
			</button>
			<button v-if="exportable" type="button" class="tool" :title="t('export.title')" @click="$emit('export', $event)"><Download class="size-3.5" /></button>
		</template>
	</footer>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-6 shrink-0 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800;
	}
</style>
