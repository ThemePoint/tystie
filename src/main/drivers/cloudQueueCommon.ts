import { cqNode, CQ_MESSAGE_SHOW_BYTES, type CqEntityRow, type CqKind, type CqMessage, type CqNode } from '../../shared/cloudQueue';
import type { DriverSession } from './types';

/**
 * What the SQS, Pub/Sub, Service Bus and Kinesis drivers share: the parts of a session they do not have (no
 * SQL, no tables to read), message bodies as text or base64, and the table names of the dashboard.
 */

const noSql = (): never => {
	throw new Error('Message queues have no queries. Open a queue, topic or subscription');
};

/** The session members a queue service has nothing for. */
export const QUEUE_SESSION_STUBS = {
	listObjects: async () => [],
	query: async () => noSql(),
	tableInfo: async () => ({ columns: [], primaryKey: [] }) as never,
	diagram: async () => ({ tables: [], relations: [] }),
	tableDetails: async () => ({ foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: '' }) as never,
	columnCatalog: async () => ({}) as never,
} satisfies Partial<DriverSession>;

/** The node a dashboard table names, or an error when it is no queue, topic or subscription (of the kinds given). */
export function nodeOf<K extends CqKind>(table: string, kinds: readonly K[]): CqNode & { kind: K } {
	const node = cqNode(table);
	if (!node || !node.name || !(kinds as readonly CqKind[]).includes(node.kind)) throw new Error('Unknown queue, topic, subscription or stream');
	return node as CqNode & { kind: K };
}

/** A row with nothing known yet. */
export const emptyRow = (kind: CqKind, name: string, topic?: string): CqEntityRow => ({
	kind,
	name,
	...(topic !== undefined ? { topic } : {}),
	flags: [],
	active: null,
	inFlight: null,
	scheduled: null,
	deadLetter: null,
	deadLetterTarget: null,
	deadLetterSources: [],
	subscriptions: null,
});

/** A body as the panel shows it: text when it is valid UTF-8, else base64; cut at CQ_MESSAGE_SHOW_BYTES. */
export function bodyOf(data: Buffer): Pick<CqMessage, 'body' | 'encoding' | 'bytes' | 'truncated'> {
	const bytes = data.length;
	const truncated = bytes > CQ_MESSAGE_SHOW_BYTES;
	let text: string | null = null;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(data);
	} catch {
		// Not UTF-8: shown as base64.
	}
	// Control characters (other than tab and line breaks) mean binary too.
	if (text !== null && !hasControlCharacters(text)) return { body: truncated ? text.slice(0, CQ_MESSAGE_SHOW_BYTES) : text, encoding: 'string', bytes, truncated };
	return { body: data.subarray(0, CQ_MESSAGE_SHOW_BYTES).toString('base64'), encoding: 'base64', bytes, truncated };
}

/** Control characters other than tab and line breaks (checked by code: a regex with them trips the linter). */
function hasControlCharacters(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0b && c !== 0x0c && c !== 0x0d) return true;
	}
	return false;
}

/** Runs `work` for every item, at most `limit` at once. */
export async function eachLimit<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) await work(items[next++]!);
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** An epoch (ms, as number or numeric string) as ISO time; '' when there is none. */
export function isoTime(value: unknown): string {
	const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
	return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : '';
}
