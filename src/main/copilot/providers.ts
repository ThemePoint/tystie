import type { CopilotProvider } from '../../shared/copilot';
import { readSse, type SseEvent } from './sse';

/**
 * Model calls over each provider's plain HTTP API (no SDKs): request bodies, streamed responses and
 * tool calls. The chat is kept in a provider-neutral form; each assistant turn also keeps the
 * provider's own content (`raw`), which goes back unchanged while the provider stays the same —
 * Anthropic's thinking blocks and Gemini's thought signatures must be returned as they came.
 */

export interface ToolCall {
	id: string;
	name: string;
	input: Record<string, unknown>;
	/** The arguments were not valid JSON (e.g. cut off); the call is answered with an error. */
	invalid?: boolean;
	/** Gemini: the id the call came with, if any (echoed in its functionResponse). */
	providerId?: string;
}

export interface ToolResult {
	id: string;
	name: string;
	content: string;
	isError: boolean;
	providerId?: string;
}

export type ChatTurn = { role: 'user'; text: string } | { role: 'assistant'; text: string; calls: ToolCall[]; raw?: { provider: CopilotProvider; data: unknown } } | { role: 'tool'; results: ToolResult[] };

export interface ToolSpec {
	name: string;
	description: string;
	/** JSON schema of the arguments (an object). */
	parameters: { type: 'object'; properties: Record<string, unknown>; required: string[]; additionalProperties?: false };
}

export interface ProviderConfig {
	provider: CopilotProvider;
	model: string;
	apiKey: string;
	/** OpenAI-compatible endpoint (custom provider). */
	baseUrl?: string;
}

export interface SystemPrompt {
	/** The same for every request (cached by Anthropic). */
	stable: string;
	/** What the window shows right now. */
	context: string;
}

export type TurnStop = 'end' | 'tool' | 'maxTokens' | 'refusal' | 'other';

export interface ModelTurn {
	text: string;
	calls: ToolCall[];
	raw?: unknown;
	stop: TurnStop;
}

export interface HttpRequest {
	url: string;
	headers: Record<string, string>;
	body: unknown;
}

export class ProviderError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
	}
}

const MAX_TOKENS = 16_000;
const ANTHROPIC_VERSION = '2026-10-21';

export const OPENAI_BASE = 'https://api.openai.com/v1';
export const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';
export const ANTHROPIC_BASE = 'https://api.anthropic.com/v1';
export const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const trimSlash = (url: string): string => url.replace(/\/+$/, '');

// ---------------------------------------------------------------- Anthropic (Messages API)

/** Claude 5-generation models take `effort`; the current Opus/Sonnet/Fable also server-side refusal fallbacks. */
const anthropicEffort = (model: string): boolean => /^claude-(opus|sonnet|haiku|fable|mythos)-5/.test(model);
const anthropicFallbacks = (model: string): boolean => /^claude-(opus-5|sonnet-5-5|fable-5)/.test(model);

type AnthropicBlock = Record<string, unknown> & { type: string };

function anthropicMessages(history: ChatTurn[]): { role: 'user' | 'assistant'; content: unknown }[] {
	const out: { role: 'user' | 'assistant'; content: unknown }[] = [];
	for (const turn of history) {
		if (turn.role === 'user') out.push({ role: 'user', content: turn.text });
		else if (turn.role === 'tool')
			out.push({
				role: 'user',
				content: turn.results.map(r => ({ type: 'tool_result', tool_use_id: r.id, content: r.content, ...(r.isError ? { is_error: true } : {}) })),
			});
		else {
			const content =
				turn.raw?.provider === 'anthropic' ? (turn.raw.data as AnthropicBlock[]) : [...(turn.text ? [{ type: 'text', text: turn.text }] : []), ...turn.calls.map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input }))];
			if (content.length) out.push({ role: 'assistant', content });
		}
	}
	return out;
}

export function anthropicRequest(config: ProviderConfig, system: SystemPrompt, history: ChatTurn[], tools: ToolSpec[]): HttpRequest {
	const fallbacks = anthropicFallbacks(config.model);
	return {
		url: `${ANTHROPIC_BASE}/messages`,
		headers: {
			'content-type': 'application/json',
			'x-api-key': config.apiKey,
			'anthropic-version': ANTHROPIC_VERSION,
			...(fallbacks ? { 'anthropic-beta': 'server-side-fallback-2026-07-01' } : {}),
		},
		body: {
			model: config.model,
			max_tokens: MAX_TOKENS,
			stream: true,
			system: [{ type: 'text', text: system.stable, cache_control: { type: 'ephemeral' } }, ...(system.context ? [{ type: 'text', text: system.context }] : [])],
			messages: anthropicMessages(history),
			tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })),
			...(anthropicEffort(config.model) ? { output_config: { effort: 'medium' } } : {}),
			// A declined request is retried on a model the API picks by the decline's category.
			...(fallbacks ? { fallbacks: 'default' } : {}),
		},
	};
}

/**
 * Reads a streamed Messages response. After a mid-answer fallback, the blocks the declined model
 * produced before the last `fallback` block are dropped except text (as the API expects them echoed)
 * and its tool calls are not run.
 */
export async function anthropicTurn(events: AsyncIterable<SseEvent>, onText: (delta: string) => void): Promise<ModelTurn> {
	const blocks: AnthropicBlock[] = [];
	const json = new Map<number, string>();
	let stopReason = '';
	for await (const e of events) {
		let data: Record<string, unknown>;
		try {
			data = JSON.parse(e.data);
		} catch {
			continue;
		}
		const index = typeof data.index === 'number' ? data.index : -1;
		switch (data.type) {
			case 'content_block_start': {
				const block = structuredClone(data.content_block) as AnthropicBlock;
				blocks[index] = block;
				if (block.type === 'tool_use') json.set(index, '');
				if (block.type === 'text' && typeof block.text === 'string' && block.text) onText(block.text);
				break;
			}
			case 'content_block_delta': {
				const block = blocks[index];
				const delta = data.delta as Record<string, string>;
				if (!block || !delta) break;
				if (delta.type === 'text_delta') {
					block.text = String(block.text ?? '') + delta.text;
					onText(delta.text);
				} else if (delta.type === 'input_json_delta') json.set(index, (json.get(index) ?? '') + delta.partial_json);
				else if (delta.type === 'thinking_delta') block.thinking = String(block.thinking ?? '') + delta.thinking;
				else if (delta.type === 'signature_delta') block.signature = String(block.signature ?? '') + delta.signature;
				break;
			}
			case 'content_block_stop': {
				const block = blocks[index];
				if (block?.type === 'tool_use') {
					const text = json.get(index) ?? '';
					try {
						block.input = text.trim() ? JSON.parse(text) : {};
					} catch {
						block.input = {};
						block.invalid = true;
					}
				}
				break;
			}
			case 'message_delta': {
				const delta = data.delta as { stop_reason?: string } | undefined;
				if (delta?.stop_reason) stopReason = delta.stop_reason;
				break;
			}
			case 'error': {
				const error = data.error as { message?: string; type?: string } | undefined;
				throw new ProviderError(error?.message || error?.type || 'The provider reported an error');
			}
		}
	}
	const present = blocks.filter(Boolean);
	const lastFallback = present.map(b => b.type).lastIndexOf('fallback');
	const content = present.filter((b, i) => i > lastFallback || b.type === 'text' || b.type === 'fallback');
	const calls: ToolCall[] = [];
	for (const [i, b] of present.entries()) {
		if (b.type !== 'tool_use' || i < lastFallback) continue;
		calls.push({ id: String(b.id), name: String(b.name), input: (b.input as Record<string, unknown>) ?? {}, ...(b.invalid ? { invalid: true } : {}) });
		delete b.invalid;
	}
	const text = content
		.filter(b => b.type === 'text')
		.map(b => String(b.text ?? ''))
		.join('');
	const stop: TurnStop = stopReason === 'tool_use' ? 'tool' : stopReason === 'max_tokens' ? 'maxTokens' : stopReason === 'refusal' ? 'refusal' : stopReason === 'end_turn' ? 'end' : 'other';
	return { text, calls, raw: content, stop };
}

// ---------------------------------------------------------------- OpenAI chat completions (OpenAI, OpenRouter, compatible)

const openAiBase = (config: ProviderConfig): string => (config.provider === 'openrouter' ? OPENROUTER_BASE : config.provider === 'custom' ? trimSlash(config.baseUrl ?? '') : OPENAI_BASE);

function openAiMessages(system: SystemPrompt, history: ChatTurn[]): unknown[] {
	const out: unknown[] = [{ role: 'system', content: system.context ? `${system.stable}\n\n${system.context}` : system.stable }];
	for (const turn of history) {
		if (turn.role === 'user') out.push({ role: 'user', content: turn.text });
		else if (turn.role === 'tool') for (const r of turn.results) out.push({ role: 'tool', tool_call_id: r.id, content: r.content });
		else if (turn.text || turn.calls.length)
			out.push({
				role: 'assistant',
				content: turn.text || null,
				...(turn.calls.length ? { tool_calls: turn.calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}),
			});
	}
	return out;
}

export function openAiRequest(config: ProviderConfig, system: SystemPrompt, history: ChatTurn[], tools: ToolSpec[]): HttpRequest {
	return {
		url: `${openAiBase(config)}/chat/completions`,
		headers: {
			'content-type': 'application/json',
			...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
			...(config.provider === 'openrouter' ? { 'X-Title': 'tystie' } : {}),
		},
		body: {
			model: config.model,
			stream: true,
			messages: openAiMessages(system, history),
			tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
			// OpenAI's reasoning models only take max_completion_tokens; other endpoints keep their own default.
			...(config.provider === 'openai' ? { max_completion_tokens: MAX_TOKENS } : {}),
		},
	};
}

export async function openAiTurn(events: AsyncIterable<SseEvent>, onText: (delta: string) => void): Promise<ModelTurn> {
	let text = '';
	let finish = '';
	const calls = new Map<number, { id: string; name: string; args: string }>();
	for await (const e of events) {
		if (e.data.trim() === '[DONE]') break;
		let data: { error?: { message?: string }; choices?: { delta?: { content?: string | null; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string | null }[] };
		try {
			data = JSON.parse(e.data);
		} catch {
			continue;
		}
		if (data.error) throw new ProviderError(data.error.message || 'The provider reported an error');
		const choice = data.choices?.[0];
		if (!choice) continue;
		const delta = choice.delta;
		if (delta?.content) {
			text += delta.content;
			onText(delta.content);
		}
		for (const [n, part] of (delta?.tool_calls ?? []).entries()) {
			const index = part.index ?? n;
			const call = calls.get(index) ?? { id: '', name: '', args: '' };
			if (part.id) call.id = part.id;
			if (part.function?.name) call.name += part.function.name;
			if (part.function?.arguments) call.args += part.function.arguments;
			calls.set(index, call);
		}
		if (choice.finish_reason) finish = choice.finish_reason;
	}
	const parsed: ToolCall[] = [...calls.entries()]
		.sort(([a], [b]) => a - b)
		.map(([index, c]) => {
			const id = c.id || `call_${index}`;
			try {
				const input = c.args.trim() ? JSON.parse(c.args) : {};
				return { id, name: c.name, input: input && typeof input === 'object' && !Array.isArray(input) ? input : {} };
			} catch {
				return { id, name: c.name, input: {}, invalid: true };
			}
		});
	const stop: TurnStop = finish === 'length' ? 'maxTokens' : finish === 'content_filter' ? 'refusal' : parsed.length ? 'tool' : finish === 'stop' ? 'end' : 'other';
	return { text, calls: parsed, stop };
}

// ---------------------------------------------------------------- Google Gemini (generateContent)

type GeminiPart = Record<string, unknown>;

/** Gemini's schema dialect has no `additionalProperties`. */
function geminiSchema(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(geminiSchema);
	if (!value || typeof value !== 'object') return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([k]) => k !== 'additionalProperties')
			.map(([k, v]) => [k, geminiSchema(v)]),
	);
}

function geminiContents(history: ChatTurn[]): { role: 'user' | 'model'; parts: GeminiPart[] }[] {
	const out: { role: 'user' | 'model'; parts: GeminiPart[] }[] = [];
	const push = (role: 'user' | 'model', parts: GeminiPart[]): void => {
		if (!parts.length) return;
		const last = out.at(-1);
		// Turns of the same role (a question after a stopped tool round) are merged.
		if (last?.role === role) last.parts.push(...parts);
		else out.push({ role, parts });
	};
	for (const turn of history) {
		if (turn.role === 'user') push('user', [{ text: turn.text }]);
		else if (turn.role === 'tool')
			push(
				'user',
				turn.results.map(r => ({ functionResponse: { ...(r.providerId ? { id: r.providerId } : {}), name: r.name, response: r.isError ? { error: r.content } : { result: r.content } } })),
			);
		else
			push(
				'model',
				turn.raw?.provider === 'gemini'
					? (turn.raw.data as GeminiPart[])
					: [...(turn.text ? [{ text: turn.text }] : []), ...turn.calls.map(c => ({ functionCall: { ...(c.providerId ? { id: c.providerId } : {}), name: c.name, args: c.input } }))],
			);
	}
	return out;
}

export function geminiRequest(config: ProviderConfig, system: SystemPrompt, history: ChatTurn[], tools: ToolSpec[]): HttpRequest {
	return {
		url: `${GEMINI_BASE}/models/${encodeURIComponent(config.model)}:streamGenerateContent?alt=sse`,
		headers: { 'content-type': 'application/json', 'x-goog-api-key': config.apiKey },
		body: {
			systemInstruction: { parts: [{ text: system.context ? `${system.stable}\n\n${system.context}` : system.stable }] },
			contents: geminiContents(history),
			tools: [{ functionDeclarations: tools.map(t => ({ name: t.name, description: t.description, parameters: geminiSchema(t.parameters) })) }],
		},
	};
}

export async function geminiTurn(events: AsyncIterable<SseEvent>, onText: (delta: string) => void): Promise<ModelTurn> {
	const parts: GeminiPart[] = [];
	const calls: ToolCall[] = [];
	let finish = '';
	let blocked = false;
	for await (const e of events) {
		let data: { error?: { message?: string }; promptFeedback?: { blockReason?: string }; candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[] };
		try {
			data = JSON.parse(e.data);
		} catch {
			continue;
		}
		if (data.error) throw new ProviderError(data.error.message || 'The provider reported an error');
		if (data.promptFeedback?.blockReason) blocked = true;
		const candidate = data.candidates?.[0];
		for (const part of candidate?.content?.parts ?? []) {
			const last = parts.at(-1);
			if (typeof part.text === 'string' && !part.thought) {
				onText(part.text);
				// Plain text pieces are joined; anything with a signature stays as it came.
				if (last && typeof last.text === 'string' && !last.thought && !last.thoughtSignature && !part.thoughtSignature && Object.keys(part).length === 1 && Object.keys(last).length === 1) {
					last.text += part.text;
					continue;
				}
			}
			parts.push(structuredClone(part));
			const call = part.functionCall as { id?: string; name?: string; args?: Record<string, unknown> } | undefined;
			if (call?.name) calls.push({ id: call.id || `gemini_${calls.length}_${Date.now().toString(36)}`, name: call.name, input: call.args ?? {}, ...(call.id ? { providerId: call.id } : {}) });
		}
		if (candidate?.finishReason) finish = candidate.finishReason;
	}
	const text = parts
		.filter(p => typeof p.text === 'string' && !p.thought)
		.map(p => p.text as string)
		.join('');
	const stop: TurnStop = blocked || ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION'].includes(finish) ? 'refusal' : finish === 'MAX_TOKENS' ? 'maxTokens' : calls.length ? 'tool' : finish === 'STOP' ? 'end' : 'other';
	return { text, calls, raw: parts, stop };
}

// ---------------------------------------------------------------- calling

export function buildRequest(config: ProviderConfig, system: SystemPrompt, history: ChatTurn[], tools: ToolSpec[]): HttpRequest {
	if (config.provider === 'anthropic') return anthropicRequest(config, system, history, tools);
	if (config.provider === 'gemini') return geminiRequest(config, system, history, tools);
	return openAiRequest(config, system, history, tools);
}

export function readTurn(provider: CopilotProvider, events: AsyncIterable<SseEvent>, onText: (delta: string) => void): Promise<ModelTurn> {
	if (provider === 'anthropic') return anthropicTurn(events, onText);
	if (provider === 'gemini') return geminiTurn(events, onText);
	return openAiTurn(events, onText);
}

/** Removes the key from anything a provider says back (some echo part of it in their error). */
export function scrub(text: string, apiKey: string): string {
	let out = text;
	if (apiKey) out = out.split(apiKey).join('•••');
	return out.replace(/\b(sk|sk-ant|sk-or|sk-proj|AIza)[-_A-Za-z0-9]{8,}/g, '•••').slice(0, 600);
}

/** The message of an error response, in whichever shape the provider uses. */
export async function errorMessage(response: Response, apiKey: string): Promise<string> {
	const body = await response.text().catch(() => '');
	let message = '';
	try {
		const data = JSON.parse(body) as { error?: { message?: string } | string; message?: string } | { error?: { message?: string } }[];
		const first = Array.isArray(data) ? data[0] : data;
		const error = (first as { error?: unknown }).error;
		message = typeof error === 'string' ? error : ((error as { message?: string } | undefined)?.message ?? (first as { message?: string }).message ?? '');
	} catch {
		message = body.slice(0, 300);
	}
	return scrub(`${response.status}${message ? `: ${message}` : ` ${response.statusText}`}`, apiKey);
}

/** One model turn: sends the request and streams the answer (`onText`) until it ends. */
export async function streamTurn(config: ProviderConfig, system: SystemPrompt, history: ChatTurn[], tools: ToolSpec[], onText: (delta: string) => void, signal: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<ModelTurn> {
	const request = buildRequest(config, system, history, tools);
	const response = await fetchImpl(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(request.body), signal });
	if (!response.ok) throw new ProviderError(await errorMessage(response, config.apiKey), response.status);
	if (!response.body) throw new ProviderError('The provider sent no answer');
	return readTurn(config.provider, readSse(response.body as unknown as AsyncIterable<Uint8Array>), onText);
}

/** A cheap call that checks key and model without generating anything (model lookups are free). */
export async function testConnection(config: ProviderConfig, signal: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<void> {
	const model = encodeURIComponent(config.model);
	const target: { url: string; headers: Record<string, string> } =
		config.provider === 'anthropic'
			? { url: `${ANTHROPIC_BASE}/models/${model}`, headers: { 'x-api-key': config.apiKey, 'anthropic-version': ANTHROPIC_VERSION } }
			: config.provider === 'gemini'
				? { url: `${GEMINI_BASE}/models/${model}`, headers: { 'x-goog-api-key': config.apiKey } }
				: config.provider === 'openrouter'
					? { url: `${OPENROUTER_BASE}/key`, headers: { authorization: `Bearer ${config.apiKey}` } }
					: config.provider === 'openai'
						? { url: `${OPENAI_BASE}/models/${model}`, headers: { authorization: `Bearer ${config.apiKey}` } }
						: { url: `${openAiBase(config)}/models`, headers: config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {} };
	const response = await fetchImpl(target.url, { headers: target.headers, signal });
	if (!response.ok) throw new ProviderError(await errorMessage(response, config.apiKey), response.status);
	await response.body?.cancel().catch(() => undefined);
}
