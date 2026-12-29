import { ref, watch, type Ref } from 'vue';

/** List or gallery for one kind of view, kept across restarts. */
export function useLayout(key: string): Ref<'list' | 'gallery'> {
	const storageKey = `querynook.layout.${key}`;
	const layout = ref<'list' | 'gallery'>(localStorage.getItem(storageKey) === 'gallery' ? 'gallery' : 'list');
	watch(layout, value => localStorage.setItem(storageKey, value));
	return layout;
}
