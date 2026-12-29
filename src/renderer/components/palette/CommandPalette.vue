<script setup lang="ts">
	import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Search } from 'lucide-vue-next';
	import EngineBadge from '../ui/EngineBadge.vue';
	import EnvironmentBadge from '../ui/EnvironmentBadge.vue';
	import { useExplorer } from '../../composables/useExplorer';
	import { usePalette } from './usePalette';
	import { usePaletteItems, type PaletteGroup, type PaletteItem } from './usePaletteItems';
	import { scoreItem, tokenize } from './fuzzy';
	import { shortcut } from '../../keys';

	/**
	 * ⌘K: one field over connections, tables (from the loaded schema caches), Views, consoles, files,
	 * settings pages and actions. `>` searches actions only. ↵ opens, ⌘↵ opens in the right pane.
	 */
	const { t } = useI18n();
	const palette = usePalette();
	const items = usePaletteItems();
	const { selectedConnectionId, statusOf } = useExplorer();

	const query = ref<string>('');
	const input = ref<HTMLInputElement | null>(null);
	const list = ref<HTMLElement | null>(null);
	const active = ref<number>(0);

	const actionsOnly = computed(() => query.value.trimStart().startsWith('>'));
	const text = computed(() => (actionsOnly.value ? query.value.trimStart().slice(1) : query.value).trim());

	/** Order of the groups when scores tie, and with an empty query. */
	const ORDER: PaletteGroup[] = ['connections', 'tables', 'views', 'queries', 'querybook', 'actions', 'settings'];
	/** Rows per group; the rest is counted ("12 more"). */
	const CAP: Record<PaletteGroup, number> = { connections: 6, tables: 10, views: 5, queries: 5, querybook: 5, actions: 6, settings: 4 };

	const pool = computed(() => (actionsOnly.value ? [items.actions.value] : ORDER.map(g => items[g].value)));

	interface Hit {
		item: PaletteItem;
		score: number;
	}
	/**
	 * The last search's hits: typing on (the query growing at its end) only rescans those, since a longer
	 * query can only match fewer candidates. Thousands of tables then cost one full scan per word.
	 */
	let last: { text: string; pool: PaletteItem[][]; hits: Hit[] } | null = null;

	function search(value: string): Hit[] {
		const tokens = tokenize(value);
		const narrowed = last && last.pool === pool.value && last.text && value.startsWith(last.text) && !/\s$/.test(last.text);
		const hits: Hit[] = [];
		const consider = (item: PaletteItem): void => {
			const score = scoreItem(item.hay, item.context, tokens);
			if (score) hits.push({ item, score: score + (item.boost ?? 0) + (recentRank.value.get(item.id) ?? 0) });
		};
		if (narrowed) for (const hit of last!.hits) consider(hit.item);
		else for (const group of pool.value) for (const item of group) consider(item);
		last = { text: value, pool: pool.value, hits };
		return hits;
	}

	/** Recently opened ones rank a little higher while searching too. */
	const recentRank = computed(() => new Map(palette.recent.value.map((id, i) => [id, 60 - i * 6])));

	const byId = computed(() => {
		const map = new Map<string, PaletteItem>();
		for (const group of ORDER) for (const item of items[group].value) map.set(item.id, item);
		return map;
	});

	interface Section {
		group: PaletteGroup | 'recent';
		items: PaletteItem[];
		more: number;
	}

	/** With an empty query: recent ones, then live and favourite connections, then the common actions. */
	function idle(): Section[] {
		const recent = palette.recent.value.map(id => byId.value.get(id)).filter((x): x is PaletteItem => !!x);
		const seen = new Set(recent.map(x => x.id));
		const connections = [...items.connections.value]
			.filter(x => !seen.has(x.id) && (x.boost ?? 0) > 0)
			.sort((a, b) => (b.boost ?? 0) - (a.boost ?? 0))
			.slice(0, CAP.connections);
		// Actions of the open connection first, then the general ones.
		const current = selectedConnectionId.value;
		const mine = current ? items.actions.value.filter(x => x.id.endsWith(`:${current}`) && !seen.has(x.id)) : [];
		const general = items.actions.value.filter(x => !x.id.slice(2).includes(':') && !seen.has(x.id));
		const actions = [...mine, ...general];
		return [
			{ group: 'recent' as const, items: actionsOnly.value ? recent.filter(x => x.group === 'actions') : recent, more: 0 },
			{ group: 'connections' as const, items: actionsOnly.value ? [] : connections, more: 0 },
			{ group: 'actions' as const, items: actions, more: 0 },
		].filter(s => s.items.length);
	}

	/** Hits grouped; groups ordered by their best hit, so the best match is always the first row. */
	const sections = computed<Section[]>(() => {
		if (!text.value) {
			last = null;
			return idle();
		}
		const groups = new Map<PaletteGroup, Hit[]>();
		for (const hit of search(text.value)) {
			const list = groups.get(hit.item.group);
			if (list) list.push(hit);
			else groups.set(hit.item.group, [hit]);
		}
		return [...groups.entries()]
			.map(([group, hits]) => ({ group, top: best(hits, CAP[group]), total: hits.length }))
			.sort((a, b) => b.top[0].score - a.top[0].score || ORDER.indexOf(a.group) - ORDER.indexOf(b.group))
			.map(({ group, top, total }) => ({ group, items: top.map(h => h.item), more: total - top.length }));
	});

	const better = (a: Hit, b: Hit): boolean => a.score > b.score || (a.score === b.score && a.item.label.length < b.item.label.length);
	/** The `n` best hits, best first, without sorting all of them (a single letter can hit tens of thousands of tables). */
	function best(hits: Hit[], n: number): Hit[] {
		const top: Hit[] = [];
		for (const hit of hits) {
			if (top.length === n && !better(hit, top[n - 1])) continue;
			let i = top.length === n ? n - 1 : top.length;
			while (i > 0 && better(hit, top[i - 1])) {
				top[i] = top[i - 1];
				i--;
			}
			top[i] = hit;
		}
		return top;
	}

	/** All rows in order, for the arrow keys. */
	const rows = shallowRef<PaletteItem[]>([]);
	watch(
		sections,
		next => {
			rows.value = next.flatMap(s => s.items);
			active.value = 0;
			void nextTick(() => list.value?.scrollTo({ top: 0 }));
		},
		{ immediate: true },
	);
	const indexOf = (item: PaletteItem): number => rows.value.indexOf(item);

	function move(by: number): void {
		const n = rows.value.length;
		if (!n) return;
		active.value = (active.value + by + n) % n;
		void nextTick(() => list.value?.querySelector<HTMLElement>('[data-active]')?.scrollIntoView({ block: 'nearest' }));
	}

	// Focus goes back where it was when the palette closes without opening anything.
	const previouslyFocused = document.activeElement as HTMLElement | null;
	let opened = false;

	async function run(item: PaletteItem | undefined, side: boolean): Promise<void> {
		if (!item) return;
		opened = true;
		palette.remember(item.id);
		palette.close();
		await item.run(side && !!item.side);
	}

	function onKeydown(event: KeyboardEvent): void {
		const modKey = event.metaKey || event.ctrlKey;
		if (event.key === 'ArrowDown' || (event.ctrlKey && event.key === 'n')) {
			event.preventDefault();
			move(1);
		} else if (event.key === 'ArrowUp' || (event.ctrlKey && event.key === 'p')) {
			event.preventDefault();
			move(-1);
		} else if (event.key === 'Enter' && !event.isComposing) {
			event.preventDefault();
			void run(rows.value[active.value], modKey);
		} else if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			palette.close();
		} else if (event.key === 'Tab') event.preventDefault();
	}

	/** Hover moves the selection only when the mouse really moves (not when the list scrolls under it). */
	function onPointerMove(item: PaletteItem): void {
		const i = indexOf(item);
		if (i >= 0) active.value = i;
	}

	onMounted(() => input.value?.focus());
	onBeforeUnmount(() => {
		if (!opened) previouslyFocused?.focus?.();
	});

	const groupLabel = (group: Section['group']): string => t(`palette.groups.${group}`);
	const live = (item: PaletteItem): boolean => item.group === 'connections' && statusOf(item.id.slice(2)) === 'connected';
</script>

<template>
	<div class="fixed inset-0 z-[70] bg-scrim/60 text-[13px] text-zinc-900" @pointerdown.self="palette.close()">
		<div
			role="dialog"
			aria-modal="true"
			:aria-label="t('palette.open')"
			class="palette-panel absolute top-[12vh] left-1/2 flex max-h-[70vh] w-[560px] max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-xl"
			@keydown="onKeydown"
		>
			<div class="flex h-11 shrink-0 items-center gap-2.5 border-b border-zinc-100 px-3.5">
				<Search class="size-4 shrink-0 text-zinc-400" />
				<input
					ref="input"
					v-model="query"
					type="text"
					spellcheck="false"
					autocomplete="off"
					role="combobox"
					aria-expanded="true"
					aria-controls="palette-list"
					:aria-activedescendant="rows.length ? `palette-row-${active}` : undefined"
					:placeholder="actionsOnly ? t('palette.placeholderActions') : t('palette.placeholder')"
					class="min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-zinc-400"
				/>
				<kbd class="keycap">esc</kbd>
			</div>

			<div id="palette-list" ref="list" role="listbox" class="min-h-0 flex-1 overflow-y-auto p-1.5">
				<template v-for="section in sections" :key="section.group">
					<div class="px-2.5 pt-2 pb-1 text-[11px] font-medium text-zinc-400" role="presentation">{{ groupLabel(section.group) }}</div>
					<button
						v-for="item in section.items"
						:id="`palette-row-${indexOf(item)}`"
						:key="`${section.group}:${item.id}`"
						type="button"
						role="option"
						tabindex="-1"
						:aria-selected="indexOf(item) === active"
						:data-active="indexOf(item) === active || undefined"
						class="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left"
						:class="indexOf(item) === active ? 'bg-zinc-100' : ''"
						@pointermove="onPointerMove(item)"
						@click="run(item, $event.metaKey || $event.ctrlKey)"
					>
						<EngineBadge v-if="item.engine" :engine="item.engine" />
						<component :is="item.icon" v-else-if="item.icon" class="size-4 shrink-0 text-zinc-400" />
						<span class="min-w-0 truncate text-zinc-900">{{ item.label }}</span>
						<EnvironmentBadge v-if="item.environment" :environment="item.environment" short />
						<span v-if="item.detail" class="min-w-0 flex-1 truncate text-xs text-zinc-400">{{ item.detail }}</span>
						<span v-else class="flex-1" />
						<span v-if="item.group === 'connections'" class="size-1.5 shrink-0 rounded-full" :class="live(item) ? 'bg-emerald-500' : 'bg-zinc-300'" />
						<span v-if="indexOf(item) === active && item.side" class="flex shrink-0 items-center gap-1 text-[11px] text-zinc-400"
							><kbd class="keycap">{{ shortcut('Mod-Return') }}</kbd></span
						>
					</button>
					<div v-if="section.more" class="px-2.5 pt-0.5 pb-1 text-xs text-zinc-400">{{ t('palette.more', { n: section.more }, section.more) }}</div>
				</template>
				<div v-if="!rows.length" class="px-3 py-6 text-center text-zinc-400">{{ t('palette.empty') }}</div>
			</div>

			<footer class="flex h-8 shrink-0 items-center gap-3.5 border-t border-zinc-100 px-3.5 text-[11px] text-zinc-400">
				<span class="flex items-center gap-1"><kbd class="keycap">↑</kbd><kbd class="keycap">↓</kbd>{{ t('palette.hints.navigate') }}</span>
				<span class="flex items-center gap-1"
					><kbd class="keycap">{{ shortcut('Return') }}</kbd
					>{{ t('palette.hints.open') }}</span
				>
				<span class="flex items-center gap-1"
					><kbd class="keycap">{{ shortcut('Mod-Return') }}</kbd
					>{{ t('palette.hints.side') }}</span
				>
				<span class="ml-auto flex items-center gap-1"><kbd class="keycap">&gt;</kbd>{{ t('palette.hints.actions') }}</span>
			</footer>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	/* Opens quickly and a little from above, closes faster still. */
	.palette-enter-active,
	.palette-enter-active .palette-panel {
		transition:
			opacity 120ms ease-out,
			transform 120ms cubic-bezier(0.16, 1, 0.3, 1);
	}
	.palette-leave-active,
	.palette-leave-active .palette-panel {
		transition: opacity 80ms ease-in;
	}
	.palette-leave-active {
		pointer-events: none;
	}
	.palette-enter-from,
	.palette-leave-to {
		opacity: 0;
	}
	.palette-enter-from .palette-panel {
		transform: translateY(-6px);
	}
	@media (prefers-reduced-motion: reduce) {
		.palette-enter-active,
		.palette-enter-active .palette-panel,
		.palette-leave-active,
		.palette-leave-active .palette-panel {
			transition: none;
		}
	}
	.keycap {
		@apply inline-grid h-[18px] min-w-[18px] place-items-center rounded border border-zinc-200 bg-white px-1 font-sans text-[10.5px] leading-none text-zinc-500;
	}
</style>
