<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { formatNumber, niceTicks, type NumberFormat, type SeriesData } from '../../../../shared/boards';
	import ChartLegend from './ChartLegend.vue';
	import { barPath, seriesColor, textWidth, timeLabel, timeTitle, useSize } from './chartKit';

	/**
	 * Bars. Categories lie as horizontal bars (names readable, the value at each bar's tip), times and
	 * stacks stand as columns on one baseline. Bars are at most 24px thick, 4px rounded at the data
	 * end and square at the baseline, with a 2px gap between touching segments. Hovering a slot lifts
	 * it and lists every series there.
	 */
	const props = defineProps<{ data: SeriesData; format?: NumberFormat; locale: string; stacked?: boolean; name: (key: string) => string }>();

	const box = ref<HTMLElement | null>(null);
	const { width, height } = useSize(box);
	const GAP = 2;
	const horizontal = computed(() => !props.stacked && props.data.xKind === 'category');

	const colored = computed(() => props.data.series.map((s, i) => ({ ...s, color: seriesColor(i, s.key), label: props.name(s.key) })));
	const legend = computed(() => (colored.value.length > 1 ? colored.value.map(s => ({ key: s.key, name: s.label, color: s.color })) : []));
	const count = computed(() => props.data.labels.length);
	const fmt = (v: number | null, compact = false): string => formatNumber(v, props.format, props.locale, compact);

	/** Value domain: the stacked totals (above and below zero), else the single values. */
	const ticks = computed(() => {
		let min = 0;
		let max = 0;
		for (let i = 0; i < count.value; i++) {
			if (props.stacked) {
				let up = 0;
				let down = 0;
				for (const s of props.data.series) {
					const v = s.values[i] ?? 0;
					if (v >= 0) up += v;
					else down += v;
				}
				max = Math.max(max, up);
				min = Math.min(min, down);
			} else
				for (const s of props.data.series) {
					const v = s.values[i];
					if (v !== null) {
						max = Math.max(max, v);
						min = Math.min(min, v);
					}
				}
		}
		return niceTicks(min, max || (min ? 0 : 1));
	});
	const lo = computed(() => ticks.value[0]);
	const hi = computed(() => ticks.value[ticks.value.length - 1]);

	// ---- horizontal: one row per category ----
	const single = computed(() => colored.value.length === 1);
	const bandH = computed(() => (single.value ? 26 : 8 + colored.value.length * 10));
	const barH = computed(() => (single.value ? 14 : 8));
	const labelW = computed(() => Math.min(Math.max(width.value * 0.4, 40), Math.ceil(Math.max(...props.data.labels.map(textWidth), 20)) + 8));
	const valueRoom = computed(() => (single.value ? Math.ceil(Math.max(...colored.value[0].values.map(v => textWidth(fmt(v, true))), 20)) + 8 : 8));
	const trackW = computed(() => Math.max(10, width.value - labelW.value - valueRoom.value));
	const hx = (v: number): number => labelW.value + ((v - lo.value) / (hi.value - lo.value || 1)) * trackW.value;
	const rows = computed(() =>
		horizontal.value
			? props.data.labels.map((label, i) => ({
					i,
					label: label.length > 40 ? `${label.slice(0, 39)}…` : label,
					top: i * bandH.value,
					bars: colored.value.map((s, k) => {
						const v = s.values[i];
						const zero = hx(0);
						const end = v === null ? zero : hx(v);
						const y = i * bandH.value + (bandH.value - (single.value ? barH.value : colored.value.length * (barH.value + GAP) - GAP)) / 2 + k * (barH.value + GAP);
						return {
							key: s.key,
							color: s.color,
							value: v,
							d: v === null ? '' : barPath(Math.min(zero, end), y, Math.abs(end - zero), barH.value, (v ?? 0) >= 0 ? 'right' : 'left'),
							tipX: Math.max(zero, end) + 4,
							tipY: y + barH.value / 2 + 3.5,
						};
					}),
				}))
			: [],
	);
	const totalH = computed(() => count.value * bandH.value);

	// ---- vertical: columns over time or categories ----
	const AXIS = 18;
	const TOP = 6;
	const tickLabels = computed(() => ticks.value.map(v => fmt(v, true)));
	const gutter = computed(() => Math.ceil(Math.max(...tickLabels.value.map(textWidth), 16)) + 6);
	const plotW = computed(() => Math.max(10, width.value - gutter.value - 4));
	const plotH = computed(() => Math.max(20, height.value - AXIS - TOP));
	const vy = (v: number): number => TOP + plotH.value - ((v - lo.value) / (hi.value - lo.value || 1)) * plotH.value;
	const band = computed(() => plotW.value / Math.max(1, count.value));
	const columns = computed(() => {
		if (horizontal.value) return [];
		const k = colored.value.length;
		const barW = props.stacked ? Math.max(1, Math.min(24, band.value * 0.7)) : Math.max(1, Math.min(24, (band.value * 0.8 - (k - 1) * GAP) / k));
		return props.data.labels.map((_l, i) => {
			const left = gutter.value + i * band.value;
			const segments: { key: string; color: string; d: string }[] = [];
			if (props.stacked) {
				const x = left + (band.value - barW) / 2;
				// Positive parts stack upwards, negative ones downwards; the outermost part gets the rounded end.
				for (const sign of [1, -1]) {
					const parts = colored.value.filter(s => (s.values[i] ?? 0) * sign > 0);
					let sum = 0;
					parts.forEach((s, n) => {
						const v = s.values[i]!;
						const from = vy(sum);
						sum += v;
						const to = vy(sum);
						// The 2px gap sits at the inner end of every part after the first.
						const gap = n > 0 ? GAP : 0;
						const y0 = sign > 0 ? to : from + gap;
						const h = Math.abs(to - from) - gap;
						if (h > 0.5) segments.push({ key: s.key, color: s.color, d: barPath(x, y0, barW, h, sign > 0 ? 'up' : 'down', n === parts.length - 1) });
					});
				}
			} else {
				const groupW = k * barW + (k - 1) * GAP;
				colored.value.forEach((s, n) => {
					const v = s.values[i];
					if (v === null || v === 0) return;
					const x = left + (band.value - groupW) / 2 + n * (barW + GAP);
					const top = vy(Math.max(0, v));
					const h = Math.abs(vy(v) - vy(0));
					segments.push({ key: s.key, color: s.color, d: barPath(x, top, barW, h, v >= 0 ? 'up' : 'down') });
				});
			}
			return { i, left, segments };
		});
	});
	const xTicks = computed(() => {
		if (horizontal.value || !count.value) return [];
		const room = Math.max(1, Math.floor(plotW.value / 80));
		const step = Math.max(1, Math.ceil(count.value / room));
		const span = props.data.xKind === 'time' ? (props.data.times[count.value - 1] ?? 0) - (props.data.times[0] ?? 0) : 0;
		const out: { x: number; label: string }[] = [];
		for (let i = 0; i < count.value; i += step) {
			const raw = props.data.xKind === 'time' ? timeLabel(props.data.times[i], span, props.locale) : props.data.labels[i];
			out.push({ x: gutter.value + (i + 0.5) * band.value, label: raw.length > 14 ? `${raw.slice(0, 13)}…` : raw });
		}
		return out;
	});

	// ---- hover: one slot at a time ----
	const hovered = ref<number | null>(null);
	const tip = computed(() => {
		const i = hovered.value;
		if (i === null || i >= count.value) return null;
		const title = props.data.xKind === 'time' ? timeTitle(props.data.times[i], props.locale) : props.data.labels[i];
		const rowsAt = colored.value.map(s => ({ key: s.key, name: s.label, color: s.color, value: s.values[i] }));
		const total = props.stacked && rowsAt.length > 1 ? rowsAt.reduce((sum, r) => sum + (r.value ?? 0), 0) : null;
		if (horizontal.value) return { title, rows: rowsAt, total, left: Math.min(Math.max(labelW.value + trackW.value / 2, 80), width.value - 80), top: i * bandH.value };
		return { title, rows: rowsAt, total, left: Math.min(Math.max(gutter.value + (i + 0.5) * band.value, 80), width.value - 80), top: 0 };
	});
	const dim = (i: number): number => (hovered.value === null || hovered.value === i ? 1 : 0.45);
	const anchor = (tx: number): 'start' | 'middle' | 'end' => (tx < gutter.value + 24 ? 'start' : tx > gutter.value + plotW.value - 24 ? 'end' : 'middle');
</script>

<template>
	<div class="flex h-full flex-col gap-2">
		<ChartLegend v-if="legend.length" :items="legend" mark="rect" />
		<!-- Categories: as many rows as there are, scrolling inside the widget when they do not fit. -->
		<div v-if="horizontal" class="relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
			<div ref="box" class="relative" @pointerleave="hovered = null">
				<svg :width="width" :height="totalH" class="block" role="img" :aria-label="colored.map(s => s.label).join(', ')">
					<line :x1="hx(0) + 0.5" :x2="hx(0) + 0.5" y1="0" :y2="totalH" class="stroke-zinc-300" />
					<g v-for="row in rows" :key="row.i" :opacity="dim(row.i)">
						<text :x="labelW - 8" :y="row.top + bandH / 2 + 3.5" text-anchor="end" class="fill-zinc-600 text-[11px]">{{ row.label }}</text>
						<template v-for="bar in row.bars" :key="bar.key">
							<path v-if="bar.d" :d="bar.d" :fill="bar.color" />
							<text v-if="single && bar.value !== null" :x="bar.tipX" :y="bar.tipY" class="fill-zinc-700 text-[11px] tabular-nums">{{ fmt(bar.value, true) }}</text>
						</template>
						<rect x="0" :y="row.top" :width="width" :height="bandH" fill="transparent" @pointerenter="hovered = row.i" />
					</g>
				</svg>
			</div>
		</div>
		<div v-else ref="box" class="relative min-h-16 flex-1" @pointerleave="hovered = null">
			<svg :width="width" :height="height" class="absolute inset-0 block overflow-visible" role="img" :aria-label="colored.map(s => s.label).join(', ')">
				<g class="text-[10px]">
					<template v-for="(tick, n) in ticks" :key="tick">
						<line :x1="gutter" :x2="gutter + plotW" :y1="vy(tick) + 0.5" :y2="vy(tick) + 0.5" :class="tick === 0 ? 'stroke-zinc-300' : 'stroke-zinc-100'" />
						<text :x="gutter - 6" :y="vy(tick) + 3" text-anchor="end" class="fill-zinc-400 tabular-nums">{{ tickLabels[n] }}</text>
					</template>
					<text v-for="tick in xTicks" :key="tick.x" :x="tick.x" :y="TOP + plotH + 14" :text-anchor="anchor(tick.x)" class="fill-zinc-400 tabular-nums">{{ tick.label }}</text>
				</g>
				<g v-for="column in columns" :key="column.i" :opacity="dim(column.i)">
					<path v-for="segment in column.segments" :key="segment.key" :d="segment.d" :fill="segment.color" />
					<rect :x="column.left" :y="TOP" :width="band" :height="plotH" fill="transparent" @pointerenter="hovered = column.i" />
				</g>
			</svg>
		</div>
		<Teleport to="body">
			<div
				v-if="tip && box"
				class="pointer-events-none fixed z-50 -translate-x-1/2 -translate-y-full rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-[11px] whitespace-nowrap shadow-md"
				:style="{ left: `${box.getBoundingClientRect().left + tip.left}px`, top: `${box.getBoundingClientRect().top + tip.top - 6}px` }"
			>
				<p class="mb-0.5 max-w-64 truncate text-zinc-500">{{ tip.title }}</p>
				<p v-for="row in tip.rows" :key="row.key" class="flex items-center gap-1.5">
					<span class="size-2 shrink-0 rounded-sm" :style="{ background: row.color }" />
					<span class="font-medium text-zinc-900 tabular-nums">{{ fmt(row.value) }}</span>
					<span class="max-w-48 truncate text-zinc-500">{{ row.name }}</span>
				</p>
				<p v-if="tip.total !== null" class="mt-0.5 border-t border-zinc-100 pt-0.5 font-medium text-zinc-900 tabular-nums">{{ fmt(tip.total) }}</p>
			</div>
		</Teleport>
	</div>
</template>
