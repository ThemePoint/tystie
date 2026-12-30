import { CLOUD_QUEUE_OPS, CQ_PEEK_MAX, CQ_POSITIONS, CQ_RESUBMIT_MAX, CQ_SEND_MAX_BYTES, cqNode, type CloudQueueRequest, type CqOutgoing } from '../../shared/cloudQueue';

/**
 * Checks what the renderer sends to the cloud queue dashboard's handler (see shared/cloudQueue)
 * before main acts on it; throws with a short reason otherwise.
 */

const text = (v: unknown, max: number = 255): v is string => typeof v === 'string' && v.length <= max;
const optionalText = (v: unknown, max: number = 255): boolean => v === undefined || text(v, max);
const whole = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
/** Epoch ms between 2000 and 2100. */
const time = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 946_684_800_000 && (v as number) <= 4_102_444_800_000;

function checkTable(table: unknown): void {
	if (!text(table, 1024) || !cqNode(table)?.name) throw new Error('Unknown queue, topic or subscription');
}

function checkMessage(m: unknown): asserts m is CqOutgoing {
	const message = m as CqOutgoing | null;
	if (!message || typeof message !== 'object' || typeof message.body !== 'string') throw new Error('Unknown message');
	if (!Array.isArray(message.attributes) || message.attributes.length > 100 || message.attributes.some(a => !a || !text(a.key, 256) || !a.key || typeof a.value !== 'string')) throw new Error('Unknown attributes');
	for (const field of ['groupId', 'dedupId', 'orderingKey', 'contentType', 'subject', 'correlationId', 'sessionId', 'messageId', 'partitionKey', 'explicitHashKey'] as const)
		if (!optionalText(message[field], 1024)) throw new Error(`Unknown ${field}`);
	if (message.delaySeconds !== undefined && !whole(message.delaySeconds, 0, 900)) throw new Error('The delay must be 0 to 900 seconds');
	const size = Buffer.byteLength(message.body) + message.attributes.reduce((n, a) => n + Buffer.byteLength(a.key) + Buffer.byteLength(a.value), 0);
	if (size > CQ_SEND_MAX_BYTES) throw new Error(`The message is too large (at most ${CQ_SEND_MAX_BYTES / 1024 / 1024} MB)`);
}

export function checkCloudQueueRequest(request: unknown): CloudQueueRequest {
	const r = request as CloudQueueRequest | null;
	if (!r || typeof r !== 'object' || !(CLOUD_QUEUE_OPS as readonly string[]).includes(r.op)) throw new Error('Unknown request');
	switch (r.op) {
		case 'overview':
			break;
		case 'entity':
			checkTable(r.table);
			break;
		case 'peek':
			checkTable(r.table);
			if (!whole(r.count, 1, CQ_PEEK_MAX)) throw new Error('Message count out of range');
			if (typeof r.deadLetter !== 'boolean' || typeof r.ack !== 'boolean') throw new Error('Unknown request');
			if (r.position !== undefined && !(CQ_POSITIONS as readonly string[]).includes(r.position)) throw new Error('Unknown start position');
			if (r.position === 'AT_TIMESTAMP' && !time(r.at)) throw new Error('Unknown point in time');
			if (r.shard !== undefined && (!text(r.shard, 128) || !r.shard)) throw new Error('Unknown shard');
			break;
		case 'send':
			checkTable(r.table);
			checkMessage(r.message);
			break;
		case 'purge':
			checkTable(r.table);
			if (typeof r.deadLetter !== 'boolean') throw new Error('Unknown request');
			break;
		case 'redrive':
			checkTable(r.table);
			if (r.maxPerSecond !== null && !whole(r.maxPerSecond, 1, 500)) throw new Error('At most 500 messages per second');
			break;
		case 'cancelRedrive':
			checkTable(r.table);
			if (!text(r.handle, 4096) || !r.handle) throw new Error('Unknown move task');
			break;
		case 'resubmit':
			checkTable(r.table);
			if (!whole(r.count, 1, CQ_RESUBMIT_MAX)) throw new Error('Message count out of range');
			break;
		case 'seek':
			checkTable(r.table);
			if (!time(r.time)) throw new Error('Unknown point in time');
			break;
	}
	return r;
}
