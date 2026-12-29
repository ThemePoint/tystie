import { onBeforeUnmount, ref, watch, type Ref } from 'vue';
import { OTHER_KEY, SERIES_MAX } from '../../../../shared/boards';
import '../boardPalette.css';

/** Size of an element, kept up to date (charts draw as large as their box). */
export function useSize(el: Ref<HTMLElement | null>): { width: Ref<number>; height: Ref<number> } {
	const width = ref<number>(0);
	const height = ref<number>(0);
	const observer = new ResizeObserver(([entry]) => {
		width.value = entry.contentRect.width;
		height.value = entry.contentRect.height;
	});
	watch(el, (next, old) => {
		if (old) observer.unobserve(old);
		if (next) observer.observe(next);
	});
	onBeforeUnmount(() => observer.disconnect());
	return { width, height };
}

/** A series' colour: slot by its place (fixed order, never cycled), grey for "Other". */
export const seriesColor = (index: number, key: string): string => (key === OTHER_KEY ? 'var(--series-other)' : `var(--series-${(index % SERIES_MAX) + 1})`);

/**
 * A bar: square at the baseline, 4px rounded at the data end. `toward` is where the data end points.
 */
export function barPath(x: number, y: number, w: number, h: number, toward: 'up' | 'down' | 'right' | 'left', rounded: boolean = true): string {
	if (w <= 0 || h <= 0) return '';
	const r = rounded ? Math.min(4, w / 2, h / 2) : 0;
	switch (toward) {
		case 'up':
			return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
		case 'down':
			return `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`;
		case 'right':
			return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
		case 'left':
			return `M${x + w},${y}H${x + r}Q${x},${y} ${x},${y + r}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w}Z`;
	}
}

/** Time ticks across a domain, labelled by what the span needs (times, days, months). */
export function timeTicks(from: number, to: number, count: number, locale: string): { at: number; label: string }[] {
	if (!(to > from)) return Number.isFinite(from) ? [{ at: from, label: timeLabel(from, 0, locale) }] : [];
	const n = Math.max(2, count);
	const span = to - from;
	return Array.from({ length: n }, (_v, i) => {
		const at = from + (span * i) / (n - 1);
		return { at, label: timeLabel(at, span, locale) };
	});
}

const DAY = 86_400_000;
export function timeLabel(at: number, span: number, locale: string): string {
	const d = new Date(at);
	if (span && span < 2 * DAY) return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
	if (!span || span < 400 * DAY) return d.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
	return d.toLocaleDateString(locale, { month: 'short', year: 'numeric' });
}

/** A full date (and time where it has one) for tooltips. */
export function timeTitle(at: number, locale: string): string {
	const d = new Date(at);
	const midnight = d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0;
	return midnight ? d.toLocaleDateString(locale, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : d.toLocaleString(locale, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Rough text width at 11px, to size the axis gutter without measuring the DOM. */
export const textWidth = (text: string): number => text.length * 6.2 + 2;
