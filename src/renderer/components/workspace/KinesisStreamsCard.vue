<script setup lang="ts">
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, RefreshCw } from 'lucide-vue-next';
	import { cqTable, type CqEntityRow } from '../../../shared/cloudQueue';
	import { formatCount } from '../../format';
	import { useExplorer } from '../../composables/useExplorer';
	import { cleanError } from '../query/useStatementRunner';

	/**
	 * Kinesis Data Streams on the overview: how many streams, open shards and consumers the region
	 * has, read once when the page opens (the dashboard's overview). Needs attention: streams that are
	 * not active (updating, being created or deleted), and quieter, streams that keep records for a
	 * day only or are not encrypted. A line opens its stream in the dashboard.
	 */
	const props = defineProps<{ connectionId: string }>();
	const { t } = useI18n();
	const { selectTable } = useExplorer();

	const streams = ref<CqEntityRow[] | null>(null);
	const scope = ref<string>('');
	const error = ref<string>('');
	const loading = ref<boolean>(false);
	async function load(): Promise<void> {
		loading.value = true;
		try {
			const reply = await window.api.connections.cloudQueue(props.connectionId, { op: 'overview' });
			if (reply.op === 'overview') {
				streams.value = reply.entities.filter(e => e.kind === 'stream');
				scope.value = reply.scope;
			}
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	onMounted(load);

	const sum = (pick: (e: CqEntityRow) => number | null | undefined): number => (streams.value ?? []).reduce((n, e) => n + (pick(e) ?? 0), 0);
	const stats = computed(() => [
		{ label: t('cloudQueue.card.streams'), value: formatCount(streams.value?.length ?? 0) },
		{ label: t('cloudQueue.card.openShards'), value: formatCount(sum(e => e.shards)) },
		{ label: t('cloudQueue.card.onDemand'), value: formatCount((streams.value ?? []).filter(e => e.flags.includes('onDemand')).length) },
		{ label: t('cloudQueue.card.consumers'), value: formatCount(sum(e => e.consumers)) },
	]);

	interface Item {
		key: string;
		text: string;
		tone: 'warn' | 'quiet';
		/** The stream a click opens (the first one for a group). */
		stream: string;
	}
	const attention = computed<Item[]>(() => {
		const list = streams.value ?? [];
		const out: Item[] = list.filter(e => e.status && e.status !== 'ACTIVE').map(e => ({ key: `s:${e.name}`, text: t('cloudQueue.card.notActive', { name: e.name, status: e.status }), tone: 'warn', stream: e.name }));
		const short = list.filter(e => e.retentionHours === 24);
		if (short.length) out.push({ key: 'retention', text: t('cloudQueue.card.shortRetention', { n: short.length }, short.length), tone: 'quiet', stream: short[0]!.name });
		const plain = list.filter(e => e.status && !e.flags.includes('encrypted'));
		if (plain.length) out.push({ key: 'encryption', text: t('cloudQueue.card.unencrypted', { n: plain.length }, plain.length), tone: 'quiet', stream: plain[0]!.name });
		return out;
	});
	const TONE = { warn: 'bg-amber-500', quiet: 'bg-zinc-300' } as const;
	const open = (name: string): void => selectTable({ connectionId: props.connectionId, schema: scope.value, table: cqTable({ kind: 'stream', name }) });
</script>

<template>
	<section>
		<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
			{{ t('cloudQueue.card.title') }}<span v-if="scope" class="font-mono font-normal text-zinc-400">{{ scope }}</span>
			<button type="button" class="ml-auto grid size-6 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" :title="t('cloudQueue.card.refresh')" :disabled="loading" @click="load">
				<RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" />
			</button>
		</h2>
		<p v-if="error" class="flex min-h-9 items-center border-y border-zinc-200 px-1 py-2 text-xs text-zinc-500" data-selectable>{{ error }}</p>
		<div v-else-if="streams" class="border-y border-zinc-200 text-xs">
			<ul v-if="attention.length" class="border-b border-zinc-900/[0.06]">
				<li v-for="a in attention" :key="a.key" class="border-b border-zinc-900/[0.06] last:border-b-0">
					<button type="button" class="group flex h-9 w-full items-center gap-3 px-1 text-left hover:bg-zinc-50" @click="open(a.stream)">
						<span class="size-1.5 shrink-0 rounded-full" :class="TONE[a.tone]" />
						<span class="min-w-0 truncate text-[13px] text-zinc-900">{{ a.text }}</span>
						<ChevronRight class="ml-auto size-3.5 shrink-0 text-zinc-300 group-hover:text-zinc-500" />
					</button>
				</li>
			</ul>
			<dl class="grid grid-cols-2 lg:grid-cols-4">
				<div v-for="stat in stats" :key="stat.label" class="flex h-8 items-center justify-between gap-2 px-1 pr-4">
					<dt class="text-zinc-500">{{ stat.label }}</dt>
					<dd class="text-zinc-800 tabular-nums">{{ stat.value }}</dd>
				</div>
			</dl>
			<p v-if="!streams.length" class="flex h-9 items-center border-t border-zinc-900/[0.06] px-1 text-zinc-400">{{ t('cloudQueue.card.none') }}</p>
		</div>
		<p v-else class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">…</p>
	</section>
</template>
