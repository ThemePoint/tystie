import { shallowRef, type Component } from 'vue';

/** An item with `children` opens a submenu; choosing a child resolves with the child's id. */
export type ContextMenuItem = { type: 'separator' } | { id: string; label: string; icon?: Component; detail?: string; enabled?: boolean; checked?: boolean; danger?: boolean; children?: ContextMenuItem[] };

interface OpenMenu {
	x: number;
	y: number;
	/** The button the menu was opened from; the menu then hangs below (or above) it instead of at the pointer. */
	anchor?: DOMRect;
	items: ContextMenuItem[];
	resolve: (id: string | null) => void;
}

/** The one open context menu of the window; rendered by UiContextMenu in App.vue. */
const menu = shallowRef<OpenMenu | null>(null);

/**
 * Opens a menu; resolves with the chosen item's id, or null. A right-click opens it at the pointer; a
 * click on a button opens it at that button, so it does not cover it.
 */
function showContextMenu(event: MouseEvent, items: ContextMenuItem[]): Promise<string | null> {
	menu.value?.resolve(null);
	const target = event.currentTarget;
	const isButton = target instanceof HTMLButtonElement || (target instanceof HTMLElement && target.getAttribute('role') === 'button');
	const anchor = event.type !== 'contextmenu' && isButton ? target.getBoundingClientRect() : undefined;
	return new Promise(resolve => {
		menu.value = { x: event.clientX, y: event.clientY, anchor, items, resolve };
	});
}

function closeContextMenu(id: string | null = null): void {
	const open = menu.value;
	menu.value = null;
	open?.resolve(id);
}

export function useContextMenu() {
	return { menu, showContextMenu, closeContextMenu };
}
