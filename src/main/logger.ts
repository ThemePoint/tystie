import log from 'electron-log/main';
import { randomBytes } from 'node:crypto';
import type { LogEntry, LogLevel, LogStep } from '../shared/ipc';

log.initialize();
log.transports.file.level = 'info';

// ---- in-app log view ----
// Recent entries are kept in memory for the log panel (the file keeps everything). Listeners get
// every new entry, e.g. to push it to the window.

const MAX_ENTRIES = 1000;
const MAX_TEXT = 4000;
const entries: LogEntry[] = [];
const listeners = new Set<(entry: LogEntry) => void>();
let nextId = 1;

const CONNECTION_SCOPE = /^conn:([^#]+)(?:#([a-z0-9]+):(start|ok|done|fail|info))?$/;

/** Logger for everything about one connection; its entries show up in that connection's log. */
export const connectionLog = (connectionId: string): ReturnType<typeof log.scope> => log.scope(`conn:${connectionId}`);

/** The steps of one connection attempt, shown together as a timeline in the connection's log. */
export interface AttemptLog {
	start: (text: string) => void;
	ok: (text: string) => void;
	done: (text: string) => void;
	fail: (text: string) => void;
	info: (text: string) => void;
}

export function attemptLog(connectionId: string): AttemptLog {
	const attempt = randomBytes(4).toString('hex');
	const write = (step: LogStep, text: string): void => {
		const scoped = log.scope(`conn:${connectionId}#${attempt}:${step}`);
		if (step === 'fail') scoped.error(text);
		else scoped.info(text);
	};
	return { start: t => write('start', t), ok: t => write('ok', t), done: t => write('done', t), fail: t => write('fail', t), info: t => write('info', t) };
}

const LEVELS: Record<string, LogLevel> = { error: 'error', warn: 'warn', info: 'info', verbose: 'debug', debug: 'debug', silly: 'debug' };

function format(value: unknown): string {
	if (typeof value === 'string') return value;
	if (value instanceof Error) return value.stack ?? value.message;
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

export function addLogEntry(level: LogLevel, text: string, source: LogEntry['source'], tags: Pick<LogEntry, 'connectionId' | 'attempt' | 'step' | 'area'> = {}): void {
	const entry: LogEntry = { id: nextId++, time: new Date().toISOString(), level, source, ...tags, text: text.slice(0, MAX_TEXT) };
	entries.push(entry);
	if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
	for (const listener of listeners) listener(entry);
}

const uiTransport = Object.assign(
	(message: { data: unknown[]; level: string; scope?: string; variables?: { processType?: string } }): void => {
		const fromRenderer = message.scope === 'renderer' || message.variables?.processType === 'renderer';
		// `conn:<id>[#<attempt>:<step>]` scopes (connectionLog / attemptLog) tag the entry instead of showing a prefix.
		const tagged = CONNECTION_SCOPE.exec(message.scope ?? '');
		const tags = tagged ? { connectionId: tagged[1], ...(tagged[2] ? { attempt: tagged[2], step: tagged[3] as LogStep } : {}) } : {};
		let text = message.data.map(format).join(' ');
		// A leading `[area]` (or a scope other than the connection ones) becomes its own field, shown as a label.
		let area = message.scope && message.scope !== 'renderer' && !tagged ? message.scope : undefined;
		const prefixed = /^\[([a-z][a-z-]{0,23})\]\s*/.exec(text);
		if (prefixed) {
			area = prefixed[1];
			text = text.slice(prefixed[0].length);
		}
		addLogEntry(LEVELS[message.level] ?? 'info', text, fromRenderer ? 'renderer' : 'main', { ...tags, ...(area ? { area } : {}) });
	},
	{ level: 'info' as const, transforms: [] },
);
(log.transports as unknown as Record<string, unknown>).ui = uiTransport;

export const recentLogEntries = (): LogEntry[] => [...entries];

export function onLogEntry(listener: (entry: LogEntry) => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export default log;
