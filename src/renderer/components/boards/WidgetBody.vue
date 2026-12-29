<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { LoaderCircle, TriangleAlert } from 'lucide-vue-next';
	import { buildChart, checkMapping, NULL_LABEL, OTHER_KEY, WIDGET_ROWS_MAX, type BoardWidget, type ChartData, type TableData } from '../../../shared/boards';
	import { useExplorer } from '../../composables/useExplorer';
	import KpiTile from './charts/KpiTile.vue';
	import SeriesChart from './charts/SeriesChart.vue';
	import BarChart from './charts/BarChart.vue';
	import DataTable from './charts/DataTable.vue';
	import type { WidgetRun } from './widgetRun';

	/**
	 * A widget's content in every state: loading, the result drawn by its chart (or as a table),
	 * empty, a mapping that does not fit the result, an error in place, or a connection to connect.
	 * Used by the board and by the editor's preview.
	 */
	const props = defineProps<{ widget: BoardWidget; run: WidgetRun; tableView?: boolean }>();
	const { t, locale } = useI18n();
	const { connect } = useExplorer();

	const result = computed(() => props.run.result);
	const issues = computed(() => (result.value && result.value.rows.length ? checkMapping(props.widget.chart, props.widget.mapping, result.value) : []));
	const data = computed<ChartData | null>(() => (result.value && !issues.value.length ? buildChart(props.widget.chart, props.widget.mapping, result.value) : null));
	/** The same rows as a table: the chart's accessible twin. */
	const table = computed<TableData | null>(() => (result.value ? (buildChart('table', props.widget.chart === 'table' ? props.widget.mapping : {}, result.value) as TableData) : null));
	const seriesName = (key: string): string => (key === OTHER_KEY ? t('boards.widget.other') : key === NULL_LABEL ? t('boards.widget.nullLabel') : key);
	const issueText = (issue: (typeof issues.value)[number]): string => t(`boards.issues.${issue.code}`, { field: t(`boards.fields.${issue.field}`), column: issue.column ?? '' });
	const loading = computed(() => props.run.status === 'loading');
</script>

<template>
	<div class="relative flex h-full min-h-0 flex-col">
		<div v-if="run.status === 'error'" class="flex min-h-0 flex-1 items-start gap-2 overflow-auto rounded-md bg-danger-soft px-2.5 py-2 text-xs text-danger" data-selectable>
			<TriangleAlert class="mt-0.5 size-3.5 shrink-0" />
			<p class="font-mono break-words whitespace-pre-wrap">{{ run.error }}</p>
		</div>
		<div v-else-if="run.status === 'unresolved'" class="grid flex-1 place-items-center text-center text-xs text-zinc-400">{{ run.error }}</div>
		<div v-else-if="run.status === 'notConnected' && !result" class="flex flex-1 flex-col items-center justify-center gap-1.5 text-center text-xs text-zinc-400">
			{{ t('boards.widget.notConnected', { connection: run.connection?.name ?? '' }) }}
			<button type="button" class="font-medium text-zinc-700 underline underline-offset-2" @click="run.connection && connect(run.connection.id)">{{ t('boards.widget.connect') }}</button>
		</div>
		<div v-else-if="!result" class="grid flex-1 place-items-center text-xs text-zinc-400">
			<span v-if="loading || run.status === 'idle'" class="inline-flex items-center gap-1.5"><LoaderCircle class="size-3.5 animate-spin" />{{ t('boards.widget.loading') }}</span>
		</div>
		<div v-else-if="!result.rows.length" class="grid flex-1 place-items-center text-center text-xs text-zinc-400">{{ t('boards.widget.noRows') }}</div>
		<div v-else-if="issues.length" class="flex flex-1 flex-col justify-center gap-1 text-xs text-zinc-500">
			<p class="flex items-center gap-1.5 font-medium text-zinc-700"><TriangleAlert class="size-3.5 shrink-0" />{{ t('boards.widget.mappingTitle') }}</p>
			<p v-for="(issue, i) in issues" :key="i">{{ issueText(issue) }}</p>
		</div>
		<div v-else class="min-h-0 flex-1 transition-opacity" :class="{ 'opacity-50': loading }">
			<DataTable v-if="(tableView || widget.chart === 'table') && table" :data="widget.chart === 'table' && data?.kind === 'table' ? data : table" :format="widget.format" :locale="locale" />
			<KpiTile v-else-if="data?.kind === 'kpi'" :data="data" :format="widget.format" :locale="locale" />
			<SeriesChart v-else-if="data?.kind === 'series' && (widget.chart === 'line' || widget.chart === 'area')" :data="data" :format="widget.format" :locale="locale" :area="widget.chart === 'area'" :name="seriesName" />
			<BarChart v-else-if="data?.kind === 'series'" :data="data" :format="widget.format" :locale="locale" :stacked="widget.chart === 'stackedBar'" :name="seriesName" />
		</div>
		<p v-if="result && result.rows.length && (result.truncated || (data?.kind === 'series' && data.folded))" class="mt-1 shrink-0 truncate text-[11px] text-zinc-400">
			<template v-if="result.truncated">{{ t('boards.widget.truncated', { n: WIDGET_ROWS_MAX.toLocaleString(locale) }) }}</template>
			<template v-else-if="data?.kind === 'series' && data.folded">{{ t('boards.widget.folded', { n: data.folded }, data.folded) }}</template>
		</p>
		<p v-if="run.status === 'notConnected' && result" class="mt-1 shrink-0 text-[11px] text-zinc-400">{{ t('boards.widget.notConnected', { connection: run.connection?.name ?? '' }) }}</p>
	</div>
</template>
