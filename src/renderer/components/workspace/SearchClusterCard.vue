<script setup lang="ts">
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RefreshCw } from 'lucide-vue-next';
	import { cleanError } from '../query/useStatementRunner';
	import { formatCount } from '../../format';
	import type { QueryResult } from '../../../shared/ipc';

	/**
	 * OpenSearch / Elasticsearch: the cluster's health and nodes, read with two console requests
	 * (GET _cluster/health, GET _cat/nodes), so read-only connections show it too.
	 */
	const props = defineProps<{ connectionId: string }>();
	const { t } = useI18n();

	type Row = Record<string, string | null>;
	const health = ref<Row | null>(null);
	const nodes = ref<Row[]>([]);
	const error = ref<string>('');
	const loading = ref<boolean>(false);

	const rowsOf = (r: QueryResult): Row[] => r.rows.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])));

	async function load(): Promise<void> {
		loading.value = true;
		error.value = '';
		try {
			const [h, n] = await Promise.all([
				window.api.connections.query(props.connectionId, 'GET _cluster/health', 1),
				window.api.connections.query(props.connectionId, 'GET _cat/nodes?h=name,ip,node.role,master,heap.percent,ram.percent,cpu,disk.used_percent,version', 200).catch(() => null),
			]);
			health.value = rowsOf(h)[0] ?? null;
			nodes.value = n ? rowsOf(n).sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '')) : [];
		} catch (err) {
			error.value = cleanError(err);
			health.value = null;
		} finally {
			loading.value = false;
		}
	}
	onMounted(load);

	const num = (key: string): number => Number(health.value?.[key] ?? 0) || 0;
	const status = computed(() => health.value?.status ?? '');
	// Colour only where something is wrong: green stays neutral.
	const tone = computed(() => (status.value === 'yellow' ? 'bg-amber-500' : status.value === 'red' ? 'bg-rose-500' : 'bg-zinc-300'));
	const stats = computed(() => [
		{ label: t('searchCluster.nodes'), value: formatCount(num('number_of_nodes')) },
		{ label: t('searchCluster.dataNodes'), value: formatCount(num('number_of_data_nodes')) },
		{ label: t('searchCluster.activeShards'), value: formatCount(num('active_shards')) },
		{ label: t('searchCluster.unassignedShards'), value: formatCount(num('unassigned_shards')), warn: num('unassigned_shards') > 0 },
		{ label: t('searchCluster.movingShards'), value: formatCount(num('relocating_shards') + num('initializing_shards')) },
		{ label: t('searchCluster.pendingTasks'), value: formatCount(num('number_of_pending_tasks')) },
	]);
	const percent = (value: string | null | undefined): string => (value === null || value === undefined || value === '' ? '–' : `${value} %`);
</script>

<template>
	<section>
		<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
			{{ t('searchCluster.title') }}<span v-if="health?.cluster_name" class="font-mono font-normal text-zinc-400" data-selectable>{{ health.cluster_name }}</span>
			<button type="button" class="ml-auto grid size-6 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" :title="t('searchCluster.refresh')" :disabled="loading" @click="load">
				<RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" />
			</button>
		</h2>
		<p v-if="error" class="flex min-h-9 items-center border-y border-zinc-200 px-1 py-2 text-xs text-zinc-500" data-selectable>{{ t('searchCluster.unavailable') }} {{ error }}</p>
		<div v-else-if="health" class="border-y border-zinc-200 text-xs">
			<p class="flex h-9 items-center gap-2.5 border-b border-zinc-900/[0.06] px-1 text-[13px] text-zinc-900"> <span class="size-1.5 rounded-full" :class="tone" />{{ t(`searchCluster.status.${status}`, status) }} </p>
			<dl class="grid grid-cols-3 border-b border-zinc-900/[0.06] lg:grid-cols-6">
				<div v-for="stat in stats" :key="stat.label" class="flex h-8 items-center justify-between gap-2 px-1 pr-4">
					<dt class="text-zinc-500">{{ stat.label }}</dt>
					<dd class="tabular-nums" :class="stat.warn ? 'text-amber-700' : 'text-zinc-800'">{{ stat.value }}</dd>
				</div>
			</dl>
			<div v-if="nodes.length">
				<div class="grid h-8 grid-cols-[minmax(0,1fr)_minmax(0,10rem)_4.5rem_4.5rem_4.5rem] items-center gap-3 border-b border-zinc-200 px-1 text-zinc-500">
					<span>{{ t('searchCluster.node') }}</span><span>{{ t('searchCluster.roles') }}</span
					><span class="text-right">Heap</span><span class="text-right">CPU</span><span class="text-right">{{ t('searchCluster.disk') }}</span>
				</div>
				<div v-for="node in nodes" :key="node.name ?? ''" class="grid h-8 grid-cols-[minmax(0,1fr)_minmax(0,10rem)_4.5rem_4.5rem_4.5rem] items-center gap-3 border-b border-zinc-900/[0.06] px-1 last:border-b-0">
					<span class="truncate font-mono text-zinc-800" data-selectable
						>{{ node.name }}<span v-if="node.master === '*'" class="ml-1.5 font-sans text-zinc-400">{{ t('searchCluster.manager') }}</span></span
					>
					<span class="truncate font-mono text-zinc-500">{{ node['node.role'] }}</span>
					<span class="text-right text-zinc-700 tabular-nums">{{ percent(node['heap.percent']) }}</span>
					<span class="text-right text-zinc-700 tabular-nums">{{ percent(node.cpu) }}</span>
					<span class="text-right text-zinc-700 tabular-nums">{{ percent(node['disk.used_percent']) }}</span>
				</div>
			</div>
		</div>
		<p v-else class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">{{ t('searchCluster.loading') }}</p>
	</section>
</template>
