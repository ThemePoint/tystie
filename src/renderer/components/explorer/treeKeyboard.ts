/**
 * Arrow keys in the explorer tree, read from the DOM: rows carry `data-tree-row`, expandable ones
 * `data-expanded="true|false"`, and children sit inside `[data-tree-children]` (their depth).
 * ↑/↓ move, → opens (or steps into the first child), ← closes (or goes to the parent), Enter/Space
 * opens the row like a click, Home/End jump. Moving focus does not open anything.
 */
const ROW = '[data-tree-row]';

const depthOf = (row: HTMLElement): number => {
	let depth = 0;
	for (let el = row.parentElement?.closest('[data-tree-children]'); el; el = el.parentElement?.closest('[data-tree-children]')) depth++;
	// Category headings sit above their connections, so ← on a connection steps up to its heading.
	if (row.dataset.treeRow === 'category') return -1;
	return depth + (row.dataset.treeRow === 'connection' ? 0 : 1);
};

function focusRow(row: HTMLElement | undefined): void {
	if (!row) return;
	row.focus();
	row.scrollIntoView({ block: 'nearest' });
}

/** Toggles a row: the connection's chevron button, or the row itself (an expandable row toggles on click). */
function toggle(row: HTMLElement): void {
	const button = row.querySelector<HTMLElement>('[data-tree-toggle]');
	(button ?? row).click();
}

export function onTreeKeydown(event: KeyboardEvent, root: HTMLElement | null): void {
	if (!root || event.metaKey || event.ctrlKey || event.altKey) return;
	const rows = [...root.querySelectorAll<HTMLElement>(ROW)];
	if (rows.length === 0) return;
	const current = (event.target as HTMLElement).closest<HTMLElement>(ROW);
	const i = current ? rows.indexOf(current) : -1;
	const expanded = current?.dataset.expanded;
	let handled = true;
	switch (event.key) {
		case 'ArrowDown':
			focusRow(rows[Math.min(i + 1, rows.length - 1)]);
			break;
		case 'ArrowUp':
			focusRow(rows[Math.max(i - 1, 0)]);
			break;
		case 'Home':
			focusRow(rows[0]);
			break;
		case 'End':
			focusRow(rows[rows.length - 1]);
			break;
		case 'ArrowRight':
			if (!current) focusRow(rows[0]);
			else if (expanded === 'false') toggle(current);
			else if (expanded === 'true') focusRow(rows[i + 1]);
			break;
		case 'ArrowLeft':
			if (!current) break;
			if (expanded === 'true') toggle(current);
			else {
				const depth = depthOf(current);
				for (let j = i - 1; j >= 0; j--)
					if (depthOf(rows[j]) < depth) {
						focusRow(rows[j]);
						break;
					}
			}
			break;
		case 'Enter':
		case ' ':
			if (current) current.click();
			break;
		default:
			handled = false;
	}
	if (handled) event.preventDefault();
}
