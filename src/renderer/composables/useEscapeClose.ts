import { onBeforeUnmount, onMounted, type Ref } from 'vue';

/** Where Escape belongs to something else: typing, an editor, an open dialog or menu. */
function escapeTaken(event: KeyboardEvent): boolean {
	const target = event.target as HTMLElement | null;
	if (target?.closest('input, textarea, select, [contenteditable="true"], .cm-editor')) return true;
	return !!document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]:not([hidden])');
}

/**
 * Escape closes a side panel, as long as it is on screen (a hidden tab's page stays mounted)
 * and nothing in front of it wants the key.
 */
export function useEscapeClose(panel: Ref<HTMLElement | null>, close: () => void): void {
	const onKeydown = (event: KeyboardEvent): void => {
		if (event.key !== 'Escape' || event.defaultPrevented || !panel.value || panel.value.offsetParent === null || escapeTaken(event)) return;
		event.preventDefault();
		close();
	};
	onMounted(() => window.addEventListener('keydown', onKeydown));
	onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
}
