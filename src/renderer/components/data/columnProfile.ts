import type { CellValue } from '../../../shared/ipc';
import { bucketBound, PROFILE_BUCKETS, PROFILE_TOP, type ColumnProfile, type ProfileBucket, type ProfileKind } from '../../../shared/inspect';
import type { CellKind } from './cellKinds';

/** How the grid's kind of a column is profiled. */
export const profileKindOf = (kind: CellKind): ProfileKind => (kind === 'number' ? 'number' : kind === 'time' ? 'time' : kind === 'text' ? 'text' : 'other');

/** Seconds since 1970 of a time value (dates and timestamps as the databases write them); NaN when unreadable. */
function epoch(value: string): number {
	const iso = /^\d{4}-\d{2}-\d{2} /.test(value) ? value.replace(' ', 'T') : value;
	// A zone like +00 is not ISO: +00:00 is.
	const zoned = iso.replace(/([+-]\d{2})$/, '$1:00');
	const ms = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(zoned) || /^\d{4}-\d{2}-\d{2}$/.test(zoned) ? zoned : `${zoned}Z`);
	return ms / 1000;
}

/** `YYYY-MM-DD HH:MM:SS` (UTC) of seconds since 1970. */
const timeText = (seconds: number): string => new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ');

/**
 * The profile of loaded values (console results): the same numbers the server computes for tables,
 * here over every row in memory. One pass for counts, then the top values and buckets.
 */
export function profileValues(values: (CellValue | undefined)[], kind: ProfileKind): ColumnProfile {
	const started = performance.now();
	const counts = new Map<string, number>();
	let nulls = 0;
	let lo = Infinity;
	let hi = -Infinity;
	let sum = 0;
	let lowText: string | undefined;
	let highText: string | undefined;
	let lenMin = Infinity;
	let lenMax = 0;
	let lenSum = 0;
	const numbers: number[] = [];
	for (const value of values) {
		if (value === null || value === undefined) {
			nulls++;
			continue;
		}
		counts.set(value, (counts.get(value) ?? 0) + 1);
		if (kind === 'number' || kind === 'time') {
			const n = kind === 'number' ? Number(value) : epoch(value);
			if (!Number.isFinite(n)) continue;
			numbers.push(n);
			sum += n;
			if (n < lo) {
				lo = n;
				lowText = value;
			}
			if (n > hi) {
				hi = n;
				highText = value;
			}
		} else if (kind === 'text') {
			const length = [...value].length;
			lenMin = Math.min(lenMin, length);
			lenMax = Math.max(lenMax, length);
			lenSum += length;
		}
	}
	const nonNull = values.length - nulls;
	const top = [...counts]
		.sort((a, b) => b[1] - a[1])
		.slice(0, PROFILE_TOP)
		.map(([value, count]) => ({ value, count }));
	const profile: ColumnProfile = { kind, rows: values.length, nulls, distinct: counts.size, sampled: false, top, durationMs: 0 };
	if (numbers.length) {
		const mean = sum / numbers.length;
		Object.assign(profile, { min: lowText, max: highText, avg: kind === 'time' ? timeText(mean) : String(mean) });
		if (hi > lo) profile.histogram = histogram(numbers, lo, hi, kind);
	}
	if (kind === 'text' && nonNull > 0) profile.length = { min: lenMin, max: lenMax, avg: lenSum / nonNull };
	profile.durationMs = Math.round(performance.now() - started);
	return profile;
}

function histogram(numbers: number[], lo: number, hi: number, kind: ProfileKind): ProfileBucket[] {
	const small = kind === 'number' && Number.isInteger(lo) && Number.isInteger(hi) && hi - lo < PROFILE_BUCKETS;
	const buckets = small ? hi - lo + 1 : PROFILE_BUCKETS;
	const width = small ? 1 : (hi - lo) / PROFILE_BUCKETS;
	const out: ProfileBucket[] = Array.from({ length: buckets }, (_x, i) => ({ from: bucketBound(lo + i * width, kind, width), to: bucketBound(small ? lo + i : lo + (i + 1) * width, kind, width), count: 0 }));
	for (const n of numbers) out[Math.min(buckets - 1, Math.floor((n - lo) / width))].count++;
	return out;
}

/** Numbers as the locale writes them, at most 4 decimals (averages); other values as they are. */
export function formatStat(value: string | undefined, kind: ProfileKind, locale: string): string {
	if (value === undefined) return '–';
	if (kind !== 'number') return value.replace(/\.\d+(?=[+-]\d{2}|$)/, '');
	const n = Number(value);
	return Number.isFinite(n) ? n.toLocaleString(locale, { maximumFractionDigits: 4 }) : value;
}
