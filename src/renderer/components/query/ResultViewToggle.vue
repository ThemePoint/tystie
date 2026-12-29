<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Braces, ChartLine, Sheet, Waypoints } from 'lucide-vue-next';
	import type { QueryResult } from '../../../shared/ipc';
	import { chartView, setChartView } from './quickChart';

	/** "Table | Chart" in a console's footer (and Graph | JSON for graph results): how its result is shown, remembered per console. */
	const props = defineProps<{ docId: string; result: QueryResult }>();
	const { t } = useI18n();
	const view = computed(() => chartView(props.docId));
</script>

<template>
	<!-- Two quiet icons like the footer's other tools; the shown view is marked like a pressed tool. -->
	<div class="flex shrink-0 items-center gap-0.5" role="radiogroup" :aria-label="t('queryTools.chart.view')" data-testid="result-view">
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
