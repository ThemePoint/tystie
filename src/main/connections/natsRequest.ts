import { KV_KEY, NATS_BROWSE_MAX, NATS_OPS, NATS_PUBLISH_MAX_BYTES, SUBJECT, TAIL_MAX, type NatsBrowseFrom, type NatsHeader, type NatsRequest } from '../../shared/nats';

/**
 * Checks what the renderer sends to the NATS dashboard's handler (see shared/nats) before main acts on
 * it; throws with a short reason otherwise.
 */

const text = (v: unknown, max: number = 255): v is string => typeof v === 'string' && v.length <= max;
const name = (v: unknown): v is string => text(v) && v.length > 0 && !/[\s.*>]/.test(v);
const whole = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const subject = (v: unknown): v is string => typeof v === 'string' && SUBJECT.test(v);
/** Publishing needs a concrete subject: no wildcards. */
const concrete = (v: unknown): v is string => subject(v) && !v.split('.').some(t => t === '*' || t === '>' || !t);
/** Epoch ms between 2000 and 2100. */
const time = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 946_684_800_000 && (v as number) <= 4_102_444_800_000;

function checkHeaders(list: unknown): asserts list is NatsHeader[] {
	if (!Array.isArray(list) || list.length > 100 || list.some(h => !h || !text(h.key) || !/^[!-9;-~]+$/.test(h.key) || !text(h.value, 64 * 1024) || /[\r\n]/.test(h.value))) throw new Error('Unknown headers');
}

function checkMessage(r: { subject: unknown; payload: unknown; headers: unknown }): void {
	if (!concrete(r.subject)) throw new Error('Enter a subject without wildcards');
	if (typeof r.payload !== 'string') throw new Error('Unknown payload');
	checkHeaders(r.headers);
	const size = Buffer.byteLength(r.payload) + (r.headers as NatsHeader[]).reduce((n, h) => n + Buffer.byteLength(h.key) + Buffer.byteLength(h.value), 0);
	if (size > NATS_PUBLISH_MAX_BYTES) throw new Error(`The message is too large (at most ${NATS_PUBLISH_MAX_BYTES / 1024 / 1024} MB)`);
}

export function checkNatsRequest(request: unknown): NatsRequest {
	const r = request as NatsRequest | null;
	if (!r || typeof r !== 'object' || !(NATS_OPS as readonly string[]).includes(r.op)) throw new Error('Unknown request');
	switch (r.op) {
		case 'overview':
			break;
		case 'stream':
			if (!name(r.name)) throw new Error('Unknown stream');
			break;
		case 'browse': {
			if (!name(r.stream)) throw new Error('Unknown stream');
			if (r.subject !== null && !subject(r.subject)) throw new Error('Unknown subject');
			if (!whole(r.limit, 1, NATS_BROWSE_MAX)) throw new Error('Message count out of range');
			const start = r.start as NatsBrowseFrom | null;
			if (!start || typeof start !== 'object' || !['latest', 'earliest', 'seq', 'time'].includes(start.from)) throw new Error('Unknown start');
			if (start.from === 'seq' && !whole(start.seq, 1, Number.MAX_SAFE_INTEGER)) throw new Error('The sequence must be a whole number from 1');
			if (start.from === 'time' && !time(start.time)) throw new Error('Unknown point in time');
			break;
		}
		case 'deleteMessage':
			if (!name(r.stream)) throw new Error('Unknown stream');
			if (!whole(r.seq, 1, Number.MAX_SAFE_INTEGER)) throw new Error('Unknown sequence');
			break;
		case 'purge':
			if (!name(r.stream)) throw new Error('Unknown stream');
			if (r.subject !== null && !subject(r.subject)) throw new Error('Unknown subject');
			break;
		case 'publish':
			checkMessage(r);
			if (typeof r.jetstream !== 'boolean') throw new Error('Unknown request');
			break;
		case 'request':
			checkMessage(r);
			if (!whole(r.timeoutMs, 100, 60_000)) throw new Error('Timeout out of range');
			break;
		case 'tailStart':
			if (!subject(r.subject)) throw new Error('Enter a subject');
			if (r.queue !== null && !name(r.queue)) throw new Error('Unknown queue group');
			if (!whole(r.max, 1, TAIL_MAX)) throw new Error('Message count out of range');
			break;
		case 'tailRead':
			if (!text(r.id, 64) || !whole(r.after, 0, Number.MAX_SAFE_INTEGER)) throw new Error('Unknown subscription');
			break;
		case 'tailStop':
			if (!text(r.id, 64)) throw new Error('Unknown subscription');
			break;
		case 'kvKeys':
			if (!name(r.bucket)) throw new Error('Unknown bucket');
			if (r.filter !== null && !subject(r.filter)) throw new Error('Unknown key filter');
			break;
		case 'kvGet':
		case 'kvDelete':
		case 'kvPut':
			if (!name(r.bucket)) throw new Error('Unknown bucket');
			if (!text(r.key, 1024) || !KV_KEY.test(r.key) || r.key.startsWith('.') || r.key.endsWith('.')) throw new Error('Keys may only hold letters, digits and - _ = . /');
			if (r.op === 'kvPut' && (typeof r.value !== 'string' || Buffer.byteLength(r.value) > NATS_PUBLISH_MAX_BYTES)) throw new Error('Unknown value');
			if (r.op === 'kvDelete' && typeof r.purge !== 'boolean') throw new Error('Unknown request');
			break;
		case 'objects':
			if (!name(r.bucket)) throw new Error('Unknown bucket');
			break;
		case 'objectDownload':
			if (!name(r.bucket)) throw new Error('Unknown bucket');
			if (!text(r.name, 1024) || !r.name) throw new Error('Unknown object');
			break;
	}
	return r;
}
