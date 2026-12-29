<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { formatNumber, niceTicks, type NumberFormat, type SeriesData } from '../../../../shared/boards';
	import ChartLegend from './ChartLegend.vue';
	import { seriesColor, textWidth, timeTicks, timeTitle, useSize } from './chartKit';

	/**
	 * Lines (or areas: the line over a 10 % wash) over time or over categories in the query's order.
	 * One y-axis from zero. Hovering snaps a crosshair to the nearest point and lists every series there.
	 */
	const props = defineProps<{ data: SeriesData; format?: NumberFormat; locale: string; area?: boolean; name: (key: string) => string }>();

	const box = ref<HTMLElement | null>(null);
	const { width, height } = useSize(box);
	const AXIS = 18;
	const RIGHT = 6;
	const TOP = 6;

	const colored = computed(() => props.data.series.map((s, i) => ({ ...s, color: seriesColor(i, s.key), label: props.name(s.key) })));
	const legend = computed(() => (colored.value.length > 1 ? colored.value.map(s => ({ key: s.key, name: s.label, color: s.color })) : []));

	const ticks = computed(() => {
		const all = props.data.series.flatMap(s => s.values.filter((v): v is number => v !== null));
		return niceTicks(all.length ? Math.min(...all) : 0, all.length ? Math.max(...all) : 1);
	});
	const tickLabels = computed(() => ticks.value.map(v => formatNumber(v, props.format, props.locale, true)));
	const gutter = computed(() => Math.ceil(Math.max(...tickLabels.value.map(textWidth), 16)) + 6);
	const plotWidth = computed(() => Math.max(10, width.value - gutter.value - RIGHT));
	const plotHeight = computed(() => Math.max(20, height.value - AXIS - TOP));

	const lo = computed(() => ticks.value[0]);
	const hi = computed(() => ticks.value[ticks.value.length - 1]);
	const y = (v: number): number => TOP + plotHeight.value - ((v - lo.value) / (hi.value - lo.value || 1)) * plotHeight.value;
	const count = computed(() => props.data.labels.length);
	const t0 = computed(() => props.data.times[0] ?? 0);
	const t1 = computed(() => props.data.times[count.value - 1] ?? 0);
	function x(i: number): number {
		if (count.value <= 1) return gutter.value + plotWidth.value / 2;
		if (props.data.xKind === 'time' && t1.value > t0.value) return gutter.value + ((props.data.times[i] - t0.value) / (t1.value - t0.value)) * plotWidth.value;
		return gutter.value + (i / (count.value - 1)) * plotWidth.value;
	}

	/** Paths per series; a null value breaks the line. */
	const paths = computed(() =>
		colored.value.map(s => {
			let line = '';
			let fill = '';
			let run: [number, number][] = [];
			const base = y(Math.max(lo.value, Math.min(0, hi.value)));
			const flush = (): void => {
				if (!run.length) return;
				line += run.map(([px, py], i) => `${i ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`).join('');
				fill += `M${run[0][0].toFixed(1)},${base}${run.map(([px, py]) => `L${px.toFixed(1)},${py.toFixed(1)}`).join('')}L${run[run.length - 1][0].toFixed(1)},${base}Z`;
				run = [];
			};
			s.values.forEach((v, i) => (v === null ? flush() : run.push([x(i), y(v)])));
			flush();
			// A point without neighbours shows as a dot.
			const lonely = s.values.map((v, i) => (v !== null && (s.values[i - 1] ?? null) === null && (s.values[i + 1] ?? null) === null ? i : -1)).filter(i => i >= 0);
			return { ...s, line, fill, lonely };
		}),
	);

	const xTicks = computed(() => {
		const room = Math.max(2, Math.floor(plotWidth.value / 90));
		if (props.data.xKind === 'time' && count.value > 1)
			return timeTicks(t0.value, t1.value, Math.min(room, count.value), props.locale).map(tick => ({ x: gutter.value + ((tick.at - t0.value) / (t1.value - t0.value || 1)) * plotWidth.value, label: tick.label }));
		const step = Math.max(1, Math.ceil(count.value / room));
		const out: { x: number; label: string }[] = [];
		for (let i = 0; i < count.value; i += step) out.push({ x: x(i), label: props.data.labels[i].length > 14 ? `${props.data.labels[i].slice(0, 13)}…` : props.data.labels[i] });
		return out;
	});
	const anchor = (tx: number): 'start' | 'middle' | 'end' => (tx < gutter.value + 30 ? 'start' : tx > gutter.value + plotWidth.value - 30 ? 'end' : 'middle');

	// ---- hover ----
	const hovered = ref<number | null>(null);
	function onMove(event: PointerEvent): void {
		if (!box.value || !count.value) return;
		const left = event.clientX - box.value.getBoundingClientRect().left;
		let best = 0;
		for (let i = 1; i < count.value; i++) if (Math.abs(x(i) - left) < Math.abs(x(best) - left)) best = i;
		hovered.value = best;
	}
	const tip = computed(() => {
		const i = hovered.value;
		if (i === null || i >= count.value) return null;
		const at = x(i);
		return {
			x: at,
			left: Math.min(Math.max(at, 80), width.value - 80),
			title: props.data.xKind === 'time' ? timeTitle(props.data.times[i], props.locale) : props.data.labels[i],
			rows: colored.value.map(s => ({ key: s.key, name: s.label, color: s.color, value: s.values[i], y: s.values[i] === null ? null : y(s.values[i]!) })),
		};
	});
	const aria = computed(() => colored.value.map(s => `${s.label}: ${s.values.length} points`).join(', '));
</script>

<template>
	<div class="flex h-full flex-col gap-2">
		<ChartLegend v-if="legend.length" :items="legend" mark="line" />
		<div ref="box" class="relative min-h-16 flex-1" @pointermove="onMove" @pointerleave="hovered = null">
			<svg :width="width" :height="height" class="absolute inset-0 block overflow-visible" role="img" :aria-label="aria">
				<g class="text-[10px]">
					<template v-for="(tick, i) in ticks" :key="tick">
						<line :x1="gutter" :x2="gutter + plotWidth" :y1="y(tick) + 0.5" :y2="y(tick) + 0.5" :class="tick === 0 ? 'stroke-zinc-300' : 'stroke-zinc-100'" />
						<text :x="gutter - 6" :y="y(tick) + 3" text-anchor="end" class="fill-zinc-400 tabular-nums">{{ tickLabels[i] }}</text>
					</template>
					<text v-for="tick in xTicks" :key="tick.x" :x="tick.x" :y="TOP + plotHeight + 14" :text-anchor="anchor(tick.x)" class="fill-zinc-400 tabular-nums">{{ tick.label }}</text>
				</g>
				<template v-for="p in [...paths].reverse()" :key="p.key">
					<path v-if="area" :d="p.fill" :fill="p.color" fill-opacity="0.1" />
					<path :d="p.line" fill="none" :stroke="p.color" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
					<circle v-for="i in p.lonely" :key="i" :cx="x(i)" :cy="y(p.values[i]!)" r="4" :fill="p.color" class="stroke-white" stroke-width="2" />
				</template>
				<template v-if="tip">
					<line :x1="tip.x" :x2="tip.x" :y1="TOP" :y2="TOP + plotHeight" class="stroke-zinc-300" />
					<template v-for="row in tip.rows" :key="row.key">
						<circle v-if="row.y !== null" :cx="tip.x" :cy="row.y" r="4" :fill="row.color" class="stroke-white" stroke-width="2" />
					</template>
				</template>
			</svg>
			<div v-if="tip" class="pointer-events-none absolute bottom-full z-20 mb-1 -translate-x-1/2 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] whitespace-nowrap shadow-md" :style="{ left: `${tip.left}px` }">
				<p class="mb-0.5 text-zinc-500">{{ tip.title }}</p>
				<p v-for="row in tip.rows" :key="row.key" class="flex items-center gap-1.5">
					<span class="h-0.5 w-2.5 shrink-0 rounded-full" :style="{ background: row.color }" />
					<span class="font-medium text-zinc-900 tabular-nums">{{ formatNumber(row.value, format, locale) }}</span>
					<span class="max-w-48 truncate text-zinc-500">{{ row.name }}</span>
				</p>
			</div>
		</div>
	</div>
</template>
