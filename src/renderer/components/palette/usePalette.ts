import { ref } from 'vue';

/** Whether the command palette (⌘K) is open, and what it opened last (newest first, kept across restarts). */
const open = ref<boolean>(false);
const RECENT_KEY = 'querynook.palette.recent';
const RECENT_MAX = 8;

function readRecent(): string[] {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
		return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string').slice(0, RECENT_MAX) : [];
	} catch {
		return [];
	}
}
const recent = ref<string[]>(readRecent());

/** Moves an item (by its palette id) to the front of the recent list. */
function remember(id: string): void {
	recent.value = [id, ...recent.value.filter(x => x !== id)].slice(0, RECENT_MAX);
	localStorage.setItem(RECENT_KEY, JSON.stringify(recent.value));
}

export function usePalette() {
	return {
		open,
		recent,
		remember,
		show: (): void => void (open.value = true),
		close: (): void => void (open.value = false),
		toggle: (): void => void (open.value = !open.value),
	};
}
