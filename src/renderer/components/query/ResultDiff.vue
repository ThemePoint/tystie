<script setup lang="ts">
	import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { CellValue } from '../../../shared/ipc';
	import { compact } from '../data/cellKinds';
	import type { Diff, DiffRow } from './resultDiff';

	/**
	 * The comparison as one grid: current rows in their order, removed rows where they were. Added rows
	 * are green, removed ones red and struck through, changed cells amber with the pinned value before
	 * the new one. Only the rows in view are drawn, so 10,000 rows scroll like 50.
	 */
	/** `labels`: what rows only on one side are called (default: added / removed). */
	const props = defineProps<{ diff: Diff; onlyChanges: boolean; labels?: { added: string; removed: string; same: string } }>();
	const { t } = useI18n();

	const rows = computed<DiffRow[]>(() => (props.onlyChanges ? props.diff.rows.filter(r => r.status !== 'same') : props.diff.rows));
	const rowHeight = computed(() => (compact.value ? 24 : 32));

	// ---- virtual scrolling: a window of rows plus spacers above and below ----
	const box = ref<HTMLElement | null>(null);
	const scrollTop = ref<number>(0);
	const viewHeight = ref<number>(600);
	const OVERSCAN = 12;
	const first = computed(() => Math.max(0, Math.floor(scrollTop.value / rowHeight.value) - OVERSCAN));
	const last = computed(() => Math.min(rows.value.length, Math.ceil((scrollTop.value + viewHeight.value) / rowHeight.value) + OVERSCAN));
	const visible = computed(() => rows.value.slice(first.value, last.value));
	let observer: ResizeObserver | undefined;
	onMounted(() => {
		observer = new ResizeObserver(() => (viewHeight.value = box.value?.clientHeight ?? 600));
		if (box.value) observer.observe(box.value);
	});
	onBeforeUnmount(() => observer?.disconnect());
	watch(
		() => [props.diff, props.onlyChanges],
		() => {
			scrollTop.value = 0;
			if (box.value) box.value.scrollTop = 0;
		},
	);

	/** Fixed column widths from the first rows' values, so columns stay put while scrolling. */
	const widths = computed(() =>
		props.diff.columns.map((name, c) => {
			let longest = name.length + 2;
			for (let i = 0; i < Math.min(200, props.diff.rows.length); i++) {
				const r = props.diff.rows[i];
				const v = r.cells[c];
				const before = r.changed?.has(c) ? (r.before?.[c] ?? 'null').length + 1 : 0;
				longest = Math.max(longest, (v ?? 'null').length + before);
			}
			return Math.min(360, Math.max(72, Math.round(longest * 7.4 + 26)));
		}),
	);
	const numberWidth = computed(() => Math.max(48, String(props.diff.rows.length).length * 8 + 28));
	const tableWidth = computed(() => numberWidth.value + widths.value.reduce((a, b) => a + b, 0));

	const shown = (v: CellValue | undefined): string => (v === undefined ? '' : v === null ? 'null' : v);
	const MARK: Record<DiffRow['status'], string> = { added: '+', removed: '−', changed: '~', same: '' };
	const markTitle = (status: DiffRow['status']): string | undefined =>
		status === 'added' ? (props.labels?.added ?? t('results.diff.markAdded')) : status === 'removed' ? (props.labels?.removed ?? t('results.diff.markRemoved')) : status === 'changed' ? t('results.diff.markChanged') : undefined;
	function rowTone(row: DiffRow): string {
		if (row.status === 'added') return 'bg-emerald-50/60';
		if (row.status === 'removed') return 'bg-rose-50/70 text-zinc-400 line-through decoration-zinc-300';
		return '';
	}
	function markTone(row: DiffRow): string {
		if (row.status === 'added') return 'text-emerald-600';
		if (row.status === 'removed') return 'text-rose-500';
		if (row.status === 'changed') return 'text-amber-600';
		return 'text-zinc-300';
	}
</script>

<template>
	<div ref="box" class="h-full overflow-auto" data-selectable data-testid="result-diff" @scroll="scrollTop = ($event.target as HTMLElement).scrollTop">
		<p v-if="!rows.length" class="px-4 py-3 text-xs text-zinc-500">{{ diff.rows.length ? (labels?.same ?? t('results.diff.noChanges')) : t('results.diff.noRows') }}</p>
		<table v-else class="border-separate border-spacing-0 text-[13px]" :style="{ width: `max(${tableWidth}px, 100%)`, tableLayout: 'fixed' }">
			<colgroup>
				<col :style="{ width: `${numberWidth}px` }" />
				<col v-for="(w, c) in widths" :key="c" :style="{ width: `${w}px` }" />
				<!-- Takes the rest of a wide pane, so rows and header lines reach the edge. -->
				<col />
			</colgroup>
			<thead>
				<tr>
					<th class="sticky top-0 left-0 z-30 h-8 border-b border-zinc-200 bg-white" />
					<th v-for="(column, c) in diff.columns" :key="c" class="sticky top-0 z-20 h-8 truncate border-b border-zinc-200 bg-white px-3 text-left text-xs font-medium text-zinc-700" :title="column">
						<span :class="diff.addedColumns.has(c) ? 'text-emerald-700' : diff.removedColumns.has(c) ? 'text-rose-600 line-through' : ''">{{ column }}</span>
					</th>
					<th class="sticky top-0 z-20 h-8 border-b border-zinc-200 bg-white" />
				</tr>
			</thead>
			<tbody>
				<tr v-if="first > 0" :style="{ height: `${first * rowHeight}px` }"><td :colspan="diff.columns.length + 2" /></tr>
				<tr v-for="(row, i) in visible" :key="first + i" :style="{ height: `${rowHeight}px` }">
					<td class="sticky left-0 z-10 border-b border-zinc-900/[0.06] bg-white px-2 text-right font-mono text-[11px] tabular-nums" :class="markTone(row)" :title="markTitle(row.status)">
						<span class="mr-1.5 inline-block w-2 text-center font-sans font-medium">{{ MARK[row.status] }}</span>
						<span :class="row.status === 'same' ? 'text-zinc-300' : ''">{{ row.number }}</span>
					</td>
					<td
						v-for="(cell, c) in row.cells"
						:key="c"
						class="truncate border-b border-zinc-900/[0.06] px-3 whitespace-nowrap text-zinc-800"
						:class="[rowTone(row), row.changed?.has(c) ? 'bg-amber-50 text-amber-950' : '']"
						:title="row.changed?.has(c) ? t('results.diff.before', { value: shown(row.before?.[c]) }) : cell && cell.length > 40 ? cell : undefined"
					>
						<template v-if="row.changed?.has(c)">
							<span class="mr-1.5 text-zinc-400 line-through decoration-zinc-300" :class="row.before?.[c] === null ? 'font-mono text-[11px]' : ''">{{ shown(row.before?.[c]) }}</span>
							<span :class="cell === null ? 'font-mono text-[11px] text-zinc-400' : ''">{{ shown(cell) }}</span>
						</template>
						<span v-else-if="cell === null" class="font-mono text-[11px] text-zinc-300">null</span>
						<template v-else>{{ shown(cell) }}</template>
					</td>
					<td class="border-b border-zinc-900/[0.06]" :class="rowTone(row)" />
				</tr>
				<tr v-if="last < rows.length" :style="{ height: `${(rows.length - last) * rowHeight}px` }"><td :colspan="diff.columns.length + 2" /></tr>
			</tbody>
		</table>
	</div>
</template>
