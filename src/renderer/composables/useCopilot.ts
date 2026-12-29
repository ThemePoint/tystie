import { computed, ref, watch } from 'vue';
import type { Connection } from '../../shared/ipc';
import { brokerNode } from '../../shared/broker';
import { isBroker, isKafka, isNats } from '../../shared/platforms';
import { isCloudQueue } from '../../shared/platforms';
import { cqNode } from '../../shared/cloudQueue';
import { kafkaNode } from '../../shared/kafka';
import { natsNode } from '../../shared/nats';
import {
	applyCopilotEvent,
	isConfigured,
	modelOf,
	type CopilotChatMessage,
	type CopilotChatSummary,
	type CopilotContext,
	type CopilotEvent,
	type CopilotPart,
	type CopilotSettingsView,
	type CopilotUiAction,
	type CopilotUiResult,
} from '../../shared/copilot';
import { useConfirm } from './useConfirm';
import i18n from '../i18n';
import { useExplorer } from './useExplorer';
import { useQueryDocs } from './useQueryDocs';
import { useTabs } from './useTabs';
import { useSession } from './useSession';
import { useBoards } from './useBoards';

/**
 * Copilot side card. The model runs in main (which holds the API key and the conversations); this
 * shows one conversation, sends questions with what the window shows, and does what main asks of the
 * window (connect, open a tab or console, save a virtual view).
 *
 * Switching conversations never stops an answer: it goes on in main, which keeps that conversation
 * up to date, and opening it again loads main's copy (events it already covers are skipped by `seq`).
 */
export type { CopilotPart };
export type CopilotMessage = CopilotChatMessage;

const OPEN_KEY = 'querynook.copilot.open';
const WIDTH_KEY = 'querynook.panelWidth.copilot';
export const COPILOT_MIN_WIDTH = 320;
const DEFAULT_WIDTH = 380;
const CONTEXT_SQL_MAX = 8000;

const open = ref<boolean>(localStorage.getItem(OPEN_KEY) === '1');
watch(open, value => localStorage.setItem(OPEN_KEY, value ? '1' : '0'));

const savedWidth = Number(localStorage.getItem(WIDTH_KEY));
const width = ref<number>(Number.isFinite(savedWidth) && savedWidth >= COPILOT_MIN_WIDTH ? savedWidth : DEFAULT_WIDTH);

const messages = ref<CopilotMessage[]>([]);
const draft = ref<string>('');
/** Bumped to ask the composer to take focus (opening, a suggestion that fills the draft). */
const focusRequest = ref<number>(0);
const newChatId = (): string => crypto.randomUUID();
/** The conversation shown; a new id until its first question is sent. */
const chatId = ref<string>(newChatId());
/** The last event of the shown conversation that is in `messages`. */
let lastSeq = 0;
/** Set while the shown conversation is being loaded from main; its events are in the snapshot. */
let loading: string | null = null;
/** Saved conversations, newest first. */
const chats = ref<CopilotChatSummary[]>([]);
const current = computed(() => chats.value.find(c => c.id === chatId.value) ?? null);

/** Provider settings without keys; null until loaded. */
const settings = ref<CopilotSettingsView | null>(null);
const configured = computed(() => !!settings.value && isConfigured(settings.value));
const modelLabel = computed(() => (settings.value?.provider ? modelOf(settings.value, settings.value.provider) : ''));

async function loadSettings(): Promise<void> {
	try {
		settings.value = await window.api.copilot.settings();
	} catch {
		settings.value = null;
	}
}
/** The settings page changed them. */
const applySettings = (next: CopilotSettingsView): void => void (settings.value = next);

const explorer = useExplorer();
const tabsState = useTabs();
const docs = useQueryDocs();

const activeTab = computed(() => tabsState.tabs.value.find(t => t.key === tabsState.activeKey.value) ?? null);
/** The connection the copilot "sees": the active tab's, else the one selected in the explorer. */
const connection = computed<Connection | null>(() => {
	const tab = activeTab.value;
	if (tab) return explorer.connections.value.find(c => c.id === tab.connectionId) ?? null;
	return explorer.selectedConnection.value;
});
/** What is open in that connection (table, queue, console …), as the tab bar names it. */
const objectName = computed<string | null>(() => {
	const tab = activeTab.value;
	if (!tab) return null;
	switch (tab.kind) {
		case 'table':
			if (connection.value && isBroker(connection.value.engine)) return (tab.table && brokerNode(tab.table).name) || tab.schema || null;
			if (connection.value && isKafka(connection.value.engine)) return (tab.table && kafkaNode(tab.table)?.name) || null;
			if (connection.value && isCloudQueue(connection.value.engine)) return (tab.table && cqNode(tab.table)?.name) || null;
			if (connection.value && isNats(connection.value.engine)) return (tab.table && natsNode(tab.table)?.name) || null;
			return tab.table || null;
		case 'console':
			return docs.consoles.value.find(c => c.id === tab.id)?.name ?? null;
		case 'file':
			return docs.files.value.find(f => f.id === tab.id)?.name ?? null;
		case 'virtual':
			return explorer.virtualViews.value.find(v => v.id === tab.id)?.name ?? null;
		default:
			return tab.schema ?? null;
	}
});

/** What goes into the system prompt with each question. */
function currentContext(): CopilotContext {
	const locale = i18n.global.locale.value;
	const c = connection.value;
	if (activeTab.value?.kind === 'board') {
		const board = useBoards().boards.value.find(b => b.id === activeTab.value?.id);
		// Main reads the View itself (widgets, variables, connections) from the vault by its id.
		return { locale, tab: 'board', object: board?.name, ...(board ? { boardId: board.id } : {}) };
	}
	if (!c) return { locale };
	const tab = activeTab.value;
	const base: CopilotContext = { locale, connectionId: c.id, engine: c.engine };
	if (!tab) return base;
	const cap = (text: string | undefined): string | undefined => (text ? text.slice(0, CONTEXT_SQL_MAX) : undefined);
	switch (tab.kind) {
		case 'table':
			return { ...base, tab: 'table', schema: tab.schema, table: tab.table };
		case 'console': {
			const doc = docs.consoles.value.find(x => x.id === tab.id);
			return { ...base, tab: 'console', object: doc?.name, schema: doc?.schema, sql: cap(doc?.sql) };
		}
		case 'file':
			return { ...base, tab: 'file', object: objectName.value ?? undefined, sql: cap(tab.id ? docs.buffers.get(tab.id)?.content : undefined) };
		case 'virtual': {
			const view = explorer.virtualViews.value.find(v => v.id === tab.id);
			return { ...base, tab: 'virtual', object: view?.name, sql: cap(view?.sql) };
		}
		default:
			return { ...base, tab: tab.kind, schema: tab.schema };
	}
}

const errorText = (err: unknown): string => String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

const replying = (): CopilotMessage | undefined => {
	const last = messages.value.at(-1);
	return last?.role === 'assistant' && last.pending ? last : undefined;
};
/** The shown conversation is answering. */
const streaming = computed(() => !!replying());

function finish(patch: Partial<CopilotMessage>): void {
	const reply = replying();
	if (reply) Object.assign(reply, { pending: false }, patch);
}

async function refreshChats(): Promise<void> {
	try {
		chats.value = await window.api.copilot.chats();
	} catch {
		chats.value = [];
	}
}

// ---- what main asks the window to do ----

async function perform(action: CopilotUiAction): Promise<CopilotUiResult> {
	const t = i18n.global.t;
	switch (action.kind) {
		case 'connect': {
			await explorer.connect(action.connectionId);
			const session = explorer.sessions.get(action.connectionId);
			return session?.status === 'connected' ? { ok: true, detail: session.serverVersion } : { ok: false, error: session?.error || 'Could not connect' };
		}
		case 'openTable':
			explorer.selectTable({ connectionId: action.connectionId, schema: action.schema, table: action.table });
			return { ok: true };
		case 'openConsole':
			await docs.newConsole(action.connectionId, t('copilot.consoleName'), `${action.sql.replace(/\s+$/, '')}\n`, action.schema);
			return { ok: true };
		case 'createVirtualView': {
			// The same path as the "New virtual view" dialog: save in the vault, then open it.
			const view = await explorer.saveVirtualView({ connectionId: action.connectionId, name: action.name, sql: action.sql });
			if (!view) return { ok: false, error: 'Not saved' };
			explorer.selectVirtualView(view);
			return { ok: true };
		}
		case 'openBoard': {
			// Main saved it: the list is reloaded, then the View is shown (an open tab shows the change).
			const boards = useBoards();
			await boards.load();
			if (!boards.boards.value.some(b => b.id === action.boardId)) return { ok: false, error: 'Not found' };
			boards.select(action.boardId);
			return { ok: true };
		}
	}
	// An action this window does not know (yet) still gets an answer, so main does not wait for it.
	return { ok: false, error: 'This window cannot do that' };
}

function onEvent(event: CopilotEvent): void {
	if (useSession().phase.value !== 'unlocked') {
		if (event.type === 'ui') void window.api.copilot.uiResult(event.requestId, { ok: false, error: 'The vault is locked' });
		return;
	}
	// A conversation in the background still does what it asks of the window (the user asked for it there).
	if (event.type === 'ui') {
		void perform(event.action)
			.catch((err): CopilotUiResult => ({ ok: false, error: errorText(err) }))
			.then(result => window.api.copilot.uiResult(event.requestId, result));
	}
	const shown = event.chatId === chatId.value && loading !== event.chatId;
	if (shown && event.seq > lastSeq) {
		lastSeq = event.seq;
		applyCopilotEvent(messages.value, event);
	}
	if (event.type === 'done' || event.type === 'error') void refreshChats();
}
window.api.copilot.onEvent(onEvent);

async function send(text: string = draft.value): Promise<void> {
	const prompt = text.trim();
	if (!prompt || streaming.value || !configured.value || !settings.value?.noticeAccepted) return;
	draft.value = '';
	// The same two messages main adds; its events then fill the answer.
	const id = chatId.value;
	const nextId = (messages.value.at(-1)?.id ?? 0) + 1;
	messages.value.push({ id: nextId, role: 'user', text: prompt, parts: [] }, { id: nextId + 1, role: 'assistant', text: '', parts: [], pending: true });
	try {
		const summary = await window.api.copilot.send(id, prompt, currentContext());
		chats.value = [summary, ...chats.value.filter(c => c.id !== summary.id)];
	} catch (err) {
		if (chatId.value === id) finish({ error: errorText(err) });
	}
}

function stop(): void {
	if (!streaming.value) return;
	const id = chatId.value;
	void window.api.copilot.stop(id);
	// Main confirms with `done: stopped`; this only keeps a hanging request from blocking the composer.
	setTimeout(() => {
		if (chatId.value === id && replying()) finish({ stopped: true });
	}, 4000);
}

function show(id: string, list: CopilotMessage[], seq: number): void {
	chatId.value = id;
	messages.value = list;
	lastSeq = seq;
}

/** A new, empty conversation; one still answering goes on in the background. */
function newChat(): void {
	loading = null;
	show(newChatId(), [], 0);
	draft.value = '';
	focusRequest.value++;
}

/** Shows a saved conversation (main's copy, so it includes what happened while it was in the background). */
async function openChat(id: string): Promise<void> {
	if (id === chatId.value && loading !== id) return;
	loading = id;
	show(id, [], 0);
	try {
		const snapshot = await window.api.copilot.loadChat(id);
		if (chatId.value !== id) return;
		loading = null;
		if (!snapshot) {
			newChat();
			void refreshChats();
			return;
		}
		show(id, snapshot.messages, snapshot.seq);
		focusRequest.value++;
	} catch {
		if (chatId.value === id) newChat();
	}
}

async function renameChat(id: string, title: string): Promise<void> {
	if (!title.trim()) return;
	await window.api.copilot.renameChat(id, title);
	await refreshChats();
}

/** Asks first; deleting the shown conversation starts a new one. */
async function deleteChat(id: string): Promise<void> {
	const t = i18n.global.t;
	const title = chats.value.find(c => c.id === id)?.title ?? '';
	const ok = await useConfirm().confirm({ title: t('copilot.chats.deleteTitle'), message: t('copilot.chats.deleteMessage', { title }), confirmLabel: t('copilot.chats.delete'), cancelLabel: t('copilot.chats.cancel'), destructive: true });
	if (!ok) return;
	await window.api.copilot.deleteChat(id);
	if (id === chatId.value) newChat();
	await refreshChats();
}

async function acceptNotice(): Promise<void> {
	settings.value = await window.api.copilot.updateSettings({ noticeAccepted: true });
	focusRequest.value++;
}

/**
 * Opens the copilot on a new conversation with a prepared question (the Performance tab, a console's
 * "Explain"): asked right away when it is set up and the notice is accepted, else left in the composer.
 */
function ask(prompt: string): void {
	open.value = true;
	newChat();
	if (configured.value && settings.value?.noticeAccepted && !streaming.value) void send(prompt);
	else {
		draft.value = prompt;
		focusRequest.value++;
	}
}

function toggle(): void {
	open.value = !open.value;
	if (open.value) focusRequest.value++;
}

function close(): void {
	open.value = false;
}

function saveWidth(): void {
	localStorage.setItem(WIDTH_KEY, String(width.value));
}

function resetWidth(): void {
	width.value = DEFAULT_WIDTH;
	localStorage.removeItem(WIDTH_KEY);
}

// Locking forgets the shown chat and the list (they hold schemas and data) and the account's settings;
// main drops its copies too, the vault keeps them encrypted.
const { phase } = useSession();
watch(
	phase,
	next => {
		if (next === 'unlocked') {
			void loadSettings();
			void refreshChats();
		} else {
			newChat();
			draft.value = '';
			chats.value = [];
			settings.value = null;
		}
	},
	{ immediate: true },
);

export function useCopilot() {
	return {
		open,
		width,
		messages,
		draft,
		streaming,
		focusRequest,
		chatId,
		chats,
		current,
		refreshChats,
		openChat,
		renameChat,
		deleteChat,
		connection,
		objectName,
		settings,
		configured,
		modelLabel,
		loadSettings,
		applySettings,
		acceptNotice,
		send,
		ask,
		stop,
		newChat,
		toggle,
		close,
		saveWidth,
		resetWidth,
	};
}
