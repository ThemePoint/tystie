import { useI18n } from 'vue-i18n';
import type { KvAttention, KvMetric } from '../../../shared/kvStore';
import { formatBytes, formatCount, formatDuration, formatPercent } from '../../format';

/** How the key/value pages show numbers, columns and findings (Memcached, etcd, Consul); `ns` the texts' namespace (searchPlatforms for the search engines). */
export function useKvFormat(ns: string = 'kvstore') {
	const { t, te } = useI18n();

	function metricValue(m: Pick<KvMetric, 'value' | 'unit' | 'max'>): string {
		const value = typeof m.value === 'number' ? m.value : Number.NaN;
		switch (m.unit) {
			case 'count':
				return m.max ? t(`${ns}.ofMax`, { value: formatCount(value), max: formatCount(m.max) }) : formatCount(value);
			case 'bytes':
				return m.max ? t(`${ns}.ofMax`, { value: formatBytes(value), max: formatBytes(m.max) }) : formatBytes(value);
			case 'ratio':
				return formatPercent(value);
			case 'seconds':
				return formatDuration(value * 1000);
			case 'time':
				return new Date(value).toLocaleString();
			default:
				return String(m.value);
		}
	}
	const metricLabel = (m: { id: string }): string => (te(`${ns}.metrics.${m.id}`) ? t(`${ns}.metrics.${m.id}`) : m.id);
	/** A share for a bar under the number (memory of its limit). */
	const metricShare = (m: Pick<KvMetric, 'value' | 'max'>): number | null => (m.max && typeof m.value === 'number' ? Math.min(1, m.value / m.max) : null);

	const columnLabel = (column: string): string => (te(`${ns}.columns.${column}`) ? t(`${ns}.columns.${column}`) : column);
	const tableLabel = (id: string): string => (te(`${ns}.tables.${id}`) ? t(`${ns}.tables.${id}`) : id);

	function attentionLabel(a: { kind: string; n: number }): string {
		if (a.kind === 'memoryFull' || a.kind === 'heapFull') return t(`${ns}.attention.${a.kind}`, { share: formatPercent(a.n) });
		return t(`${ns}.attention.${a.kind}`, { n: formatCount(a.n) }, a.n);
	}

	return { metricValue, metricLabel, metricShare, columnLabel, tableLabel, attentionLabel };
}

export const KV_TONE: Record<KvAttention['tone'], string> = { danger: 'bg-rose-500', warn: 'bg-amber-500', quiet: 'bg-zinc-300' };

/** A TTL as typed: seconds (`90`) or a duration (`1h 30m`, `2d`); empty or 0: none (null); undefined: not a duration. */
export function parseTtl(text: string): number | null | undefined {
	const v = text.trim().toLowerCase();
	if (v === '' || v === '0' || v === '-1') return null;
	if (/^\d+$/.test(v)) return Number(v);
	const m = /^(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?\s*(?:(\d+)\s*s)?$/.exec(v);
	if (!m || !m.slice(1).some(Boolean)) return undefined;
	const [d, h, min, s] = m.slice(1).map(x => Number(x ?? 0));
	return d * 86_400 + h * 3_600 + min * 60 + s;
}
