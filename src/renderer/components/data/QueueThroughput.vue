<script setup lang="ts">
	import { computed, onBeforeUnmount, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { Connection } from '../../../shared/ipc';
	import type { QueueMetrics } from '../../../shared/bullmq';

	/**
	 * Jobs finished over time: completed and failed per bucket as stacked bars (BullMQ's per-minute
	 * metrics, summed into buckets for the longer ranges). Without metrics, a hint how to turn them on.
	 */
	/** `visible`: drawn or not; it loads either way, so the view knows whether there are metrics. */
	const props = defineProps<{ connection: Connection; schema: string; table: string; visible: boolean }>();
	const { t, locale } = useI18n();

	/** Range → minutes and bucket size (minutes): 60 bars, 96 bars, 168 bars. */
	const RANGES = { hour: { minutes: 60, bucket: 1 }, day: { minutes: 1440, bucket: 15 }, week: { minutes: 10080, bucket: 60 } } as const;
	type Range = keyof typeof RANGES;
	const range = ref<Range>('hour');

	const metrics = ref<QueueMetrics | null>(null);
	let latest = 0;
	async function load(): Promise<void> {
		const ask = ++latest;
		try {
			const result = await window.api.connections.queueMetrics(props.connection.id, props.schema, props.table, RANGES[range.value].minutes);
			if (ask !== latest) return;
			metrics.value = result;
		} catch {
			// Shown as before (or not at all); the next refresh tries again.
		}
	}
	/** `enabled`: false once it is known that the queue keeps no metrics (null while unknown). */
	defineExpose({ refresh: load, enabled: computed(() => (metrics.value ? metrics.value.enabled : null)) });
	watch(() => [props.connection.id, props.schema, props.table, range.value], load, { immediate: true });

	interface Bucket {
		start: Date;
		completed: number;
		failed: number;
	}
	const buckets = computed<Bucket[]>(() => {
		const m = metrics.value;
		if (!m) return [];
		const size = RANGES[range.value].bucket;
		const from = new Date(m.from).getTime();
		const out: Bucket[] = [];
		for (let i = 0; i < m.completed.length; i += size) {
			let completed = 0;
			let failed = 0;
			for (let j = i; j < Math.min(i + size, m.completed.length); j++) {
				completed += m.completed[j] ?? 0;
				failed += m.failed[j] ?? 0;
			}
			out.push({ start: new Date(from + i * 60_000), completed, failed });
		}
		return out;
	});
	const totals = computed(() => buckets.value.reduce((sum, b) => ({ completed: sum.completed + b.completed, failed: sum.failed + b.failed }), { completed: 0, failed: 0 }));
	const peak = computed(() => Math.max(0, ...buckets.value.map(b => b.completed + b.failed)));
	const n = (value: number): string => value.toLocaleString(locale.value);

	// ---- geometry: the SVG is as wide as its box ----
	const HEIGHT = 56;
	const GAP = 2;
	const box = ref<HTMLElement | null>(null);
	const width = ref<number>(0);
	// The box appears once metrics are known: observed whenever it (re)appears.
	const observer = new ResizeObserver(([entry]) => (width.value = entry.contentRect.width));
	watch(box, (el, old) => {
		if (old) observer.unobserve(old);
		if (el) observer.observe(el);
	});
	onBeforeUnmount(() => observer?.disconnect());

	const bars = computed(() => {
		const count = buckets.value.length;
		if (!count || !width.value) return [];
		const step = width.value / count;
		const barWidth = Math.max(1, step - (step > 4 ? GAP : 1));
		const scale = peak.value ? (HEIGHT - 2) / peak.value : 0;
		return buckets.value.map((b, i) => {
			const completed = b.completed * scale;
			const failed = b.failed * scale;
			// A small value still shows (at least 2px), with a 2px gap between the two segments.
			const c = b.completed ? Math.max(2, completed) : 0;
			const f = b.failed ? Math.max(2, failed) : 0;
			return { x: i * step + (step - barWidth) / 2, step, width: barWidth, completed: c, failed: f, failedY: HEIGHT - c - (c && f ? GAP : 0) - f, bucket: b };
		});
	});

	// ---- hover: one bucket at a time ----
	const hovered = ref<number | null>(null);
	const tip = computed(() => {
		if (hovered.value === null) return null;
		const bar = bars.value[hovered.value];
		if (!bar) return null;
		const size = RANGES[range.value].bucket;
		const start = bar.bucket.start;
		const end = new Date(start.getTime() + size * 60_000);
		const fmt = (d: Date): string => d.toLocaleTimeString(locale.value, { hour: '2-digit', minute: '2-digit' });
		const day = range.value === 'week' ? `${start.toLocaleDateString(locale.value, { weekday: 'short', day: 'numeric', month: 'numeric' })}, ` : '';
		return { left: Math.min(Math.max(bar.x + bar.width / 2, 70), width.value - 70), when: size === 1 ? day + fmt(start) : `${day}${fmt(start)}–${fmt(end)}`, completed: bar.bucket.completed, failed: bar.bucket.failed };
	});
	const perBucket = computed(() => t(`queue.throughput.per.${range.value}`));
</script>

<template>
	<!-- Only with metrics: without them the queue view says so in its footer (see QueueDashboard). -->
	<div v-if="visible && metrics?.enabled" class="flex shrink-0 items-stretch gap-5 border-b border-zinc-200 px-4 py-3">
		<!-- Legend with the totals: the series are named here, the bars carry no labels. -->
		<div class="flex w-44 shrink-0 flex-col justify-center gap-1 text-xs">
			<p class="text-[11px] font-medium text-zinc-500">{{ t('queue.throughput.title') }}</p>
			<p class="flex items-center gap-1.5 text-zinc-600">
				<span class="size-2 rounded-sm bg-[#0284c7]" />{{ t('queue.throughput.completed') }}<span class="ml-auto font-medium text-zinc-900 tabular-nums">{{ n(totals.completed) }}</span>
			</p>
			<p class="flex items-center gap-1.5 text-zinc-600">
				<span class="size-2 rounded-sm bg-[#f43f5e]" />{{ t('queue.throughput.failed') }}<span class="ml-auto font-medium text-zinc-900 tabular-nums">{{ n(totals.failed) }}</span>
			</p>
		</div>

		<div class="relative min-w-0 flex-1">
			<div class="mb-1 flex justify-between text-[10px] text-zinc-400 tabular-nums">
				<span>{{ t(`queue.throughput.since.${range}`) }}</span>
				<span>{{ t('queue.throughput.peak', { n: n(peak), per: perBucket }) }}</span>
			</div>
			<div ref="box" class="relative" @mouseleave="hovered = null">
				<svg :width="width" :height="HEIGHT" class="block" role="img" :aria-label="t('queue.throughput.aria', { completed: n(totals.completed), failed: n(totals.failed) })">
					<line x1="0" :x2="width" :y1="HEIGHT - 0.5" :y2="HEIGHT - 0.5" class="stroke-zinc-200" />
					<g v-for="(bar, i) in bars" :key="i">
						<rect v-if="bar.completed" :x="bar.x" :y="HEIGHT - bar.completed" :width="bar.width" :height="bar.completed" rx="1" fill="#0284c7" :opacity="hovered === null || hovered === i ? 1 : 0.45" />
						<rect v-if="bar.failed" :x="bar.x" :y="bar.failedY" :width="bar.width" :height="bar.failed" rx="1" fill="#f43f5e" :opacity="hovered === null || hovered === i ? 1 : 0.45" />
						<!-- Hit target: the whole column, wider than the bar. -->
						<rect :x="bar.x - (bar.step - bar.width) / 2" y="0" :width="bar.step" :height="HEIGHT" fill="transparent" @mouseenter="hovered = i" />
					</g>
				</svg>
				<div v-if="tip" class="pointer-events-none absolute bottom-full z-20 mb-2 -translate-x-1/2 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] whitespace-nowrap shadow-md" :style="{ left: `${tip.left}px` }">
					<p class="mb-0.5 font-medium text-zinc-900">{{ tip.when }}</p>
					<p class="flex items-center gap-1.5 text-zinc-600"
						><span class="size-2 rounded-sm bg-[#0284c7]" />{{ t('queue.throughput.completed') }}<span class="ml-auto pl-3 font-medium text-zinc-900 tabular-nums">{{ n(tip.completed) }}</span></p
					>
					<p class="flex items-center gap-1.5 text-zinc-600"
						><span class="size-2 rounded-sm bg-[#f43f5e]" />{{ t('queue.throughput.failed') }}<span class="ml-auto pl-3 font-medium text-zinc-900 tabular-nums">{{ n(tip.failed) }}</span></p
					>
				</div>
			</div>
		</div>

		<div class="flex shrink-0 items-start">
			<div class="flex h-7 gap-0.5 rounded-md border border-zinc-200 bg-zinc-50 p-0.5" role="tablist">
				<button
					v-for="r in Object.keys(RANGES) as Range[]"
					:key="r"
					type="button"
					role="tab"
					:aria-selected="range === r"
					class="rounded px-2 text-[11px] font-medium transition-colors"
					:class="range === r ? 'bg-white text-zinc-900 shadow-xs' : 'text-zinc-500 hover:text-zinc-900'"
					@click="range = r"
				>
					{{ t(`queue.throughput.ranges.${r}`) }}
				</button>
			</div>
		</div>
	</div>
</template>
