import { useI18n } from 'vue-i18n';
import type { BtFamily } from '../../../shared/bigtable';

/** Bigtable's cell times (epoch microseconds) for the browser, and the families' policies in words. */

/** Local date and time to the millisecond; 0 (no timestamp, e.g. counters written without one) as `0`. */
export function cellTime(micros: number): string {
	if (!micros) return '0';
	const d = new Date(Math.floor(micros / 1000));
	if (Number.isNaN(d.getTime())) return String(micros);
	const pad = (n: number, w: number = 2): string => String(n).padStart(w, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/**
 * A typed timestamp as epoch microseconds: a date and time (ISO, local without a zone), or a number
 * (13 digits and fewer: milliseconds, more: microseconds). undefined: not a time.
 */
export function parseCellTime(text: string): number | undefined {
	const s = text.trim();
	if (/^\d+$/.test(s)) {
		const n = Number(s);
		return s.length <= 13 ? n * 1000 : n;
	}
	const ms = Date.parse(s.includes(' ') && !s.includes('T') ? s.replace(' ', 'T') : s);
	return Number.isNaN(ms) ? undefined : ms * 1000;
}

/** A family's garbage collection policy in words: "keeps up to 3 versions", "keeps 30 days", "keeps everything". */
export function useGcText(): (family: BtFamily) => string {
	const { t } = useI18n();
	const age = (s: number): string => (s % 86_400 === 0 ? t('bigtable.gc.days', { n: s / 86_400 }, s / 86_400) : s % 3600 === 0 ? t('bigtable.gc.hours', { n: s / 3600 }, s / 3600) : t('bigtable.gc.seconds', { n: s }, s));
	return family => {
		// No parts (a main process from before they existed): the rule as cbt writes it.
		if (!family.gc) return family.gcRule;
		const { versions, ageSeconds, join, complex } = family.gc;
		if (complex) return t('bigtable.gc.custom', { rule: family.gcRule });
		const v = versions !== null ? t('bigtable.gc.versions', { n: versions }, versions) : '';
		const a = ageSeconds !== null ? t('bigtable.gc.age', { age: age(ageSeconds) }) : '';
		if (v && a) return t(join === 'or' ? 'bigtable.gc.either' : 'bigtable.gc.both', { versions: v, age: a });
		return v || a || t('bigtable.gc.all');
	};
}
