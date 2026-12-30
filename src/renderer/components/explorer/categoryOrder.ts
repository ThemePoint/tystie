import { ref } from 'vue';
import { useExplorer } from '../../composables/useExplorer';

/**
 * Category groups in the Connections tree are sorted by dragging their headings, or with ⌥↑/⌥↓ on a
 * focused heading. The order is the same as in the settings, stored in the vault. "Uncategorized"
 * stays last: it cannot be moved, and dropping on it moves a category to the end.
 */
const MIME = 'application/x-tystie-category';
const dragging = ref<string | null>(null);
/** Where the dragged category would land: before or after a heading (`null`: Uncategorized, i.e. the end). */
const dropAt = ref<{ categoryId: string | null; after: boolean } | null>(null);

export function useCategoryOrder() {
	const { categories, groupedConnections, reorderCategories } = useExplorer();

	const isDraggingCategory = (event: DragEvent): boolean => !!dragging.value && !!event.dataTransfer?.types.includes(MIME);

	function dragStart(event: DragEvent, categoryId: string | null): void {
		// Uncategorized has no place in the order. Its heading is not draggable at all.
		if (!categoryId || !event.dataTransfer) return;
		event.stopPropagation();
		dragging.value = categoryId;
		event.dataTransfer.effectAllowed = 'move';
		event.dataTransfer.setData(MIME, categoryId);
	}
	function dragEnd(): void {
		dragging.value = null;
		dropAt.value = null;
	}
	/** Over a heading: the upper half means before it, the lower half after it. Returns false for other drags. */
	function dragOver(event: DragEvent, categoryId: string | null): boolean {
		if (!isDraggingCategory(event)) return false;
		event.preventDefault();
		event.stopPropagation();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
		const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
		dropAt.value = categoryId === dragging.value ? null : { categoryId, after: categoryId !== null && event.clientY > box.top + box.height / 2 };
		return true;
	}
	/** Returns false for other drags (connections), which the heading handles itself. */
	function drop(event: DragEvent): boolean {
		if (!isDraggingCategory(event)) return false;
		event.preventDefault();
		event.stopPropagation();
		const id = dragging.value;
		const at = dropAt.value;
		dragEnd();
		if (id && at) void move(id, at.categoryId, at.after);
		return true;
	}

	/** Puts `id` before or after `target`, or at the end (`target` null). */
	async function move(id: string, target: string | null, after: boolean): Promise<void> {
		const before = categories.value.map(c => c.id);
		const ids = before.filter(x => x !== id);
		const index = target === null ? ids.length : ids.indexOf(target) + (after ? 1 : 0);
		if (index < 0) return;
		ids.splice(index, 0, id);
		if (ids.join() !== before.join()) await reorderCategories(ids);
	}

	/** ⌥↑/⌥↓ on a heading: swaps with the neighbouring group the tree shows. */
	function moveByKey(event: KeyboardEvent, categoryId: string | null): void {
		if (!categoryId || !event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
		event.preventDefault();
		event.stopPropagation();
		const shown = groupedConnections.value.map(g => g.category?.id ?? null).filter((x): x is string => x !== null);
		const at = shown.indexOf(categoryId);
		const neighbour = shown[at + (event.key === 'ArrowUp' ? -1 : 1)];
		if (at >= 0 && neighbour) void move(categoryId, neighbour, event.key === 'ArrowDown');
	}

	const dropLine = (categoryId: string | null): 'before' | 'after' | null => (dropAt.value?.categoryId === categoryId ? (dropAt.value.after ? 'after' : 'before') : null);

	return { dragging, dragStart, dragEnd, dragOver, drop, moveByKey, dropLine };
}
