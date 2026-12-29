<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChartArea, ChartBar, ChartColumnStacked, ChartLine, LayoutDashboard, Plus, TriangleAlert, X } from 'lucide-vue-next';
	import type { Connection, QueryResult } from '../../../shared/ipc';
	import type { QueryParams } from '../../../shared/sqlParams';
	import { AGGREGATES, NULL_LABEL, OTHER_KEY, SERIES_MAX, buildChart, checkMapping, columnKinds, type Aggregate, type SeriesData } from '../../../shared/boards';
	import { formatCount } from '../../format';
	import { useContextMenu } from '../../composables/useContextMenu';
	import UiSelect from '../ui/UiSelect.vue';
	import SeriesChart from '../boards/charts/SeriesChart.vue';
	import BarChart from '../boards/charts/BarChart.vue';
	import AddToViewDialog from './AddToViewDialog.vue';
	import { POINTS_MAX, QUICK_CHARTS, capPoints, chartState, chartStateFor, suggestMapping, updateChart, type QuickChartKind } from './quickChart';

	/**
	 * A console's result as a chart: the Views' line, area and bar charts on the loaded rows, with the
	 * fields picked in a bar above (suggested from the columns, kept per console), and "Add to View".
	 */
	const props = defineProps<{ connection: Connection; result: QueryResult; docId: string; sql?: string; params?: QueryParams; schema?: string; name: string }>();
	const { t, locale } = useI18n();
	const { showContextMenu } = useContextMenu();

	watch(
		() => props.result,
		result => void chartStateFor(props.docId, result),
		{ immediate: true },
	);
	const state = computed(() => chartState(props.docId));
	const chart = computed(() => state.value?.chart ?? 'line');
	const mapping = computed(() => state.value?.mapping ?? {});

	const ICONS: Record<QuickChartKind, typeof ChartLine> = { line: ChartLine, area: ChartArea, bar: ChartBar, stackedBar: ChartColumnStacked };
	function setChart(next: QuickChartKind): void {
		if (next === chart.value) return;
		updateChart(props.docId, s => {
			const aggregate = s.mapping.aggregate;
			s.chart = next;
			s.mapping = { ...suggestMapping(next, props.result), ...(aggregate ? { aggregate } : {}) };
		});
	}

	const kinds = computed(() => columnKinds(props.result));
	const numeric = computed(() => props.result.columns.filter((_c, i) => kinds.value[i] === 'number'));
	const columnOptions = computed(() => props.result.columns.map((c, i) => ({ value: c, label: c, detail: t(`boards.editor.columnKinds.${kinds.value[i]}`) })));
	const seriesOptions = computed(() => [{ value: '', label: t('queryTools.chart.none') }, ...columnOptions.value.filter(o => o.value !== mapping.value.x)]);
	const aggregateOptions = computed(() => AGGREGATES.map(a => ({ value: a, label: t(`boards.aggregates.${a}`) })));
	const field = (key: 'x' | 'series') =>
		computed<string>({
			get: () => mapping.value[key] ?? '',
			set: value =>
				updateChart(props.docId, s => {
					if (value) s.mapping[key] = value;
					else delete s.mapping[key];
					// One value column per series split (buildChart uses the first).
					if (key === 'series' && value && (s.mapping.y?.length ?? 0) > 1) s.mapping.y = s.mapping.y!.slice(0, 1);
				}),
		});
	const xModel = field('x');
	const seriesModel = field('series');
	const aggregateModel = computed<string>({
		get: () => mapping.value.aggregate ?? 'sum',
		set: value => updateChart(props.docId, s => void (s.mapping.aggregate = value as Aggregate)),
	});

	const ys = computed(() => mapping.value.y ?? []);
	const free = computed(() => numeric.value.filter(c => !ys.value.includes(c) && c !== mapping.value.x));
	const canAddY = computed(() => free.value.length > 0 && (mapping.value.series ? ys.value.length === 0 : ys.value.length < SERIES_MAX));
	async function addY(event: MouseEvent): Promise<void> {
		const choice = await showContextMenu(
			event,
			free.value.slice(0, 200).map(c => ({ id: c, label: c })),
		);
		if (choice) updateChart(props.docId, s => void (s.mapping.y = [...(s.mapping.y ?? []), choice]));
	}
	const removeY = (column: string): void =>
		updateChart(props.docId, s => {
			s.mapping.y = (s.mapping.y ?? []).filter(c => c !== column);
			if (!s.mapping.y.length) delete s.mapping.y;
		});

	// ---- drawing ----
	const issues = computed(() => (props.result.rows.length ? checkMapping(chart.value, mapping.value, props.result) : []));
	const drawn = computed<{ data: SeriesData; total: number } | null>(() => {
		if (!props.result.rows.length || issues.value.length || !numeric.value.length) return null;
		const data = buildChart(chart.value, mapping.value, props.result);
		return data.kind === 'series' ? capPoints(data, POINTS_MAX[chart.value]) : null;
	});
	const issueText = (issue: (typeof issues.value)[number]): string => t(`boards.issues.${issue.code}`, { field: t(`boards.fields.${issue.field}`), column: issue.column ?? '' });
	const seriesName = (key: string): string => (key === OTHER_KEY ? t('boards.widget.other') : key === NULL_LABEL ? t('boards.widget.nullLabel') : key);
	const notes = computed(() => {
		const out: string[] = [];
		if (props.result.truncated) out.push(t('queryTools.chart.loaded', { n: formatCount(props.result.rows.length) }));
		if (drawn.value && drawn.value.total > drawn.value.data.labels.length) out.push(t('queryTools.chart.capped', { n: formatCount(drawn.value.data.labels.length), total: formatCount(drawn.value.total) }));
		if (drawn.value?.data.folded) out.push(t('boards.widget.folded', { n: drawn.value.data.folded }, drawn.value.data.folded));
		return out;
	});

	const adding = ref<boolean>(false);
</script>

<template>
	<div class="flex h-full min-h-0 flex-col bg-white" data-testid="quick-chart">
		<div class="quick-bar flex h-9 shrink-0 items-center gap-2 overflow-x-auto border-b border-zinc-200 px-3 text-xs [scrollbar-width:none]">
			<div class="flex shrink-0 items-center gap-0.5" role="radiogroup" :aria-label="t('queryTools.chart.type')">
				<button v-for="kind in QUICK_CHARTS" :key="kind" type="button" role="radio" class="kind" :aria-checked="chart === kind" :title="t(`boards.charts.${kind}`)" :aria-label="t(`boards.charts.${kind}`)" @click="setChart(kind)">
					<component :is="ICONS[kind]" class="size-3.5" />
				</button>
			</div>
			<span class="h-4 w-px shrink-0 bg-zinc-200" />
			<span class="shrink-0 text-zinc-400">{{ t('queryTools.chart.x') }}</span>
			<UiSelect v-model="xModel" variant="quiet" searchable :options="columnOptions" :label="t('boards.fields.x')" :placeholder="t('queryTools.chart.none')" />
			<span class="h-4 w-px shrink-0 bg-zinc-200" />
			<span class="shrink-0 text-zinc-400">{{ t('queryTools.chart.y') }}</span>
			<span v-for="column in ys" :key="column" class="chip">
				<span class="max-w-40 truncate">{{ column }}</span>
				<button type="button" class="grid size-4 place-items-center rounded text-zinc-400 hover:bg-zinc-200 hover:text-zinc-800" :title="t('queryTools.chart.removeY', { column })" @click="removeY(column)"><X class="size-3" /></button>
			</span>
			<button v-if="canAddY" type="button" class="add" :title="t('queryTools.chart.addY')" :aria-label="t('queryTools.chart.addY')" @click="addY"><Plus class="size-3.5" /></button>
			<span class="h-4 w-px shrink-0 bg-zinc-200" />
			<span class="shrink-0 text-zinc-400">{{ t('queryTools.chart.series') }}</span>
			<UiSelect v-model="seriesModel" variant="quiet" searchable :options="seriesOptions" :label="t('queryTools.chart.series')" />
			<span class="h-4 w-px shrink-0 bg-zinc-200" />
			<UiSelect v-model="aggregateModel" variant="quiet" :options="aggregateOptions" :label="t('queryTools.chart.aggregate')" />
			<span class="ml-auto" />
			<button type="button" class="flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2 font-medium text-zinc-700 hover:bg-zinc-50" data-testid="add-to-view" @click="adding = true">
				<LayoutDashboard class="size-3.5 text-zinc-400" />{{ t('queryTools.chart.addToView') }}
			</button>
		</div>

		<div class="flex min-h-0 flex-1 flex-col px-4 pt-3 pb-2">
			<p v-if="!result.rows.length" class="grid flex-1 place-items-center text-xs text-zinc-400">{{ t('queryTools.chart.noRows') }}</p>
			<p v-else-if="!numeric.length" class="grid flex-1 place-items-center text-xs text-zinc-400">{{ t('queryTools.chart.noNumbers') }}</p>
			<div v-else-if="issues.length" class="flex flex-1 flex-col items-center justify-center gap-1 text-xs text-zinc-500">
				<p class="flex items-center gap-1.5 font-medium text-zinc-700"><TriangleAlert class="size-3.5 shrink-0" />{{ t('boards.widget.mappingTitle') }}</p>
				<p v-for="(issue, i) in issues" :key="i">{{ issueText(issue) }}</p>
			</div>
			<div v-else-if="drawn" class="min-h-0 flex-1">
				<SeriesChart v-if="chart === 'line' || chart === 'area'" :data="drawn.data" :locale="locale" :area="chart === 'area'" :name="seriesName" />
				<BarChart v-else :data="drawn.data" :locale="locale" :stacked="chart === 'stackedBar'" :name="seriesName" />
			</div>
			<p v-if="notes.length" class="mt-1 shrink-0 truncate text-[11px] text-zinc-400">{{ notes.join(' · ') }}</p>
		</div>

		<AddToViewDialog v-if="adding && state" :connection="connection" :sql="sql ?? ''" :schema="schema" :params="params" :chart="chart" :mapping="mapping" :name="name" @close="adding = false" />
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.kind {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900;
	}
	.kind[aria-checked='true'] {
		@apply bg-zinc-900 text-white hover:bg-zinc-900 hover:text-white;
	}
	.chip {
		@apply inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-white pr-0.5 pl-2 font-mono text-[11px] text-zinc-700;
	}
	.add {
		@apply grid size-6 shrink-0 place-items-center rounded-md border border-dashed border-zinc-300 text-zinc-400 transition-colors hover:border-zinc-400 hover:text-zinc-800;
	}
</style>
