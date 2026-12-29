import { shallowRef, triggerRef } from 'vue';
import type { LogEntry } from '../../shared/ipc';
import { useExplorer } from './useExplorer';
import { useView } from './useView';

const MAX_ENTRIES = 2000;

// Module-level: entries are collected from startup on, whichever page is open.
const entries = shallowRef<LogEntry[]>([]);
let started = false;

function add(entry: LogEntry): void {
	entries.value.push(entry);
	if (entries.value.length > MAX_ENTRIES) entries.value.splice(0, entries.value.length - MAX_ENTRIES);
	triggerRef(entries);
}

/** Loads what main has collected so far and follows new entries. Call once at startup. */
async function startLogs(): Promise<void> {
	if (started) return;
	started = true;
	window.api.logs.onEntry(add);
	const known = new Set(entries.value.map(e => e.id));
	entries.value = [...(await window.api.logs.list()).filter(e => !known.has(e.id)), ...entries.value].sort((a, b) => a.id - b.id);
}

export function useLogs() {
	const { selectedConnection, selectConnection } = useExplorer();
	const { connectionSection, openSettings } = useView();
	return {
		entries,
		startLogs,
		/** The logs of one connection (its page, section Logs). */
		showConnectionLogs: (id: string): void => {
			selectConnection(id);
			connectionSection.value = 'logs';
		},
		/** Title bar / ⇧⌘L: the selected connection's logs, otherwise the app log in the settings. */
		openLogs: (): void => {
			if (selectedConnection.value) {
				selectConnection(selectedConnection.value.id);
				connectionSection.value = 'logs';
			} else openSettings('logs');
		},
		openFile: (): Promise<void> => window.api.logs.openFile(),
	};
}
