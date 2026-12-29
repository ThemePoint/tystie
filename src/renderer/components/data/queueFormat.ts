import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';

/** Whether the queue view shows its throughput chart (off until turned on; kept across restarts). */
export const showThroughput = ref<boolean>(localStorage.getItem('querynook.queueThroughput') === '1');
watch(showThroughput, value => localStorage.setItem('querynook.queueThroughput', value ? '1' : '0'));

/** Times, durations and job data as the queue views show them. */
export function useQueueFormat() {
	const { locale } = useI18n();
	const relative = computed(() => new Intl.RelativeTimeFormat(locale.value, { numeric: 'auto', style: 'short' }));
	function ago(iso: string | null): string {
		if (!iso) return '';
		const seconds = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
		const abs = Math.abs(seconds);
		if (abs < 60) return relative.value.format(seconds, 'second');
		if (abs < 3600) return relative.value.format(Math.round(seconds / 60), 'minute');
		if (abs < 86400) return relative.value.format(Math.round(seconds / 3600), 'hour');
		return relative.value.format(Math.round(seconds / 86400), 'day');
	}
	/** Time of day, with the date when it is not today. */
	function time(iso: string): string {
		const d = new Date(iso);
		const today = d.toDateString() === new Date().toDateString();
		return today ? d.toLocaleTimeString(locale.value) : d.toLocaleString(locale.value, { dateStyle: 'short', timeStyle: 'medium' });
	}
	const absolute = (iso: string | null): string => (iso ? new Date(iso).toLocaleString(locale.value, { dateStyle: 'short', timeStyle: 'medium' }) : '');
	function span(from: string | null, to: string | null): string {
		if (!from || !to) return '';
		const ms = new Date(to).getTime() - new Date(from).getTime();
		if (ms < 1000) return `${ms} ms`;
		if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
		if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
		return `${Math.floor(ms / 3_600_000)} h ${Math.round((ms % 3_600_000) / 60_000)} min`;
	}
	/** The data in one line, for the list: `to: a@b.c, template: welcome`. */
	function preview(text: string | null): string {
		if (!text) return '';
		try {
			const value = JSON.parse(text) as unknown;
			if (value && typeof value === 'object' && !Array.isArray(value))
				return Object.entries(value as Record<string, unknown>)
					.map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
					.join(', ');
		} catch {
			// not JSON: as it is
		}
		return text;
	}
	function pretty(text: string | null): string {
		if (text === null) return '';
		try {
			return JSON.stringify(JSON.parse(text), null, 2);
		} catch {
			return text;
		}
	}

	/** A duration in ms, short: `15 min`, `2 h`, `1 d 6 h`, `30 s`. */
	function duration(ms: number): string {
		const parts: string[] = [];
		const units: [string, number][] = [
			['d', 86_400_000],
			['h', 3_600_000],
			['min', 60_000],
			['s', 1000],
		];
		let rest = ms;
		for (const [unit, size] of units) {
			const n = Math.floor(rest / size);
			if (n > 0) parts.push(`${n} ${unit}`);
			rest -= n * size;
			if (parts.length === 2) break;
		}
		return parts.join(' ') || `${ms} ms`;
	}

	return { ago, time, absolute, span, duration, preview, pretty };
}
