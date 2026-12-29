<script setup lang="ts">
	import { computed, onBeforeUnmount, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { BrokerRate } from '../../../shared/broker';
	import { formatRate } from './brokerFormat';

	/**
	 * Messages per second over the last ten minutes, one line per series (in leads in the accent, out
	 * follows in grey). The legend carries the current rates; hovering shows the values at that time.
	 */
	const props = defineProps<{ series: { label: string; rate: BrokerRate; tone: 'lead' | 'quiet' }[]; /** Legend above the lines, for narrow panels. */ compact?: boolean }>();
	const { t } = useI18n();

	const HEIGHT = 56;
	const SAMPLE_SECONDS = 10;
	const COLORS = { lead: '#0284c7', quiet: 'var(--color-zinc-400)' } as const;

	const box = ref<HTMLElement | null>(null);
	const width = ref<number>(0);
	const observer = new ResizeObserver(([entry]) => (width.value = entry.contentRect.width));
	watch(box, (el, old) => {
		if (old) observer.unobserve(old);
		if (el) observer.observe(el);
	});
	onBeforeUnmount(() => observer.disconnect());

	const count = computed(() => Math.max(0, ...props.series.map(s => s.rate.samples.length)));
	const peak = computed(() => Math.max(0, ...props.series.flatMap(s => s.rate.samples)));
	const x = (i: number): number => (count.value > 1 ? (i / (count.value - 1)) * width.value : 0);
	const y = (v: number): number => (peak.value ? HEIGHT - 2 - (v / peak.value) * (HEIGHT - 6) : HEIGHT - 2);
	const lines = computed(() =>
		props.series.map(s => {
			const offset = count.value - s.rate.samples.length;
			return { ...s, d: s.rate.samples.map((v, i) => `${i ? 'L' : 'M'}${x(i + offset).toFixed(1)},${y(v).toFixed(1)}`).join('') };
		}),
	);
	const hasData = computed(() => count.value > 1);

	const hovered = ref<number | null>(null);
	function onMove(event: MouseEvent): void {
		if (!box.value || count.value < 2) return;
		const left = event.clientX - box.value.getBoundingClientRect().left;
		hovered.value = Math.max(0, Math.min(count.value - 1, Math.round((left / width.value) * (count.value - 1))));
	}
	const tip = computed(() => {
		if (hovered.value === null) return null;
		const i = hovered.value;
		const ago = (count.value - 1 - i) * SAMPLE_SECONDS;
		return {
			left: Math.min(Math.max(x(i), 64), width.value - 64),
			x: x(i),
			when: ago ? t('broker.chart.ago', { time: ago >= 60 ? t('broker.chart.minutes', { n: Math.round(ago / 60) }) : t('broker.chart.seconds', { n: ago }) }) : t('broker.chart.now'),
			values: props.series.map(s => ({ label: s.label, tone: s.tone, value: s.rate.samples[i - (count.value - s.rate.samples.length)] ?? 0 })),
		};
	});
</script>

<template>
	<div :class="compact ? 'flex flex-col gap-2' : 'flex items-stretch gap-5'">
		<div class="flex shrink-0 gap-1 text-xs" :class="compact ? 'items-center gap-x-4' : 'w-40 flex-col justify-center'">
			<p v-if="!compact" class="text-[11px] font-medium text-zinc-500">{{ t('broker.chart.title') }}</p>
			<p v-for="s in series" :key="s.label" class="flex items-center gap-1.5 text-zinc-600">
				<span class="h-0.5 w-2.5 rounded-full" :style="{ background: COLORS[s.tone] }" />{{ s.label }}
				<span class="font-medium text-zinc-900 tabular-nums" :class="{ 'ml-auto': !compact }">{{ formatRate(s.rate.rate) }}/s</span>
			</p>
		</div>
		<div class="relative min-w-0 flex-1">
			<div class="mb-1 flex justify-between text-[10px] text-zinc-400 tabular-nums">
				<span>{{ t('broker.chart.since') }}</span>
				<span v-if="peak">{{ t('broker.chart.peak', { n: formatRate(peak) }) }}</span>
			</div>
			<div ref="box" class="relative" @mousemove="onMove" @mouseleave="hovered = null">
				<svg :width="width" :height="HEIGHT" class="block overflow-visible" role="img" :aria-label="series.map(s => `${s.label}: ${formatRate(s.rate.rate)}/s`).join(', ')">
					<line x1="0" :x2="width" :y1="HEIGHT - 0.5" :y2="HEIGHT - 0.5" class="stroke-zinc-200" />
					<line x1="0" :x2="width" :y1="HEIGHT / 2" :y2="HEIGHT / 2" class="stroke-zinc-100" stroke-dasharray="2 3" />
					<template v-if="hasData">
						<path v-for="l in [...lines].reverse()" :key="l.label" :d="l.d" fill="none" :stroke="COLORS[l.tone]" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
						<line v-if="tip" :x1="tip.x" :x2="tip.x" y1="0" :y2="HEIGHT" class="stroke-zinc-300" />
					</template>
				</svg>
				<p v-if="!hasData" class="absolute inset-0 grid place-items-center text-[11px] text-zinc-400">{{ t('broker.chart.empty') }}</p>
				<div v-if="tip" class="pointer-events-none absolute bottom-full z-20 mb-2 -translate-x-1/2 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] whitespace-nowrap shadow-md" :style="{ left: `${tip.left}px` }">
					<p class="mb-0.5 font-medium text-zinc-900">{{ tip.when }}</p>
					<p v-for="v in tip.values" :key="v.label" class="flex items-center gap-1.5 text-zinc-600">
						<span class="h-0.5 w-2.5 rounded-full" :style="{ background: COLORS[v.tone] }" />{{ v.label }}<span class="ml-auto pl-3 font-medium text-zinc-900 tabular-nums">{{ formatRate(v.value) }}/s</span>
					</p>
				</div>
			</div>
		</div>
	</div>
</template>
