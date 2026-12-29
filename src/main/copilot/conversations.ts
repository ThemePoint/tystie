import { COPILOT_CHATS_MAX, type CopilotChatContext, type CopilotChatMessage, type CopilotChatSummary } from '../../shared/copilot';
import type { ChatTurn } from './providers';

/**
 * Conversations as the vault keeps them: what the chat shows (`messages`) and what the model gets
 * (`history`, with each provider's own content). Pure functions, so they can be tested without Electron.
 */
export interface ConversationRecord {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	context: CopilotChatContext;
	messages: CopilotChatMessage[];
	history: ChatTurn[];
}

/** Per conversation in the vault (JSON characters); larger ones are trimmed when saved. */
export const CONVERSATION_MAX_CHARS = 200_000;
/** What a tool result or step statement is cut to when a conversation has to shrink. */
const TRIMMED_RESULT = 2_000;

export const summaryOf = (record: ConversationRecord, streaming: boolean): CopilotChatSummary => ({ id: record.id, title: record.title, createdAt: record.createdAt, updatedAt: record.updatedAt, context: record.context, streaming });

const size = (value: unknown): number => JSON.stringify(value).length;
const cut = (text: string): string => (text.length > TRIMMED_RESULT ? `${text.slice(0, TRIMMED_RESULT)}\n… (shortened when the conversation was saved)` : text);

/**
 * A copy small enough to store. First long tool results (and the statements shown in steps) are cut,
 * then whole questions are dropped from the start (history and chat alike) until it fits. The
 * in-memory conversation keeps everything while the app runs.
 */
export function trimForStorage(record: ConversationRecord, max: number = CONVERSATION_MAX_CHARS): ConversationRecord {
	if (size(record) <= max) return record;
	const copy: ConversationRecord = structuredClone(record);
	copy.history = copy.history.map(turn => (turn.role === 'tool' ? { ...turn, results: turn.results.map(r => ({ ...r, content: cut(r.content) })) } : turn));
	for (const m of copy.messages) m.parts = m.parts.map(p => (p.type === 'step' && p.step.sql ? { type: 'step', step: { ...p.step, sql: cut(p.step.sql) } } : p));
	while (size(copy) > max && copy.messages.length > 2) {
		// One question: its user message up to the next one.
		const nextUser = copy.messages.findIndex((m, i) => i > 0 && m.role === 'user');
		copy.messages = nextUser > 0 ? copy.messages.slice(nextUser) : copy.messages.slice(-2);
		const nextTurn = copy.history.findIndex((t, i) => i > 0 && t.role === 'user');
		copy.history = nextTurn > 0 ? copy.history.slice(nextTurn) : [];
	}
	return copy;
}

/**
 * A stored conversation ready to continue: an answer that was still streaming when it was saved (app
 * closed) counts as stopped, and a history ending in tool calls without results gets results.
 */
export function restore(record: ConversationRecord): ConversationRecord {
	const copy: ConversationRecord = structuredClone(record);
	for (const m of copy.messages)
		if (m.pending) {
			m.pending = false;
			m.stopped = true;
			for (const p of m.parts) if (p.type === 'step' && p.step.status === 'running') p.step = { ...p.step, status: 'error', error: 'Stopped' };
		}
	const last = copy.history.at(-1);
	if (last?.role === 'assistant' && last.calls.length) copy.history.push({ role: 'tool', results: last.calls.map(c => ({ id: c.id, name: c.name, content: 'Not run.', isError: true, ...(c.providerId ? { providerId: c.providerId } : {}) })) });
	return copy;
}

/** The stored list with `record` put in front (newest first), capped. */
export function upsert(list: ConversationRecord[], record: ConversationRecord): ConversationRecord[] {
	return [record, ...list.filter(c => c.id !== record.id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, COPILOT_CHATS_MAX);
}
