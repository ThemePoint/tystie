<script setup lang="ts">
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RefreshCw } from 'lucide-vue-next';
	import { cleanError } from '../query/useStatementRunner';
	import { formatCount } from '../../format';
	import type { QueryResult } from '../../../shared/ipc';

	/**
	 * Trino and Presto: the cluster's nodes (system.runtime.nodes) and how many queries run and wait
	 * (system.runtime.queries). Both are plain selects, so read-only connections show the card too.
	 */
	const props = defineProps<{ connectionId: string }>();
	const { t } = useI18n();

	type Row = Record<string, string | null>;
	const nodes = ref<Row[] | null>(null);
	const states = ref<Record<string, number>>({});
	const error = ref<string>('');
	const loading = ref<boolean>(false);

	const rowsOf = (r: QueryResult): Row[] => r.rows.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])));
	const NODES_SQL = 'select node_id, http_uri, node_version, coordinator, state from system.runtime.nodes order by coordinator desc, node_id';
	const STATES_SQL = "select state, count(*) as n from system.runtime.queries where state not in ('FINISHED', 'FAILED') group by state";

	async function load(): Promise<void> {
		loading.value = true;
		error.value = '';
		try {
			const [n, s] = await Promise.all([window.api.connections.query(props.connectionId, NODES_SQL, 1000), window.api.connections.query(props.connectionId, STATES_SQL, 100).catch(() => null)]);
			nodes.value = rowsOf(n);
			states.value = Object.fromEntries((s ? rowsOf(s) : []).map(r => [String(r.state ?? '').toUpperCase(), Number(r.n) || 0]));
		} catch (err) {
			error.value = cleanError(err);
			nodes.value = null;
		} finally {
			loading.value = false;
		}
	}
	onMounted(load);

	const isCoordinator = (row: Row): boolean => row.coordinator === 'true';
	const versions = computed(() => [...new Set((nodes.value ?? []).map(n => n.node_version ?? '').filter(Boolean))]);
	const running = computed(() => (states.value.RUNNING ?? 0) + (states.value.PLANNING ?? 0) + (states.value.STARTING ?? 0) + (states.value.FINISHING ?? 0) + (states.value.DISPATCHING ?? 0));
	const queued = computed(() => (states.value.QUEUED ?? 0) + (states.value.WAITING_FOR_RESOURCES ?? 0));

	interface Item {
		key: string;
		text: string;
		tone: 'warn' | 'danger';
	}
	/** What needs attention: nodes that are not active, mixed versions, queries waiting in the queue. */
	const attention = computed<Item[]>(() => {
		const items: Item[] = [];
		for (const n of nodes.value ?? []) {
			const state = (n.state ?? '').toLowerCase().replace(/_/g, ' ');
			if (state && state !== 'active') items.push({ key: `node-${n.node_id}`, text: t('trino.attention.inactive', { node: n.node_id ?? '', state }), tone: state === 'shutting down' || state === 'draining' ? 'warn' : 'danger' });
		}
		if (versions.value.length > 1) items.push({ key: 'versions', text: t('trino.attention.versions', { versions: versions.value.join(', ') }), tone: 'warn' });
		if (queued.value > 0) items.push({ key: 'queued', text: t('trino.attention.queued', { n: queued.value }, queued.value), tone: 'warn' });
		return items;
	});
	const stats = computed(() => {
		const list = nodes.value ?? [];
		return [
			{ label: t('trino.nodes'), value: formatCount(list.length) },
			{ label: t('trino.workers'), value: formatCount(list.filter(n => !isCoordinator(n)).length) },
			{ label: t('trino.running'), value: formatCount(running.value) },
			{ label: t('trino.queued'), value: formatCount(queued.value) },
		];
	});
	const TONE: Record<Item['tone'], string> = { danger: 'bg-rose-500', warn: 'bg-amber-500' };
</script>

<template>
	<section>
		<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
			{{ t('trino.title') }}
			<button type="button" class="ml-auto grid size-6 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" :title="t('trino.refresh')" :disabled="loading" @click="load">
				<RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" />
			</button>
		</h2>
		<p v-if="error" class="flex min-h-9 items-center border-y border-zinc-200 px-1 py-2 text-xs text-zinc-500" data-selectable>{{ t('trino.unavailable') }} {{ error }}</p>
		<div v-else-if="nodes" class="border-y border-zinc-200 text-xs">
			<ul v-if="attention.length" class="border-b border-zinc-900/[0.06]">
				<li v-for="item in attention" :key="item.key" class="flex min-h-9 items-center gap-2.5 px-1 py-1.5 text-[13px] text-zinc-900"><span class="size-1.5 shrink-0 rounded-full" :class="TONE[item.tone]" />{{ item.text }}</li>
			</ul>
			<dl class="grid grid-cols-2 border-b border-zinc-900/[0.06] lg:grid-cols-4">
				<div v-for="stat in stats" :key="stat.label" class="flex h-8 items-center justify-between gap-2 px-1 pr-4">
					<dt class="text-zinc-500">{{ stat.label }}</dt>
					<dd class="truncate text-zinc-800 tabular-nums">{{ stat.value }}</dd>
				</div>
			</dl>
			<div class="grid h-8 grid-cols-[minmax(0,1fr)_12rem_5rem_6rem_5rem] items-center gap-3 border-b border-zinc-200 px-1 text-zinc-500">
				<span>{{ t('trino.node') }}</span><span>{{ t('trino.address') }}</span
				><span>{{ t('trino.version') }}</span
				><span>{{ t('trino.role') }}</span
				><span>{{ t('trino.state') }}</span>
			</div>
			<div v-for="n in nodes" :key="n.node_id ?? ''" class="grid h-8 grid-cols-[minmax(0,1fr)_12rem_5rem_6rem_5rem] items-center gap-3 border-b border-zinc-900/[0.06] px-1 last:border-b-0">
				<span class="truncate font-mono text-zinc-800" data-selectable>{{ n.node_id }}</span>
				<span class="truncate font-mono text-zinc-700" data-selectable>{{ n.http_uri }}</span>
				<span class="text-zinc-700">{{ n.node_version }}</span>
				<span class="text-zinc-500">{{ isCoordinator(n) ? t('trino.coordinator') : t('trino.worker') }}</span>
				<span :class="(n.state ?? '').toLowerCase() === 'active' ? 'text-zinc-500' : 'text-amber-700'">{{ (n.state ?? '').toLowerCase().replace(/_/g, ' ') }}</span>
			</div>
		</div>
		<p v-else class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">{{ t('trino.loading') }}</p>
	</section>
</template>
