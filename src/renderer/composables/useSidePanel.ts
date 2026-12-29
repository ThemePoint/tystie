import { ref, type Ref } from 'vue';

const MIN = 320;
/** Space the panel always leaves to its left, so the list stays reachable. */
const KEEP = 160;

/**
 * Width of a panel lying over the right side of `container`, changed by dragging its left edge.
 * Kept per `key` across restarts.
 */
export function useSidePanel(key: string, container: Readonly<Ref<HTMLElement | null>>, initial: number = 420) {
	const storageKey = `querynook.panelWidth.${key}`;
	const saved = Number(localStorage.getItem(storageKey));
	const width = ref<number>(Number.isFinite(saved) && saved >= MIN ? saved : initial);

	const clamp = (value: number): number => {
		const room = container.value?.getBoundingClientRect().width ?? Infinity;
		return Math.round(Math.max(MIN, Math.min(value, room - KEEP)));
	};

	function startResize(event: PointerEvent): void {
		const handle = event.currentTarget as HTMLElement;
		handle.setPointerCapture(event.pointerId);
		const startX = event.clientX;
		const startWidth = width.value;
		const move = (e: PointerEvent): void => {
			width.value = clamp(startWidth + startX - e.clientX);
		};
		const stop = (): void => {
			handle.removeEventListener('pointermove', move);
			handle.removeEventListener('pointerup', stop);
			localStorage.setItem(storageKey, String(width.value));
		};
		handle.addEventListener('pointermove', move);
		handle.addEventListener('pointerup', stop);
	}
	function reset(): void {
		width.value = clamp(initial);
		localStorage.removeItem(storageKey);
	}

	return { width, startResize, reset };
}
