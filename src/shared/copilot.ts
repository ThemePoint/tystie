import type { PlatformId } from './platforms';

/**
 * The copilot: a chat in a side card that can look at the user's connections (read only) through tools.
 * Model calls run in main, which holds the API keys; the renderer only sees settings without keys,
 * streamed text and tool steps.
 */

export const COPILOT_PROVIDERS = ['anthropic', 'openai', 'openrouter', 'gemini', 'custom'] as const;
export type CopilotProvider = (typeof COPILOT_PROVIDERS)[number];

/** Model used when the field is left empty. */
export const DEFAULT_MODELS: Record<CopilotProvider, string> = {
	anthropic: 'claude-sonnet-5-5',
	openai: 'gpt-5',
	openrouter: 'anthropic/claude-sonnet-5.5',
	gemini: 'gemini-2.5-flash',
	custom: '',
};

/** Offered in the model field; any other id can be typed. */
export const MODEL_SUGGESTIONS: Record<CopilotProvider, string[]> = {
	anthropic: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
	openai: ['gpt-5', 'gpt-5-mini'],
	openrouter: ['anthropic/claude-sonnet-5.5', 'openai/gpt-5', 'google/gemini-2.5-pro'],
	gemini: ['gemini-2.5-flash', 'gemini-2.5-pro'],
	custom: [],
};

/** Where to get a key (shown in the settings). */
export const KEY_PAGES: Partial<Record<CopilotProvider, string>> = {
	anthropic: 'https://platform.claude.com/settings/keys',
	openai: 'https://platform.openai.com/api-keys',
	openrouter: 'https://openrouter.ai/settings/keys',
	gemini: 'https://aistudio.google.com/apikey',
};

export const COPILOT_KEY_MAX = 500;
export const COPILOT_MODEL_MAX = 200;
export const COPILOT_URL_MAX = 2000;

/** What the renderer gets to see of the settings: never a key, only whether one is stored. */
export interface CopilotSettingsView {
	provider: CopilotProvider | null;
	/** Model per provider as chosen (empty: the default). */
	models: Record<CopilotProvider, string>;
	/** OpenAI-compatible endpoint (custom provider), e.g. http://localhost:11434/v1. */
	baseUrl: string;
	keys: Record<CopilotProvider, boolean>;
	/** The notice that schemas and results go to the provider was acknowledged. */
	noticeAccepted: boolean;
}

export interface CopilotSettingsPatch {
	provider?: CopilotProvider | null;
	model?: { provider: CopilotProvider; model: string };
	baseUrl?: string;
	noticeAccepted?: boolean;
}

export const modelOf = (settings: Pick<CopilotSettingsView, 'models'>, provider: CopilotProvider): string => settings.models[provider]?.trim() || DEFAULT_MODELS[provider];

/** A provider is usable once it has a model and (except a custom endpoint, which may not need one) a key. */
export function isConfigured(settings: CopilotSettingsView): boolean {
	const p = settings.provider;
	if (!p || !modelOf(settings, p)) return false;
	if (p === 'custom') return !!settings.baseUrl.trim();
	return settings.keys[p];
}

export interface CopilotTestResult {
	ok: boolean;
	error?: string;
}

/** What is open in the window when a question is asked; goes into the system prompt. */
export interface CopilotContext {
	connectionId?: string;
	connectionName?: string;
	engine?: PlatformId;
	readOnly?: boolean;
	/** `table`, `virtual`, `console`, `file`, `diagram`, `compare`, or none. */
	tab?: string;
	schema?: string;
	table?: string;
	/** Name of the open console, file or virtual view. */
	object?: string;
	/** Text of the open console or file, or the statement of the open virtual view (capped). */
	sql?: string;
	/** UI language, so answers come in it. */
	locale: string;
	/** Sent by the window: the open View. Main replaces it with `board`, read from the vault. */
	boardId?: string;
	/** The open View: its widgets and the connections they read from (with the variables as currently picked). */
	board?: CopilotBoardContext;
}

export interface CopilotBoardContext {
	id: string;
	name: string;
	connections: { id: string; name: string; engine: PlatformId; readOnly: boolean; environment?: string }[];
	/** `type` and `params` for value variables (`:name` in SQL); connection variables have neither. */
	variables: { name: string; type?: string; current: string | null; options: string[]; params?: string[] }[];
	widgets: { id: string; title: string; chart: string; connection: string | null; variable: string | null; source: string }[];
}

export const COPILOT_TOOLS = ['list_connections', 'connect', 'list_tables', 'describe_table', 'run_read_query', 'open_table', 'open_console', 'create_virtual_view'] as const;
export type CopilotToolName = (typeof COPILOT_TOOLS)[number];

/** One tool call as the chat shows it. `args` are display values (names, not ids). */
export interface CopilotStep {
	id: string;
	tool: CopilotToolName | string;
	status: 'running' | 'done' | 'error';
	args: Record<string, string>;
	/** Statement of a query or view, shown when the step is expanded. */
	sql?: string;
	/** E.g. the number of rows read. */
	count?: number;
	error?: string;
}

/** Things only the window can do (its explorer, tabs, consoles); main asks for them and waits. */
export type CopilotUiAction =
	| { kind: 'connect'; connectionId: string }
	| { kind: 'openTable'; connectionId: string; schema: string; table: string }
	| { kind: 'openConsole'; connectionId: string; sql: string; schema?: string }
	| { kind: 'createVirtualView'; connectionId: string; name: string; sql: string }
	/** A board ("View") was saved by a tool: reload the list and show it. */
	| { kind: 'openBoard'; boardId: string };

export type CopilotUiResult = { ok: true; detail?: string } | { ok: false; error: string };

export type CopilotDoneReason = 'end' | 'stopped' | 'limit' | 'maxTokens' | 'refusal';

export type CopilotEventBody = { type: 'text'; delta: string } | { type: 'step'; step: CopilotStep } | { type: 'done'; reason: CopilotDoneReason } | { type: 'error'; message: string } | { type: 'ui'; requestId: string; action: CopilotUiAction };

/** `seq` counts the events of one conversation, so a window that loads a snapshot skips what it already has. */
export type CopilotEvent = { chatId: string; seq: number } & CopilotEventBody;

export const COPILOT_PROMPT_MAX = 20_000;

// ---- conversations ----

export const COPILOT_CHATS_MAX = 50;
export const COPILOT_TITLE_MAX = 80;

export type CopilotPart = { type: 'text'; text: string } | { type: 'step'; step: CopilotStep };

/** One message of a conversation as the chat shows it. */
export interface CopilotChatMessage {
	id: number;
	role: 'user' | 'assistant';
	/** The question (user messages). */
	text: string;
	/** Answer text and tool steps, in the order they came (assistant messages). */
	parts: CopilotPart[];
	/** Still answering. */
	pending?: boolean;
	/** Stopped before the reply was complete. */
	stopped?: boolean;
	error?: string;
	/** Ended for another reason than finishing (step limit, length, declined). */
	ended?: Exclude<CopilotDoneReason, 'end' | 'stopped'>;
}

/** Where a conversation was started (shown in the list); names are kept, so it reads well after renames. */
export interface CopilotChatContext {
	connectionId?: string;
	connectionName?: string;
	engine?: PlatformId;
	tab?: string;
	schema?: string;
	table?: string;
	object?: string;
}

export interface CopilotChatSummary {
	id: string;
	title: string;
	createdAt: string;
	updatedAt: string;
	context: CopilotChatContext;
	/** Answering right now (in the background, too). */
	streaming: boolean;
}

export interface CopilotChatSnapshot {
	summary: CopilotChatSummary;
	messages: CopilotChatMessage[];
	/** Events up to this number are part of `messages`. */
	seq: number;
}

/** The title of a new conversation: its first question, on one line and shortened. */
export function chatTitle(text: string): string {
	const line = text.replace(/\s+/g, ' ').trim();
	return line.length > COPILOT_TITLE_MAX ? `${line.slice(0, COPILOT_TITLE_MAX - 1).trimEnd()}…` : line || '…';
}

/** Applies a streamed event to the conversation's last (pending) answer; main and window share this. */
export function applyCopilotEvent(messages: CopilotChatMessage[], event: CopilotEventBody): void {
	const last = messages.at(-1);
	const reply = last?.role === 'assistant' && last.pending ? last : undefined;
	if (!reply) return;
	switch (event.type) {
		case 'text': {
			const part = reply.parts.at(-1);
			if (part?.type === 'text') part.text += event.delta;
			else reply.parts.push({ type: 'text', text: event.delta });
			return;
		}
		case 'step': {
			const index = reply.parts.findIndex(p => p.type === 'step' && p.step.id === event.step.id);
			if (index >= 0) reply.parts[index] = { type: 'step', step: event.step };
			else reply.parts.push({ type: 'step', step: event.step });
			return;
		}
		case 'done':
			reply.pending = false;
			if (event.reason === 'stopped') reply.stopped = true;
			else if (event.reason !== 'end') reply.ended = event.reason;
			return;
		case 'error':
			reply.pending = false;
			reply.error = event.message;
			return;
	}
}
