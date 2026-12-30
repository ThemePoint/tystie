<script setup lang="ts">
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RefreshCw } from 'lucide-vue-next';
	import type { LokiStatus } from '../../../shared/timeseries';
	import { formatBytes, formatCount } from '../../format';
	import { cleanError } from '../query/useStatementRunner';

	/**
	 * Grafana Loki on the overview: version, readiness and what the last hour brought (streams, lines,
	 * volume, the busiest streams), read once when the page opens. Needs attention: Loki not ready, or
	 * no logs in the last hour (an agent that stopped shipping). Parts the server leaves out are said.
	 */
	const props = defineProps<{ connectionId: string }>();
	const { t } = useI18n();

	const status = ref<LokiStatus | null>(null);
	const error = ref<string>('');
	const loading = ref<boolean>(false);
	async function load(): Promise<void> {
		loading.value = true;
		try {
			const reply = await window.api.connections.timeseries(props.connectionId, { op: 'status' });
			status.value = reply.op === 'status' && reply.product === 'loki' ? reply : null;
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	onMounted(load);

	const attention = computed(() => {
		const s = status.value;
		if (!s) return [];
		const out: { key: string; text: string; tone: 'danger' | 'warn' | 'quiet' }[] = [];
		if (s.ready && s.ready !== 'ready') out.push({ key: 'ready', text: t('timeseries.loki.attention.notReady', { reason: s.ready }), tone: 'danger' });
		if (s.lastHour && s.lastHour.entries === 0) out.push({ key: 'streams', text: t('timeseries.loki.attention.noStreams'), tone: 'warn' });
		else if (!s.lastHour && /no streams/i.test(s.missing.lastHour ?? '')) out.push({ key: 'streams', text: t('timeseries.loki.attention.noStreams'), tone: 'warn' });
		for (const [part, detail] of Object.entries(s.missing)) if (part !== 'lastHour' && part !== 'topStreams') out.push({ key: part, text: t('timeseries.loki.attention.failed', { part, detail }), tone: 'quiet' });
		return out;
	});
	const stats = computed(() => {
		const s = status.value;
		if (!s) return [];
		return [
			{ label: t('timeseries.loki.version'), value: s.build?.version || '–' },
			{ label: t('timeseries.loki.ready'), value: s.ready ?? '–', warn: !!s.ready && s.ready !== 'ready' },
			{ label: t('timeseries.loki.labels'), value: s.labels ? formatCount(s.labels.filter(l => !l.startsWith('__')).length) : '–' },
			{ label: t('timeseries.loki.streams'), value: s.lastHour ? formatCount(s.lastHour.streams) : '–' },
			{ label: t('timeseries.loki.entries'), value: s.lastHour ? formatCount(s.lastHour.entries) : '–' },
			{ label: t('timeseries.loki.bytes'), value: s.lastHour ? formatBytes(s.lastHour.bytes) : '–' },
		];
	});
	const TONE = { danger: 'bg-rose-500', warn: 'bg-amber-500', quiet: 'bg-zinc-300' } as const;
	const topMax = computed(() => Math.max(1, ...(status.value?.topStreams ?? []).map(s => s.entries)));
</script>

<template>
	<section>
		<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
			{{ t('timeseries.loki.title') }}
			<button type="button" class="ml-auto grid size-6 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" :title="t('timeseries.loki.refresh')" :disabled="loading" @click="load">
				<RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" />
			</button>
		</h2>
		<p v-if="error" class="flex min-h-9 items-center border-y border-zinc-200 px-1 py-2 text-xs text-zinc-500" data-selectable>{{ error }}</p>
		<div v-else-if="status" class="border-y border-zinc-200 text-xs">
			<ul v-if="attention.length" class="border-b border-zinc-900/[0.06]">
				<li v-for="a in attention" :key="a.key" class="flex min-h-9 items-center gap-3 border-b border-zinc-900/[0.06] px-1 py-1.5 last:border-b-0" data-selectable>
					<span class="size-1.5 shrink-0 rounded-full" :class="TONE[a.tone]" /><span class="min-w-0 text-[13px] text-zinc-900">{{ a.text }}</span>
				</li>
			</ul>
			<dl class="grid grid-cols-2 border-b border-zinc-900/[0.06] lg:grid-cols-3">
				<div v-for="stat in stats" :key="stat.label" class="flex h-8 items-center justify-between gap-2 px-1 pr-4">
					<dt class="text-zinc-500">{{ stat.label }}</dt>
					<dd class="truncate tabular-nums" :class="stat.warn ? 'text-amber-700' : 'text-zinc-800'" data-selectable>{{ stat.value }}</dd>
				</div>
			</dl>
			<div v-if="status.topStreams?.length">
				<p class="flex h-8 items-center px-1 text-zinc-500">{{ t('timeseries.loki.topStreams') }}</p>
				<div v-for="s in status.topStreams" :key="s.labels" class="grid h-8 grid-cols-[minmax(0,1fr)_minmax(3rem,12rem)_4.5rem] items-center gap-3 border-t border-zinc-900/[0.06] px-1">
					<span class="truncate font-mono text-zinc-800" :title="s.labels" data-selectable>{{ s.labels }}</span>
					<span class="h-1 rounded-full bg-zinc-100"><span class="block h-full rounded-full bg-zinc-400" :style="{ width: `${Math.max(1.5, (s.entries / topMax) * 100)}%` }" /></span>
					<span class="text-right text-zinc-600 tabular-nums">{{ formatCount(s.entries) }}</span>
				</div>
			</div>
		</div>
		<p v-else class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">…</p>
	</section>
</template>
