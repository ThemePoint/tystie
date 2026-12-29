import type { BrokerMessage } from '../../../shared/broker';
import { formatCount } from '../../format';

/** Messages per second: whole numbers from 10 on, one decimal below, "0" when nothing moves. */
export function formatRate(rate: number): string {
	if (!rate) return '0';
	return rate >= 10 ? formatCount(Math.round(rate)) : new Intl.NumberFormat(undefined, { maximumFractionDigits: 1, minimumFractionDigits: rate < 1 ? 1 : 0 }).format(rate);
}

/** A message body as it is best read: JSON pretty-printed, text as is, binary as a note. */
export function bodyOf(message: BrokerMessage): { kind: 'json' | 'text' | 'binary'; text: string } {
	if (message.encoding === 'base64') return { kind: 'binary', text: message.payload };
	const type = String(message.properties.content_type ?? '');
	const trimmed = message.payload.trim();
	if (/json/.test(type) || /^[[{]/.test(trimmed)) {
		try {
			return { kind: 'json', text: JSON.stringify(JSON.parse(trimmed), null, 2) };
		} catch {
			// Not JSON after all.
		}
	}
	return { kind: 'text', text: message.payload };
}

/** First line of a body, for the list. */
export function summaryOf(message: BrokerMessage): string {
	if (message.encoding === 'base64') return '';
	return message.payload.replace(/\s+/g, ' ').trim().slice(0, 200);
}

export type BrokerHealth = 'ok' | 'waiting' | 'stopped' | 'idle';
/**
 * How a queue is doing at a glance: stopped (not running), waiting (messages pile up and nobody
 * reads them), ok (someone reads, or messages move) or idle (empty and quiet). A stream keeps its
 * messages by design, so its count alone never means "waiting".
 */
export function healthOf(q: { state: string; type: string; ready: number; consumers: number; inRate?: number; outRate?: number }): BrokerHealth {
	if (q.state !== 'running') return 'stopped';
	if (q.ready > 0 && !q.consumers && q.type !== 'stream') return 'waiting';
	if (q.consumers || q.inRate || q.outRate) return 'ok';
	return 'idle';
}
export const HEALTH_DOT: Record<BrokerHealth, string> = { ok: 'bg-emerald-500', waiting: 'bg-amber-500', stopped: 'bg-rose-500', idle: 'bg-zinc-300' };
