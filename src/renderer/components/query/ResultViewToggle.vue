<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Braces, ChartLine, ScrollText, Sheet, Waypoints } from 'lucide-vue-next';
	import type { QueryResult } from '../../../shared/ipc';
	import { setChartView, viewOf } from './quickChart';

	/** "Table | Chart" in a console's footer (Graph | JSON for graph results, Log lines for Loki): how its result is shown, remembered per console. */
	const props = defineProps<{ docId: string; result: QueryResult }>();
	const { t } = useI18n();
	const view = computed(() => viewOf(props.docId, props.result));
</script>

<template>
	<!-- Two quiet icons like the footer's other tools; the shown view is marked like a pressed tool. -->
	<div class="flex shrink-0 items-center gap-0.5" role="radiogroup" :aria-label="t('queryTools.chart.view')" data-testid="result-view">
		<button v-if="result.logs" type="button" role="radio" class="segment" :aria-checked="view === 'logs'" :title="t('timeseries.logs.view')" data-testid="result-view-logs" @click="setChartView(docId, 'logs', result)"
			><ScrollText class="size-3.5"
		/></button>
		<button type="button" role="radio" class="segment" :aria-checked="view === 'table'" :title="t('queryTools.chart.table')" @click="setChartView(docId, 'table', result)"><Sheet class="size-3.5" /></button>
		<button type="button" role="radio" class="segment" :aria-checked="view === 'chart'" :title="t('queryTools.chart.chart')" data-testid="result-view-chart" @click="setChartView(docId, 'chart', result)"><ChartLine class="size-3.5" /></button>
		<template v-if="result.graph">
			<button type="button" role="radio" class="segment" :aria-checked="view === 'graph'" :title="t('graph.views.graph')" data-testid="result-view-graph" @click="setChartView(docId, 'graph', result)"><Waypoints class="size-3.5" /></button>
			<button type="button" role="radio" class="segment" :aria-checked="view === 'json'" :title="t('graph.views.json')" data-testid="result-view-json" @click="setChartView(docId, 'json', result)"><Braces class="size-3.5" /></button>
		</template>
		<span class="mx-1 h-4 w-px shrink-0 bg-zinc-200" />
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.segment {
		@apply grid size-6 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800;
	}
	.segment[aria-checked='true'] {
		@apply bg-zinc-100 text-zinc-800;
	}
</style>
