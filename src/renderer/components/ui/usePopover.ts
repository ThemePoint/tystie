import { onBeforeUnmount, onMounted, ref, type CSSProperties, type Ref } from 'vue';

/**
 * A popover hung below (or above) an anchor, for editors that open from a grid cell. Clicking outside
 * anchor and popover calls `outside`.
 */
export function usePopover(anchor: Ref<HTMLElement | null>, size: { width: number; height: number }, outside: () => void) {
	const pop = ref<HTMLElement | null>(null);
	const style = ref<CSSProperties>({});
	function place(): void {
		const box = anchor.value?.getBoundingClientRect();
		if (!box) return;
		const below = window.innerHeight - box.bottom - 8;
		style.value = {
			left: `${Math.max(8, Math.min(box.left, window.innerWidth - size.width - 8))}px`,
			width: `${size.width}px`,
			...(below >= size.height || below >= box.top ? { top: `${box.bottom + 4}px` } : { bottom: `${window.innerHeight - box.top + 4}px` }),
		};
	}
	function onPointerDown(event: PointerEvent): void {
		const target = event.target as Node;
		if (anchor.value?.contains(target) || pop.value?.contains(target)) return;
		// Menus and lists opened from inside the popover live elsewhere in the page.
		if ((target as Element).closest?.('[data-popover-layer]')) return;
		outside();
	}
	onMounted(() => window.addEventListener('pointerdown', onPointerDown, true));
	onBeforeUnmount(() => window.removeEventListener('pointerdown', onPointerDown, true));
	return { pop, style, place };
}
