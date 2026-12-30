import type { CloudQueueService, CqKind, CqMessage } from '../../../shared/cloudQueue';
import { formatCount } from '../../format';

/** A count the service may not give: '—' then. */
export const countText = (n: number | null | undefined): string => (n === null || n === undefined ? '—' : formatCount(n));

/** A message body as it is best read: JSON pretty-printed, text as is, binary as a note. */
export function bodyView(m: CqMessage): { kind: 'json' | 'text' | 'binary'; text: string } {
	if (m.encoding === 'base64') return { kind: 'binary', text: m.body };
	const trimmed = m.body.trim();
	if (/^[[{]/.test(trimmed) && !m.truncated) {
		try {
			return { kind: 'json', text: JSON.stringify(JSON.parse(trimmed), null, 2) };
		} catch {
			// Not JSON after all.
		}
	}
	return { kind: 'text', text: m.body };
}

/** First line of a body, for the list. */
export const summaryOf = (m: CqMessage): string => (m.encoding === 'base64' ? '' : m.body.replace(/\s+/g, ' ').trim().slice(0, 200));

/** The views of the dashboard per service, in order. */
export const VIEWS: Record<CloudQueueService, CqKind[]> = {
	sqs: ['queue'],
	pubsub: ['topic', 'subscription'],
	servicebus: ['queue', 'topic', 'subscription'],
	kinesis: ['stream'],
};
