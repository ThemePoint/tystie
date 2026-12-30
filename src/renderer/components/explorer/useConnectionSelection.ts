import { computed, ref } from 'vue';
import { useExplorer } from '../../composables/useExplorer';
import { useCategoryFold } from './categoryFold';

/**
 * Several connections at once in the explorer: ⌘/Ctrl-click adds or removes one, ⇧-click selects
 * the range from the last clicked one, in the order the tree shows them. A plain click ends it.
 * Dragging moves the selection (or just the dragged row) and shows where it would land.
 */
const picked = ref<Set<string>>(new Set());
let anchor: string | null = null;

/** Where dragged connections would land: next to a connection, or at the end of a category group. */
export type DropSpot = { kind: 'row'; id: string; position: 'before' | 'after' } | { kind: 'group'; categoryId: string | null };
const dragging = ref<string[]>([]);
const spot = ref<DropSpot | null>(null);

export const DRAG_TYPE = 'application/x-tystie-connections';

export function useConnectionSelection() {
	const { groupedConnections, selectedConnectionId, selectConnection, arrangeConnections } = useExplorer();
	const { isFolded } = useCategoryFold();
	/** The connections in tree order (as grouped and filtered right now). Folded groups are left out, so ⌘A and ⇧-ranges never take rows nobody sees. */
	const order = computed(() => groupedConnections.value.flatMap(g => (isFolded(g.category?.id ?? null) ? [] : g.connections.map(c => c.id))));

	/** Click on a connection row. Returns true when the click only changed the selection. */
	function click(event: MouseEvent, id: string): boolean {
		if (event.shiftKey && anchor) {
			const ids = order.value;
			const [a, b] = [ids.indexOf(anchor), ids.indexOf(id)].sort((x, y) => x - y);
			if (a >= 0) {
				picked.value = new Set(ids.slice(a, b + 1));
				return true;
			}
		}
		if (event.metaKey || event.ctrlKey) {
			const next = new Set(picked.value);
			// Starting a selection: the open connection is part of it.
			if (!next.size && selectedConnectionId.value && selectedConnectionId.value !== id) next.add(selectedConnectionId.value);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			picked.value = next;
			anchor = id;
			return true;
		}
		clear();
		anchor = id;
		return false;
	}
	/** ⇧↑ / ⇧↓: the range from the anchor (or the open connection) to `id`. */
	function extendTo(id: string): void {
		const ids = order.value;
		const from = anchor && ids.includes(anchor) ? anchor : selectedConnectionId.value && ids.includes(selectedConnectionId.value) ? selectedConnectionId.value : id;
		anchor = from;
		const [a, b] = [ids.indexOf(from), ids.indexOf(id)].sort((x, y) => x - y);
		picked.value = new Set(ids.slice(a, b + 1));
	}
	/** ⌘A: every connection the tree shows right now (filter and search apply). */
	function selectAll(): void {
		picked.value = new Set(order.value);
	}
	/** What ⌘⌫ deletes: the selection, or else the open connection. */
	const target = (): string[] => (picked.value.size ? order.value.filter(x => picked.value.has(x)) : selectedConnectionId.value ? [selectedConnectionId.value] : []);
	function clear(): void {
		if (picked.value.size) picked.value = new Set();
	}
	const isPicked = (id: string): boolean => picked.value.has(id);
	/** The connections an action on `id` applies to: the selection when `id` is part of it. */
	const scope = (id: string): string[] => (picked.value.has(id) && picked.value.size > 1 ? order.value.filter(x => picked.value.has(x)) : [id]);

	// ---- drag & drop ----
	function dragStart(event: DragEvent, id: string): void {
		const ids = scope(id);
		dragging.value = ids;
		if (!event.dataTransfer) return;
		event.dataTransfer.effectAllowed = 'move';
		event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
	}
	function dragEnd(): void {
		dragging.value = [];
		spot.value = null;
	}
	const isDraggingConnections = (event: DragEvent): boolean => !!dragging.value.length && !!event.dataTransfer?.types.includes(DRAG_TYPE);

	/** Over a connection row: above or below its middle. */
	function overRow(event: DragEvent, id: string): void {
		if (!isDraggingConnections(event)) return;
		event.preventDefault();
		event.stopPropagation();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
		if (dragging.value.includes(id)) {
			spot.value = null;
			return;
		}
		const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
		spot.value = { kind: 'row', id, position: event.clientY < box.top + box.height / 2 ? 'before' : 'after' };
	}
	function overGroup(event: DragEvent, categoryId: string | null): void {
		if (!isDraggingConnections(event)) return;
		event.preventDefault();
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
		spot.value = { kind: 'group', categoryId };
	}
	async function drop(event: DragEvent): Promise<void> {
		if (!isDraggingConnections(event)) return;
		event.preventDefault();
		event.stopPropagation();
		const ids = dragging.value;
		const at = spot.value;
		dragEnd();
		if (!at) return;
		await arrangeConnections(at.kind === 'row' ? { ids, target: at.id, position: at.position } : { ids, target: null, position: 'after', categoryId: at.categoryId });
		// Moved together, kept selected together.
		if (ids.length > 1) picked.value = new Set(ids);
	}

	return { picked, isPicked, click, extendTo, selectAll, target, order, clear, scope, selectConnection, dragging, spot, dragStart, dragEnd, overRow, overGroup, drop };
}
