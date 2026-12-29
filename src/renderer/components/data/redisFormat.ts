/** How the Redis key browser shows types and TTLs (shared by the key list and the key detail). */

const LABELS: Record<string, string> = { string: 'String', hash: 'Hash', list: 'List', set: 'Set', zset: 'Sorted set', stream: 'Stream', 'ReJSON-RL': 'JSON' };
const SHORT: Record<string, string> = { string: 'STR', hash: 'HASH', list: 'LIST', set: 'SET', zset: 'ZSET', stream: 'STRM', 'ReJSON-RL': 'JSON' };
const TONES: Record<string, string> = {
	string: 'bg-sky-50 text-sky-700',
	hash: 'bg-violet-50 text-violet-700',
	list: 'bg-amber-50 text-amber-700',
	set: 'bg-emerald-50 text-emerald-700',
	zset: 'bg-teal-50 text-teal-700',
	stream: 'bg-rose-50 text-rose-700',
	'ReJSON-RL': 'bg-orange-50 text-orange-700',
};

export const redisTypeLabel = (type: string): string => LABELS[type] ?? type;
export const redisTypeShort = (type: string): string => SHORT[type] ?? type.slice(0, 4).toUpperCase();
export const redisTypeTone = (type: string): string => TONES[type] ?? 'bg-zinc-100 text-zinc-600';

/** Seconds as the two biggest units: `45s`, `59m 59s`, `1h 30m`, `2d 4h`. */
export function ttlText(seconds: number): string {
	const units: [number, string][] = [
		[86400, 'd'],
		[3600, 'h'],
		[60, 'm'],
		[1, 's'],
	];
	const parts: string[] = [];
	let rest = seconds;
	for (const [size, unit] of units) {
		const n = Math.floor(rest / size);
		if (n > 0 || (unit === 's' && parts.length === 0)) parts.push(`${n}${unit}`);
		rest -= n * size;
		if (parts.length === 2) break;
	}
	return parts.join(' ');
}
