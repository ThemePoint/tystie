import type { KafkaPayload } from '../../../shared/kafka';
import i18n from '../../i18n';
import { formatCount } from '../../format';

/** A key or value as it is best read: JSON pretty-printed, text as is, binary as a hex dump. */
export function payloadView(p: KafkaPayload): { kind: 'json' | 'text' | 'binary'; text: string } {
	if (p.encoding === 'base64') return { kind: 'binary', text: hexDump(p.text) };
	const trimmed = p.text.trim();
	if (!p.truncated && /^[[{]/.test(trimmed)) {
		try {
			return { kind: 'json', text: JSON.stringify(JSON.parse(trimmed), null, 2) };
		} catch {
			// Not JSON after all.
		}
	}
	return { kind: 'text', text: p.text };
}

/** One line for the list: text squeezed, binary as its first bytes in hex. */
export function payloadSummary(p: KafkaPayload | null): string {
	if (!p) return '';
	if (p.encoding === 'base64')
		return bytesOf(p.text)
			.slice(0, 24)
			.reduce((s, b) => s + b.toString(16).padStart(2, '0') + ' ', '')
			.trim();
	return p.text.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function bytesOf(base64: string): Uint8Array {
	const raw = atob(base64);
	const out = new Uint8Array(raw.length);
	for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
	return out;
}

/** 16 bytes per line: offset, hex, printable characters. */
export function hexDump(base64: string, maxBytes: number = 4096): string {
	const bytes = bytesOf(base64).slice(0, maxBytes);
	const lines: string[] = [];
	for (let at = 0; at < bytes.length; at += 16) {
		const row = bytes.slice(at, at + 16);
		const hex = [...row].map(b => b.toString(16).padStart(2, '0')).join(' ');
		const ascii = [...row].map(b => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '·')).join('');
		lines.push(`${at.toString(16).padStart(6, '0')}  ${hex.padEnd(47)}  ${ascii}`);
	}
	return lines.join('\n');
}

/** Milliseconds as the largest whole unit that fits (7 d, 12 h, 30 min, …). */
export function formatDuration(ms: number): string {
	const units: [number, string][] = [
		[86_400_000, 'd'],
		[3_600_000, 'h'],
		[60_000, 'min'],
		[1000, 's'],
	];
	for (const [size, unit] of units) if (ms >= size && ms % size === 0) return `${formatCount(ms / size)} ${unit}`;
	for (const [size, unit] of units) if (ms >= size) return `${formatCount(Math.round(ms / size))} ${unit}`;
	return `${formatCount(ms)} ms`;
}

/** A time for the message list: date and time to the second. */
export const formatStamp = (ms: number): string => new Date(ms).toLocaleString(i18n.global.locale.value, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** `datetime-local` value for an epoch ms (local time), and back. */
export function toLocalInput(ms: number): string {
	const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
	return d.toISOString().slice(0, 19);
}
export const fromLocalInput = (value: string): number | null => {
	const ms = new Date(value).getTime();
	return Number.isFinite(ms) ? ms : null;
};

/** How far behind a group is, as a dot colour: none, a little, a lot. */
export function lagTone(lag: number | null): string {
	if (lag === null) return 'bg-zinc-300';
	if (lag === 0) return 'bg-emerald-500';
	return lag < 1000 ? 'bg-amber-500' : 'bg-rose-500';
}
