<script setup lang="ts">
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RefreshCw } from 'lucide-vue-next';
	import { cleanError } from '../query/useStatementRunner';
	import { formatCount } from '../../format';
	import { VECTOR_OVERVIEW } from '../../../shared/vectorRequests';

	/**
	 * Qdrant, Weaviate, Milvus, Chroma: every collection with its state, entries, how many are indexed and
	 * its vectors. The driver answers the overview request itself (a read), so read-only connections show it too.
	 */
	const props = defineProps<{ connectionId: string }>();
	const { t } = useI18n();

	interface Row {
		collection: string;
		status: string;
		points: number | null;
		indexed: number | null;
		vectors: string;
		problem: string;
	}
	const rows = ref<Row[] | null>(null);
	const error = ref<string>('');
	const loading = ref<boolean>(false);
	const numberOf = (v: string | null | undefined): number | null => (v === null || v === undefined || v === '' ? null : Number(v));

	async function load(): Promise<void> {
		loading.value = true;
		error.value = '';
		try {
			const r = await window.api.connections.query(props.connectionId, VECTOR_OVERVIEW, 10_000);
			const col = (name: string): number => r.columns.indexOf(name);
			rows.value = r.rows.map(row => ({
				collection: row[col('collection')] ?? '',
				status: row[col('status')] ?? '',
				points: numberOf(row[col('points')]),
				indexed: numberOf(row[col('indexed')]),
				vectors: row[col('vectors')] ?? '',
				problem: row[col('problem')] ?? '',
			}));
		} catch (err) {
			error.value = cleanError(err);
			rows.value = null;
		} finally {
			loading.value = false;
		}
	}
	onMounted(load);

	/** States that are fine: Qdrant green, Weaviate ready, Milvus loaded, Chroma ready. */
	const GOOD = new Set(['green', 'ready', 'loaded']);
	interface Item {
		key: string;
		text: string;
		tone: 'warn' | 'danger';
	}
	/** Not green or loaded, an optimizer or index error, many entries waiting to be indexed. */
	const attention = computed<Item[]>(() => {
		const items: Item[] = [];
		for (const r of rows.value ?? []) {
			if (r.problem) items.push({ key: `p-${r.collection}`, text: t('vector.overview.attention.problem', { collection: r.collection, problem: r.problem }), tone: 'danger' });
			if (r.status === 'not loaded') items.push({ key: `l-${r.collection}`, text: t('vector.overview.attention.notLoaded', { collection: r.collection }), tone: 'warn' });
			else if (r.status && !GOOD.has(r.status) && r.status !== 'indexing')
				items.push({ key: `s-${r.collection}`, text: t('vector.overview.attention.status', { collection: r.collection, status: r.status }), tone: r.status === 'red' || r.status === 'readonly' ? 'danger' : 'warn' });
			// Small collections are not indexed on purpose (Qdrant's indexing threshold): only large gaps count.
			const pending = r.points !== null && r.indexed !== null ? r.points - r.indexed : 0;
			if (r.points !== null && r.points > 10_000 && pending > r.points * 0.1) items.push({ key: `i-${r.collection}`, text: t('vector.overview.attention.indexing', { collection: r.collection, n: formatCount(pending) }, pending), tone: 'warn' });
		}
		return items;
	});
	const total = computed(() => (rows.value ?? []).reduce((n, r) => n + (r.points ?? 0), 0));
	const TONE: Record<Item['tone'], string> = { danger: 'bg-rose-500', warn: 'bg-amber-500' };
	const statusClass = (status: string): string => (GOOD.has(status) ? 'text-zinc-500' : status === 'red' || status === 'readonly' ? 'text-rose-700' : 'text-amber-700');
</script>

<template>
	<section>
		<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
			{{ t('vector.overview.title') }}
			<span v-if="rows && rows.length" class="font-normal text-zinc-400">{{ t('vector.overview.total', { collections: formatCount(rows.length), points: formatCount(total) }) }}</span>
			<button type="button" class="ml-auto grid size-6 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" :title="t('vector.overview.refresh')" :disabled="loading" @click="load">
				<RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" />
			</button>
		</h2>
		<p v-if="error" class="flex min-h-9 items-center border-y border-zinc-200 px-1 py-2 text-xs text-zinc-500" data-selectable>{{ t('vector.overview.unavailable') }} {{ error }}</p>
		<p v-else-if="rows && !rows.length" class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-500">{{ t('vector.overview.none') }}</p>
		<div v-else-if="rows" class="border-y border-zinc-200 text-xs">
			<ul v-if="attention.length" class="border-b border-zinc-900/[0.06]">
				<li v-for="item in attention" :key="item.key" class="flex min-h-9 items-center gap-2.5 px-1 py-1.5 text-[13px] text-zinc-900"><span class="size-1.5 shrink-0 rounded-full" :class="TONE[item.tone]" />{{ item.text }}</li>
			</ul>
			<div class="grid h-8 grid-cols-[minmax(0,1fr)_6rem_6rem_6rem_minmax(0,14rem)] items-center gap-3 border-b border-zinc-200 px-1 text-zinc-500">
				<span>{{ t('vector.overview.collection') }}</span><span>{{ t('vector.overview.status') }}</span
				><span class="text-right">{{ t('vector.overview.points') }}</span
				><span class="text-right">{{ t('vector.overview.indexed') }}</span
				><span>{{ t('vector.overview.vectors') }}</span>
			</div>
			<div v-for="r in rows" :key="r.collection" class="grid h-8 grid-cols-[minmax(0,1fr)_6rem_6rem_6rem_minmax(0,14rem)] items-center gap-3 border-b border-zinc-900/[0.06] px-1 last:border-b-0">
				<span class="truncate font-mono text-zinc-800" data-selectable>{{ r.collection }}</span>
				<span :class="statusClass(r.status)">{{ r.status }}</span>
				<span class="text-right text-zinc-700 tabular-nums">{{ r.points === null ? '–' : formatCount(r.points) }}</span>
				<span class="text-right text-zinc-700 tabular-nums">{{ r.indexed === null ? '–' : formatCount(r.indexed) }}</span>
				<span class="truncate text-zinc-500" :title="r.vectors">{{ r.vectors }}</span>
			</div>
		</div>
		<p v-else class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">…</p>
	</section>
</template>
