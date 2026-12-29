import { ipcMain, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { IPC, type SchemaInfo } from '../../shared/ipc';
import {
	COPILOT_KEY_MAX,
	COPILOT_MODEL_MAX,
	COPILOT_PROMPT_MAX,
	COPILOT_PROVIDERS,
	COPILOT_URL_MAX,
	DEFAULT_MODELS,
	applyCopilotEvent,
	chatTitle,
	type CopilotChatContext,
	type CopilotChatSnapshot,
	type CopilotChatSummary,
	type CopilotContext,
	type CopilotEvent,
	type CopilotEventBody,
	type CopilotProvider,
	type CopilotSettingsPatch,
	type CopilotSettingsView,
	type CopilotTestResult,
	type CopilotUiAction,
	type CopilotUiResult,
} from '../../shared/copilot';
import { PLATFORM_IDS } from '../../shared/platforms';
import { getVaultData, onVaultLock, unlockedAccountId, updateVaultData } from '../storage/vaultStore';
import type { VaultData } from '../storage/schema';
import * as sessions from '../drivers/sessions';
import log from '../logger';
import { runAgent } from './agent';
import { saveBoard } from '../boards/store';
import { boardContext } from '../../shared/boards';
import { scrub, testConnection, type ProviderConfig } from './providers';
import { restore, summaryOf, trimForStorage, upsert, type ConversationRecord } from './conversations';
import type { ToolHost } from './tools';

/**
 * The copilot's main side. API keys live in the vault's secrets (encrypted with the master password,
 * like connection passwords) and never go back to the renderer; model calls are made from here.
 * Never log a key, a prompt or a result: only which provider failed and how.
 */

const keyName = (provider: CopilotProvider): string => `copilot:${provider}:apiKey`;
const isProvider = (v: unknown): v is CopilotProvider => typeof v === 'string' && (COPILOT_PROVIDERS as readonly string[]).includes(v);

type StoredSettings = NonNullable<VaultData['copilot']>;
const stored = (): StoredSettings => getVaultData().copilot ?? { provider: null, models: {}, baseUrl: '', noticeAccepted: false };

function view(): CopilotSettingsView {
	const s = stored();
	const secrets = getVaultData().secrets;
	return {
		provider: s.provider,
		models: Object.fromEntries(COPILOT_PROVIDERS.map(p => [p, s.models[p] ?? ''])) as Record<CopilotProvider, string>,
		baseUrl: s.baseUrl,
		keys: Object.fromEntries(COPILOT_PROVIDERS.map(p => [p, !!secrets[keyName(p)]])) as Record<CopilotProvider, boolean>,
		noticeAccepted: s.noticeAccepted,
	};
}

function validBaseUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password;
	} catch {
		return false;
	}
}

const cleanKey = (key: unknown): string => {
	if (typeof key !== 'string') throw new Error('Invalid key');
	const trimmed = key.trim();
	if (!trimmed || trimmed.length > COPILOT_KEY_MAX || /\s/.test(trimmed)) throw new Error('Invalid key');
	return trimmed;
};

/** What a call needs; the key comes from the vault unless one is given (testing a key before saving it). */
function configFor(provider: CopilotProvider, model?: string, baseUrl?: string, key?: string): ProviderConfig {
	const s = stored();
	const apiKey = key ?? getVaultData().secrets[keyName(provider)] ?? '';
	const url = (baseUrl ?? s.baseUrl).trim();
	if (provider !== 'custom' && !apiKey) throw new Error('No API key saved for this provider');
	if (provider === 'custom' && !validBaseUrl(url)) throw new Error('The base URL must start with http:// or https://');
	const chosen = (model ?? s.models[provider] ?? '').trim() || DEFAULT_MODELS[provider];
	if (!chosen) throw new Error('No model chosen');
	return { provider, model: chosen, apiKey, ...(provider === 'custom' ? { baseUrl: url } : {}) };
}

// ---- chats ----

/**
 * One conversation while the app runs. Main keeps what the chat shows (`record.messages`, built from
 * the same events the window gets) and the model history, and saves both to the vault after each
 * question, so the window can switch conversations while one is still answering in the background.
 */
interface Chat {
	accountId: string;
	record: ConversationRecord;
	controller: AbortController | null;
	sender: WebContents | null;
	/** Number of events sent so far (see CopilotChatSnapshot.seq). */
	seq: number;
}

const chats = new Map<string, Chat>();
/** Idle conversations kept in memory; the vault has them all. */
const CHATS_IN_MEMORY = 8;
const pending = new Map<string, { resolve: (result: CopilotUiResult) => void; sender: WebContents }>();
const UI_TIMEOUT_MS = 90_000;
const CHAT_ID = /^[\w-]{1,64}$/;

const storedChats = (): ConversationRecord[] => (getVaultData().copilotChats ?? []) as ConversationRecord[];

/** The conversation `id` of the open account: in memory, or restored from the vault. */
function chatFor(id: string, accountId: string): Chat | null {
	const live = chats.get(id);
	if (live && live.accountId === accountId) return live;
	const record = storedChats().find(c => c.id === id);
	if (!record) return null;
	const chat: Chat = { accountId, record: restore(record), controller: null, sender: null, seq: 0 };
	remember(id, chat);
	return chat;
}

function remember(id: string, chat: Chat): void {
	chats.delete(id);
	chats.set(id, chat);
	for (const [key, other] of chats) {
		if (chats.size <= CHATS_IN_MEMORY) break;
		if (!other.controller && key !== id) chats.delete(key);
	}
}

/** Writes the conversation to the vault (trimmed); skipped once the vault is locked or it was deleted. */
function save(id: string, chat: Chat): void {
	if (unlockedAccountId() !== chat.accountId || chats.get(id) !== chat) return;
	try {
		const record = trimForStorage(chat.record);
		updateVaultData(d => void (d.copilotChats = upsert((d.copilotChats ?? []) as ConversationRecord[], record)));
	} catch (err) {
		log.warn(`[copilot] saving a conversation failed: ${(err as Error).message}`);
	}
}

/** Sends an event to the window and applies it to main's copy of the conversation. */
function push(id: string, chat: Chat, body: CopilotEventBody): void {
	chat.seq += 1;
	applyCopilotEvent(chat.record.messages, body);
	const sender = chat.sender;
	if (sender && !sender.isDestroyed()) sender.send(IPC.COPILOT_EVENT, { chatId: id, seq: chat.seq, ...body } as CopilotEvent);
}

/** Asks the window to do something (connect, open a tab, save a view) and waits for its answer. */
function askWindow(id: string, chat: Chat, action: CopilotUiAction, signal: AbortSignal): Promise<CopilotUiResult> {
	const sender = chat.sender;
	if (!sender || sender.isDestroyed()) return Promise.resolve({ ok: false, error: 'The window is closed' });
	const requestId = randomUUID();
	return new Promise(resolve => {
		const done = (result: CopilotUiResult): void => {
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
			pending.delete(requestId);
			resolve(result);
		};
		const onAbort = (): void => done({ ok: false, error: 'Stopped' });
		const timer = setTimeout(() => done({ ok: false, error: 'The window did not answer' }), UI_TIMEOUT_MS);
		signal.addEventListener('abort', onAbort, { once: true });
		pending.set(requestId, { resolve: done, sender });
		push(id, chat, { type: 'ui', requestId, action });
	});
}

function hostFor(id: string, chat: Chat): ToolHost {
	const isConnected = (connectionId: string): boolean => sessions.active()[connectionId]?.status === 'connected';
	return {
		connections: () => getVaultData().connections,
		isConnected,
		async schemas(connectionId: string): Promise<{ schemas: SchemaInfo[]; live: boolean } | null> {
			if (isConnected(connectionId)) return { schemas: await sessions.listSchemas(connectionId), live: true };
			const cached = getVaultData().schemaCache[connectionId];
			return cached ? { schemas: cached, live: false } : null;
		},
		tableShape: (connectionId, schema, table) => sessions.tableShape(connectionId, schema, table),
		tableDetails: (connectionId, schema, table) => sessions.tableDetails(connectionId, schema, table),
		query: (connectionId, sql, maxRows, schema, params) => sessions.query(connectionId, sql, maxRows, schema, params),
		cancel: connectionId => sessions.cancel(connectionId),
		ui: (action, signal) => askWindow(id, chat, action, signal),
		boards: {
			boards: () => getVaultData().boards,
			views: () => getVaultData().virtualViews,
			environments: () => getVaultData().environments,
			save: saveBoard,
		},
	};
}

/** Keeps the context to known fields and sizes; it ends up in the system prompt. */
function cleanContext(value: unknown): CopilotContext | null {
	if (!value || typeof value !== 'object') return null;
	const v = value as Record<string, unknown>;
	const text = (x: unknown, max: number): string | undefined => (typeof x === 'string' && x ? x.slice(0, max) : undefined);
	const engine = typeof v.engine === 'string' && (PLATFORM_IDS as readonly string[]).includes(v.engine) ? (v.engine as CopilotContext['engine']) : undefined;
	const connectionId = text(v.connectionId, 100);
	const known = connectionId ? getVaultData().connections.find(c => c.id === connectionId) : undefined;
	const boardId = text(v.boardId, 100);
	const board = boardId ? getVaultData().boards.find(b => b.id === boardId) : undefined;
	return {
		locale: text(v.locale, 10) ?? 'en',
		...(known ? { connectionId: known.id, connectionName: known.name, engine: known.engine, readOnly: !!known.readOnly } : engine ? { engine } : {}),
		tab: text(v.tab, 20),
		schema: text(v.schema, 500),
		table: text(v.table, 500),
		object: text(v.object, 200),
		sql: text(v.sql, 8000),
		...(board ? { board: boardContext(board, getVaultData().connections, getVaultData().virtualViews) } : {}),
	};
}

/** Where a new conversation starts, as the list shows it. */
function chatContext(ctx: CopilotContext | null): CopilotChatContext {
	if (!ctx) return {};
	const { connectionId, connectionName, engine, tab, schema, table, object } = ctx;
	return Object.fromEntries(Object.entries({ connectionId, connectionName, engine, tab, schema, table, object }).filter(([, v]) => v !== undefined)) as CopilotChatContext;
}

export function registerCopilotIpc(): void {
	ipcMain.handle(IPC.COPILOT_SETTINGS_GET, (): CopilotSettingsView => view());

	ipcMain.handle(IPC.COPILOT_SETTINGS_UPDATE, (_e, patch: CopilotSettingsPatch): CopilotSettingsView => {
		const p = (patch ?? {}) as CopilotSettingsPatch;
		updateVaultData(d => {
			const next: StoredSettings = structuredClone(d.copilot ?? { provider: null, models: {}, baseUrl: '', noticeAccepted: false });
			if (p.provider === null || isProvider(p.provider)) next.provider = p.provider;
			if (p.model && isProvider(p.model.provider) && typeof p.model.model === 'string') next.models[p.model.provider] = p.model.model.trim().slice(0, COPILOT_MODEL_MAX);
			if (typeof p.baseUrl === 'string') {
				const url = p.baseUrl.trim();
				if (url && (url.length > COPILOT_URL_MAX || !validBaseUrl(url))) throw new Error('The base URL must start with http:// or https://');
				next.baseUrl = url;
			}
			if (p.noticeAccepted === true) next.noticeAccepted = true;
			d.copilot = next;
		});
		return view();
	});

	ipcMain.handle(IPC.COPILOT_KEY_SET, (_e, provider: unknown, key: unknown): CopilotSettingsView => {
		if (!isProvider(provider)) throw new Error('Unknown provider');
		const value = cleanKey(key);
		updateVaultData(d => void (d.secrets[keyName(provider)] = value));
		log.info(`[copilot] API key saved for ${provider}`);
		return view();
	});

	ipcMain.handle(IPC.COPILOT_KEY_REMOVE, (_e, provider: unknown): CopilotSettingsView => {
		if (!isProvider(provider)) throw new Error('Unknown provider');
		updateVaultData(d => void delete d.secrets[keyName(provider)]);
		log.info(`[copilot] API key removed for ${provider}`);
		return view();
	});

	// `key`: a key typed but not saved yet; otherwise the saved one is used.
	ipcMain.handle(IPC.COPILOT_TEST, async (_e, provider: unknown, model: unknown, baseUrl: unknown, key: unknown): Promise<CopilotTestResult> => {
		if (!isProvider(provider)) return { ok: false, error: 'Unknown provider' };
		let config: ProviderConfig;
		try {
			config = configFor(
				provider,
				typeof model === 'string' ? model.slice(0, COPILOT_MODEL_MAX) : undefined,
				typeof baseUrl === 'string' ? baseUrl.slice(0, COPILOT_URL_MAX) : undefined,
				key === undefined || key === null || key === '' ? undefined : cleanKey(key),
			);
		} catch (err) {
			return { ok: false, error: (err as Error).message };
		}
		try {
			await testConnection(config, AbortSignal.timeout(20_000));
			return { ok: true };
		} catch (err) {
			const message = scrub((err as Error).message, config.apiKey);
			log.warn(`[copilot] test of ${provider} failed: ${message}`);
			return { ok: false, error: message };
		}
	});

	// Starts answering in the background; text, steps and the end arrive as COPILOT_EVENT. A new id
	// starts a conversation (titled after its first question, remembering where it was started).
	ipcMain.handle(IPC.COPILOT_SEND, (e, chatId: unknown, text: unknown, context: unknown): CopilotChatSummary => {
		if (typeof chatId !== 'string' || !CHAT_ID.test(chatId)) throw new Error('Invalid chat');
		if (typeof text !== 'string' || !text.trim() || text.length > COPILOT_PROMPT_MAX) throw new Error('Invalid message');
		const accountId = unlockedAccountId();
		if (!accountId) throw new Error('The vault is locked');
		const settings = stored();
		if (!settings.provider) throw new Error('No provider configured');
		if (!settings.noticeAccepted) throw new Error('The privacy notice has not been acknowledged');
		const config = configFor(settings.provider);
		const ctx = cleanContext(context);
		const question = text.trim();
		const now = new Date().toISOString();
		let chat = chatFor(chatId, accountId);
		if (chat?.controller) throw new Error('Still answering');
		if (!chat) {
			const record: ConversationRecord = { id: chatId, title: chatTitle(question), createdAt: now, updatedAt: now, context: chatContext(ctx), messages: [], history: [] };
			chat = { accountId, record, controller: null, sender: null, seq: 0 };
		}
		remember(chatId, chat);
		const current = chat;
		current.sender = e.sender;
		const controller = new AbortController();
		current.controller = controller;
		const nextId = (current.record.messages.at(-1)?.id ?? 0) + 1;
		current.record.messages.push({ id: nextId, role: 'user', text: question, parts: [] }, { id: nextId + 1, role: 'assistant', text: '', parts: [], pending: true });
		current.record.history.push({ role: 'user', text: question });
		current.record.updatedAt = now;
		save(chatId, current);
		void runAgent({
			config,
			context: ctx,
			history: current.record.history,
			host: hostFor(chatId, current),
			signal: controller.signal,
			onText: delta => push(chatId, current, { type: 'text', delta }),
			onStep: step => push(chatId, current, { type: 'step', step }),
		})
			.then(reason => push(chatId, current, { type: 'done', reason }))
			.catch(err => {
				const message = scrub((err as Error)?.message ?? String(err), config.apiKey);
				log.warn(`[copilot] ${config.provider} request failed: ${message}`);
				push(chatId, current, { type: 'error', message });
			})
			.finally(() => {
				current.controller = null;
				// A failed or stopped question must not leave the history ending in a dangling call.
				current.record = restore(current.record);
				current.record.updatedAt = new Date().toISOString();
				save(chatId, current);
			});
		return summaryOf(current.record, true);
	});

	ipcMain.handle(IPC.COPILOT_STOP, (_e, chatId: unknown): void => {
		if (typeof chatId === 'string') chats.get(chatId)?.controller?.abort();
	});

	// Drops the conversation from memory only (it stays in the list).
	ipcMain.handle(IPC.COPILOT_RESET, (_e, chatId: unknown): void => {
		if (typeof chatId !== 'string') return;
		chats.get(chatId)?.controller?.abort();
		chats.delete(chatId);
	});

	// Newest first; one that is answering right now is marked.
	ipcMain.handle(IPC.COPILOT_CHATS_LIST, (): CopilotChatSummary[] => {
		const accountId = unlockedAccountId();
		if (!accountId) return [];
		const live = new Map([...chats].filter(([, c]) => c.accountId === accountId));
		const list = storedChats().map(r => {
			const chat = live.get(r.id);
			return summaryOf(chat?.record ?? r, !!chat?.controller);
		});
		for (const [id, chat] of live) if (!list.some(s => s.id === id) && chat.record.messages.length) list.push(summaryOf(chat.record, !!chat.controller));
		return list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	});

	// What the chat shows, with the event count it covers: later events continue it.
	ipcMain.handle(IPC.COPILOT_CHAT_LOAD, (e, chatId: unknown): CopilotChatSnapshot | null => {
		const accountId = unlockedAccountId();
		if (!accountId || typeof chatId !== 'string' || !CHAT_ID.test(chatId)) return null;
		const chat = chatFor(chatId, accountId);
		if (!chat) return null;
		if (!chat.sender || chat.sender.isDestroyed()) chat.sender = e.sender;
		return { summary: summaryOf(chat.record, !!chat.controller), messages: structuredClone(chat.record.messages), seq: chat.seq };
	});

	ipcMain.handle(IPC.COPILOT_CHAT_RENAME, (_e, chatId: unknown, title: unknown): void => {
		const accountId = unlockedAccountId();
		if (!accountId || typeof chatId !== 'string' || !CHAT_ID.test(chatId)) throw new Error('Invalid chat');
		if (typeof title !== 'string' || !title.trim()) throw new Error('Invalid title');
		const clean = chatTitle(title);
		const chat = chatFor(chatId, accountId);
		if (!chat) throw new Error('Unknown chat');
		chat.record.title = clean;
		updateVaultData(d => {
			for (const c of (d.copilotChats ?? []) as ConversationRecord[]) if (c.id === chatId) c.title = clean;
		});
	});

	ipcMain.handle(IPC.COPILOT_CHAT_DELETE, (_e, chatId: unknown): void => {
		if (!unlockedAccountId() || typeof chatId !== 'string') return;
		chats.get(chatId)?.controller?.abort();
		chats.delete(chatId);
		if (storedChats().some(c => c.id === chatId)) updateVaultData(d => void (d.copilotChats = ((d.copilotChats ?? []) as ConversationRecord[]).filter(c => c.id !== chatId)));
	});

	// Locking drops every conversation from memory (the vault keeps them, encrypted).
	onVaultLock(() => {
		for (const chat of chats.values()) chat.controller?.abort();
		chats.clear();
		for (const waiting of [...pending.values()]) waiting.resolve({ ok: false, error: 'The vault was locked' });
	});

	ipcMain.handle(IPC.COPILOT_UI_RESULT, (e, requestId: unknown, result: unknown): void => {
		if (typeof requestId !== 'string') return;
		const waiting = pending.get(requestId);
		if (!waiting || waiting.sender !== e.sender) return;
		const r = result as CopilotUiResult | null;
		if (r && r.ok === true) waiting.resolve({ ok: true, ...(typeof r.detail === 'string' ? { detail: r.detail.slice(0, 500) } : {}) });
		else waiting.resolve({ ok: false, error: typeof (r as { error?: unknown } | null)?.error === 'string' ? (r as { error: string }).error.slice(0, 500) : 'Failed' });
	});
}
