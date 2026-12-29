import i18n from './i18n';

// Number formatting follows the UI language (1,234 vs. 1.234).
const locale = (): string => i18n.global.locale.value;

export const formatCount = (n: number): string => new Intl.NumberFormat(locale()).format(n);
export const formatCompact = (n: number): string => new Intl.NumberFormat(locale(), { notation: 'compact', maximumFractionDigits: 1 }).format(n);

export function formatBytes(bytes: number): string {
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${value.toLocaleString(locale(), { maximumFractionDigits: value < 10 ? 1 : 0 })} ${units[unit]}`;
}

/** Date and time, short, in the UI language ("28.12.2026, 14:05"). */
export const formatDateTime = (iso: string): string => new Date(iso).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' });

/** A duration, short and exact enough: "840 ms", "12,4 s", "3 min 05 s", "2 h 10 min"; null: "–". */
export function formatDuration(ms: number | null | undefined): string {
	if (ms === null || ms === undefined) return '–';
	const n = (v: number, digits: number): string => v.toLocaleString(locale(), { maximumFractionDigits: digits });
	if (ms < 1) return `${n(ms, 2)} ms`;
	if (ms < 1000) return `${Math.round(ms)} ms`;
	if (ms < 60_000) return `${n(ms / 1000, 1)} s`;
	const s = Math.floor(ms / 1000);
	if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
	return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} min`;
}

/** A ratio 0..1 as percent, with a decimal where it matters ("99,4 %"). */
export const formatPercent = (ratio: number): string => `${(ratio * 100).toLocaleString(locale(), { maximumFractionDigits: ratio > 0.999 && ratio < 1 ? 2 : 1 })} %`;
