import { ref } from 'vue';

/** A short message at the bottom of the window (e.g. „Copied“); one at a time, the newest replaces the last. */
export interface Toast {
	id: number;
	text: string;
	kind: 'success' | 'error';
}

const toast = ref<Toast | null>(null);
let timer: ReturnType<typeof setTimeout> | undefined;
let counter = 0;

export function showToast(text: string, kind: Toast['kind'] = 'success', ms: number = 1800): void {
	clearTimeout(timer);
	// A new id restarts the entry animation, so copying twice in a row is visible too.
	toast.value = { id: ++counter, text, kind };
	timer = setTimeout(() => (toast.value = null), ms);
}

export function useToast() {
	return { toast };
}
