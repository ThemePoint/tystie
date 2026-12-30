import { ref, watch } from 'vue';
import { useExplorer } from '../../composables/useExplorer';

/**
 * Category groups in the Connections tree fold like the sections. Kept across restarts. A search
 * shows every match, and a single picked category has no heading, so neither folds anything.
 */
const KEY = 'tystie.explorer.collapsedCategories';
/** The group of connections without a category. */
const UNCATEGORIZED = '';

function read(): Set<string> {
	try {
		const saved = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
		return new Set(Array.isArray(saved) ? saved.filter((x): x is string => typeof x === 'string') : []);
	} catch {
		return new Set();
	}
}
const collapsed = ref<Set<string>>(read());
watch(collapsed, value => localStorage.setItem(KEY, JSON.stringify([...value])));

export function useCategoryFold() {
	const { search, activeCategory } = useExplorer();
	const keyOf = (categoryId: string | null): string => categoryId ?? UNCATEGORIZED;
	/** Whether the group's headings are shown at all, and so whether folding applies. */
	const foldable = (): boolean => (activeCategory.value === 'all' || activeCategory.value === 'favorites') && !search.value.trim();
	const isFolded = (categoryId: string | null): boolean => foldable() && collapsed.value.has(keyOf(categoryId));
	function toggle(categoryId: string | null): void {
		const next = new Set(collapsed.value);
		const key = keyOf(categoryId);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		collapsed.value = next;
	}
	return { isFolded, toggle };
}
