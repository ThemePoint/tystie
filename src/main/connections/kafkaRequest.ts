import { BROWSE_MAX, KAFKA_OPS, PRODUCE_MAX_BYTES, TOPIC_NAME, type BrowseFrom, type KafkaRequest, type ResetTarget } from '../../shared/kafka';

/**
 * Checks what the renderer sends to the Kafka dashboard's handler (see shared/kafka) before main acts
 * on it; throws with a short reason otherwise.
 */

const text = (v: unknown, max: number = 255): v is string => typeof v === 'string' && v.length <= max;
const wholeAtLeast = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const offset = (v: unknown): v is string => typeof v === 'string' && /^\d{1,19}$/.test(v);
/** Epoch ms between 2000 and 2100. */
const time = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 946_684_800_000 && (v as number) <= 4_102_444_800_000;

function checkTarget(t: unknown): asserts t is ResetTarget {
	const target = t as ResetTarget | null;
	if (!target || typeof target !== 'object' || !['earliest', 'latest', 'timestamp'].includes(target.to)) throw new Error('Unknown reset target');
	if (target.to === 'timestamp' && !time(target.timestamp)) throw new Error('Unknown point in time');
}

export function checkKafkaRequest(request: unknown): KafkaRequest {
	const r = request as KafkaRequest | null;
	if (!r || typeof r !== 'object' || !(KAFKA_OPS as readonly string[]).includes(r.op)) throw new Error('Unknown request');
	switch (r.op) {
		case 'overview':
			break;
		case 'topic':
		case 'deleteTopic':
			if (!text(r.name) || !r.name) throw new Error('Unknown topic');
			break;
		case 'group':
			if (!text(r.id, 1024) || !r.id) throw new Error('Unknown consumer group');
			break;
		case 'browse': {
			if (!text(r.topic) || !r.topic) throw new Error('Unknown topic');
			if (r.partition !== null && !wholeAtLeast(r.partition, 0, 1_000_000)) throw new Error('Unknown partition');
			if (!wholeAtLeast(r.limit, 1, BROWSE_MAX)) throw new Error('Message count out of range');
			const start = r.start as BrowseFrom | null;
			if (!start || typeof start !== 'object' || !['latest', 'earliest', 'offset', 'timestamp'].includes(start.from)) throw new Error('Unknown start');
			if (start.from === 'offset' && !offset(start.offset)) throw new Error('The offset must be a whole number');
			if (start.from === 'timestamp' && !time(start.timestamp)) throw new Error('Unknown point in time');
			break;
		}
		case 'produce': {
			if (!text(r.topic) || !r.topic) throw new Error('Unknown topic');
			if (r.partition !== null && !wholeAtLeast(r.partition, 0, 1_000_000)) throw new Error('Unknown partition');
			if (r.key !== null && !text(r.key, PRODUCE_MAX_BYTES)) throw new Error('Unknown key');
			if (r.value !== null && typeof r.value !== 'string') throw new Error('Unknown value');
			if (!Array.isArray(r.headers) || r.headers.length > 100 || r.headers.some(h => !h || !text(h.key) || !h.key || typeof h.value !== 'string')) throw new Error('Unknown headers');
			const size = Buffer.byteLength(r.key ?? '') + Buffer.byteLength(r.value ?? '') + r.headers.reduce((n, h) => n + Buffer.byteLength(h.key) + Buffer.byteLength(h.value), 0);
			if (size > PRODUCE_MAX_BYTES) throw new Error(`The message is too large (at most ${PRODUCE_MAX_BYTES / 1024 / 1024} MB)`);
			break;
		}
		case 'createTopic':
			if (!text(r.name) || !TOPIC_NAME.test(r.name) || r.name === '.' || r.name === '..') throw new Error('Topic names may only hold letters, digits, ".", "_" and "-"');
			if (!wholeAtLeast(r.partitions, 1, 10_000)) throw new Error('Partitions out of range');
			if (!wholeAtLeast(r.replicationFactor, 1, 32)) throw new Error('Replication factor out of range');
			if (r.retentionMs !== null && !(Number.isInteger(r.retentionMs) && (r.retentionMs === -1 || r.retentionMs > 0))) throw new Error('Unknown retention');
			if (!['delete', 'compact'].includes(r.cleanupPolicy)) throw new Error('Unknown cleanup policy');
			break;
		case 'resetPlan':
		case 'resetOffsets':
			if (!text(r.group, 1024) || !r.group) throw new Error('Unknown consumer group');
			if (r.topic !== null && (!text(r.topic) || !r.topic)) throw new Error('Unknown topic');
			checkTarget(r.target);
			break;
	}
	return r;
}
