<script setup lang="ts">
	import { computed, h, onBeforeUnmount, onMounted, ref, watch, type Component } from 'vue';
	import { useConnectionSelection } from './useConnectionSelection';
	import { useCategoryFold } from './categoryFold';
	import { useCategoryOrder } from './categoryOrder';
	import { useConnectionDelete } from './useConnectionMenu';
	import { useI18n } from 'vue-i18n';
	import { ChevronDown, ChevronRight, Filter, Plus, Search, Star, X } from 'lucide-vue-next';
	import EngineBadge from '../ui/EngineBadge.vue';
	import { getPlatform, PLATFORM_GROUPS, type PlatformGroup, type PlatformId } from '../../../shared/platforms';
	import { useContextMenu } from '../../composables/useContextMenu';
	import { environmentName, environmentShort, environments } from '../../composables/useEnvironments';
	import type { CategoryColor } from '../../../shared/ipc';
	import CategoryDot from '../ui/CategoryDot.vue';
	import ConnectionTreeItem from './ConnectionTreeItem.vue';
	import BoardsSection from '../boards/BoardsSection.vue';
	import QueryBookSection from '../query/QueryBookSection.vue';
	import { onTreeKeydown } from './treeKeyboard';

	// The Connections section folds like Views; a search always shows its matches.
	const CONNECTIONS_OPEN_KEY = 'tystie.explorer.connectionsOpen';
	const connectionsOpen = ref<boolean>(localStorage.getItem(CONNECTIONS_OPEN_KEY) !== '0');
	watch(connectionsOpen, value => localStorage.setItem(CONNECTIONS_OPEN_KEY, value ? '1' : '0'));
	import { useExplorer, type CategoryFilter } from '../../composables/useExplorer';

	// ---- the order of the sections (Views, Query Book, Connections): dragged by their headings, kept ----
	type SectionKey = 'views' | 'querybook' | 'connections';
	const SECTIONS: SectionKey[] = ['views', 'querybook', 'connections'];
	const SECTION_ORDER_KEY = 'tystie.sidebar.sectionOrder';
	const SECTION_MIME = 'application/x-tystie-section';
	function readOrder(): SectionKey[] {
		try {
			const saved = JSON.parse(localStorage.getItem(SECTION_ORDER_KEY) ?? '[]') as unknown;
			const known = Array.isArray(saved) ? saved.filter((k): k is SectionKey => SECTIONS.includes(k as SectionKey)) : [];
			return [...new Set([...known, ...SECTIONS])];
		} catch {
			return [...SECTIONS];
		}
	}
	const sectionOrder = ref<SectionKey[]>(readOrder());
	watch(sectionOrder, value => localStorage.setItem(SECTION_ORDER_KEY, JSON.stringify(value)));
	/** Only a heading starts the drag of a section, so rows inside keep their own clicks and drags. */
	const armed = ref<SectionKey | null>(null);
	function arm(event: PointerEvent, key: SectionKey): void {
		const head = (event.target as HTMLElement).closest('[data-section-head]');
		armed.value = head && !(event.target as HTMLElement).closest('input') ? key : null;
	}
	const dragging = ref<SectionKey | null>(null);
	const dropAt = ref<{ key: SectionKey; after: boolean } | null>(null);
	function onSectionDragStart(event: DragEvent, key: SectionKey): void {
		if (armed.value !== key || !event.dataTransfer) return;
		dragging.value = key;
		event.dataTransfer.effectAllowed = 'move';
		event.dataTransfer.setData(SECTION_MIME, key);
	}
	function onSectionDragOver(event: DragEvent, key: SectionKey): void {
		if (!dragging.value || !event.dataTransfer?.types.includes(SECTION_MIME)) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = 'move';
		const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
		// Connections can be tall: its upper part means "before", only its last rows "after".
		const after = event.clientY > box.top + Math.min(box.height / 2, 40) && (key !== 'connections' || event.clientY > box.bottom - 40);
		dropAt.value = key === dragging.value ? null : { key, after };
	}
	function onSectionDrop(event: DragEvent): void {
		const from = dragging.value;
		const at = dropAt.value;
		if (!from || !at) return endSectionDrag();
		event.preventDefault();
		const rest = sectionOrder.value.filter(k => k !== from);
		const index = rest.indexOf(at.key) + (at.after ? 1 : 0);
		rest.splice(index, 0, from);
		sectionOrder.value = rest;
		endSectionDrag();
	}
	function endSectionDrag(): void {
		dragging.value = null;
		dropAt.value = null;
		armed.value = null;
	}
	import { useView } from '../../composables/useView';

	const { categories, connections, activeEngine, onlyConnected, search, activeCategory, activeEnvironment, countInEnvironment, groupedConnections, visibleConnections, countIn, selectedTable, selectedDocument } = useExplorer();
	const showConnections = computed<boolean>(() => connectionsOpen.value || !!search.value.trim());
	const selection = useConnectionSelection();
	const { isFolded, toggle: toggleFold } = useCategoryFold();
	const categoryOrder = useCategoryOrder();
	const deleteConnections = useConnectionDelete();

	/**
	 * Selection keys while the tree has focus: ⌘A selects every visible connection, ⇧↑/⇧↓ extend the
	 * selection row by row, ⌘⌫ (or Entf) deletes the selection or the open connection, after asking.
	 * Everything else is the tree's arrow-key navigation.
	 */
	function onTreeKeys(event: KeyboardEvent): void {
		const mod = event.metaKey || event.ctrlKey;
		if (mod && event.key.toLowerCase() === 'a') {
			event.preventDefault();
			selection.selectAll();
			return;
		}
		if ((mod && event.key === 'Backspace') || event.key === 'Delete') {
			event.preventDefault();
			void deleteConnections(selection.target());
			return;
		}
		if (event.shiftKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
			const rows = [...(tree.value?.querySelectorAll<HTMLElement>('[data-connection-id]') ?? [])];
			const current = (event.target as HTMLElement).closest<HTMLElement>('[data-connection-id]');
			const at = current ? rows.indexOf(current) : -1;
			const next = rows[at + (event.key === 'ArrowDown' ? 1 : -1)];
			event.preventDefault();
			if (at < 0 || !next) return;
			selection.extendTo(next.dataset.connectionId!);
			next.focus();
			return;
		}
		onTreeKeydown(event, tree.value);
	}
	/** Opening a table or console elsewhere ends a multi-selection. */
	watch([selectedTable, selectedDocument], () => selection.clear());
	const groupSpot = (categoryId: string | null): boolean => selection.spot.value?.kind === 'group' && selection.spot.value.categoryId === categoryId;
	/** Leaving the tree while dragging: no landing spot. */
	function onTreeLeave(event: DragEvent): void {
		if (!tree.value?.contains(event.relatedTarget as Node | null)) selection.spot.value = null;
	}

	const { t } = useI18n();
	const { openConnectionDialog } = useView();

	const searchInput = ref<HTMLInputElement | null>(null);
	const tree = ref<HTMLElement | null>(null);
	/** A function ref: the tree sits inside the sections' v-for, where a plain `ref="tree"` would collect an array. */
	const setTree = (el: unknown): void => void (tree.value = el instanceof HTMLElement ? el : null);
	/** Tab into the tree: on to the selected row, or the first. */
	function enterTree(event: FocusEvent): void {
		if (event.target !== tree.value) return;
		const row = tree.value?.querySelector<HTMLElement>('[data-tree-row][data-selected]') ?? tree.value?.querySelector<HTMLElement>('[data-tree-row]');
		row?.focus();
	}

	// "/" focuses the search from anywhere, Escape clears it.
	function onKeydown(event: KeyboardEvent): void {
		const target = event.target as HTMLElement | null;
		const typing = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable;
		if (event.key === 'Escape' && !typing && selection.picked.value.size) {
			selection.clear();
			return;
		}
		if (event.key === '/' && !typing) {
			event.preventDefault();
			searchInput.value?.focus();
		}
	}

	function onSearchKeydown(event: KeyboardEvent): void {
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			tree.value?.querySelector<HTMLElement>('[data-tree-row]')?.focus();
		} else if (event.key === 'Escape') {
			search.value = '';
			searchInput.value?.blur();
		}
	}

	const setCategory = (filter: CategoryFilter): void => {
		activeCategory.value = activeCategory.value === filter ? 'all' : filter;
	};

	// Categories sit in a menu instead of a chip each, so the row stays one line however many there are.
	const { showContextMenu } = useContextMenu();
	const pickedCategory = computed(() => categories.value.find(c => c.id === activeCategory.value) ?? null);
	const dot =
		(color: CategoryColor | undefined): Component =>
		() =>
			h(CategoryDot, { color });
	async function chooseCategory(event: MouseEvent): Promise<void> {
		const id = await showContextMenu(
			event,
			categories.value.map(c => ({ id: c.id, label: c.name, icon: dot(c.color), detail: String(countIn(c.id)), checked: activeCategory.value === c.id })),
		);
		if (id) activeCategory.value = id;
	}

	// The same for environments: all of them, like the categories.
	const usedEnvironments = computed(() => environments.value);
	const pickedEnvironment = computed(() => environments.value.find(e => e.id === activeEnvironment.value) ?? null);
	async function chooseEnvironment(event: MouseEvent): Promise<void> {
		const id = await showContextMenu(
			event,
			usedEnvironments.value.map(e => ({ id: e.id, label: environmentName(e), icon: dot(e.color), detail: String(countInEnvironment(e.id)), checked: activeEnvironment.value === e.id })),
		);
		if (id) activeEnvironment.value = id;
	}

	// Platform and "connected only": from the filter button next to +, shown as tags while on.
	const usedEngines = computed(() => [...new Set(connections.value.map(c => c.engine))].sort((a, b) => getPlatform(a).label.localeCompare(getPlatform(b).label)));
	const engineItem = (engine: PlatformId) => ({ id: `engine:${engine}`, label: getPlatform(engine).label, icon: () => h(EngineBadge, { engine }), checked: activeEngine.value === engine });
	/** Up to 8 platforms in one list, more in a submenu per kind (relational, key-value, …) like the connection dialog. */
	function platformItems() {
		if (usedEngines.value.length <= 8) return usedEngines.value.map(engineItem);
		return (Object.entries(PLATFORM_GROUPS) as [PlatformGroup, readonly PlatformId[]][])
			.map(([group, ids]) => ({ group, engines: usedEngines.value.filter(e => ids.includes(e)) }))
			.filter(g => g.engines.length)
			.map(g => ({
				id: `group:${g.group}`,
				label: t(`connectionDialog.platformGroups.${g.group}`),
				detail: String(g.engines.length),
				checked: !!activeEngine.value && g.engines.includes(activeEngine.value),
				children: g.engines.map(engineItem),
			}));
	}
	async function chooseFilter(event: MouseEvent): Promise<void> {
		const id = await showContextMenu(event, [
			{ id: 'connected', label: t('explorer.filterConnected'), checked: onlyConnected.value },
			{ type: 'separator' },
			{ id: 'engine:', label: t('explorer.filterAllPlatforms'), checked: !activeEngine.value },
			...platformItems(),
		]);
		if (id === 'connected') onlyConnected.value = !onlyConnected.value;
		else if (id?.startsWith('engine:')) activeEngine.value = (id.slice(7) || null) as typeof activeEngine.value;
	}
	// A platform without connections left ends its filter.
	watch(usedEngines, list => {
		if (activeEngine.value && !list.includes(activeEngine.value)) activeEngine.value = null;
	});

	onMounted(() => window.addEventListener('keydown', onKeydown));
	onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
	<aside class="flex min-h-0 flex-col">
		<div class="px-3 pb-3">
			<label class="flex h-8 items-center gap-2 rounded-lg border border-zinc-200 bg-white px-2.5 focus-within:border-zinc-400">
				<Search class="size-3.5 shrink-0 text-zinc-400" />
				<input ref="searchInput" v-model="search" type="text" :placeholder="t('explorer.searchPlaceholder')" class="min-w-0 flex-1 bg-transparent outline-none placeholder:text-zinc-400" @keydown="onSearchKeydown" />
				<button v-if="search" type="button" class="text-zinc-400 hover:text-zinc-700" :title="t('explorer.clearSearch')" @click="search = ''"><X class="size-3.5" /></button>
				<kbd v-else class="rounded border border-zinc-200 px-1.5 font-mono text-[10px] text-zinc-400">/</kbd>
			</label>
		</div>

		<!-- All, favorites, and one category from a menu; counts in the tooltips and in the menu. -->
		<nav class="flex min-w-0 items-center gap-1 px-3" :aria-label="t('explorer.categories')">
			<button type="button" class="chip" :class="{ active: activeCategory === 'all' }" :title="t('explorer.withCount', { name: t('explorer.all'), n: countIn('all') })" @click="setCategory('all')">{{ t('explorer.all') }}</button>
			<button type="button" class="chip" :class="{ active: activeCategory === 'favorites' }" :title="t('explorer.withCount', { name: t('explorer.favorites'), n: countIn('favorites') })" @click="setCategory('favorites')">
				<Star class="size-3 fill-amber-400 text-amber-400" />
			</button>
			<!-- The picked category as a chip of its own (× resets); otherwise the menu to pick one. -->
			<span v-if="pickedCategory" class="chip active min-w-0 pr-1" :title="t('explorer.withCount', { name: pickedCategory.name, n: countIn(pickedCategory.id) })">
				<CategoryDot :color="pickedCategory.color" />
				<button type="button" class="min-w-0 truncate" @click="chooseCategory">{{ pickedCategory.name }}</button>
				<button type="button" class="grid size-4 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700" :title="t('explorer.clearCategory')" @click="setCategory('all')"><X class="size-3" /></button>
			</span>
			<button v-else-if="categories.length" type="button" class="chip text-zinc-500" :title="t('explorer.categories')" @click="chooseCategory">
				{{ t('explorer.category') }}
				<ChevronDown class="size-3" />
			</button>
			<span v-if="pickedEnvironment" class="chip active shrink-0 pr-1" :title="environmentName(pickedEnvironment)">
				<CategoryDot :color="pickedEnvironment.color" />
				<button type="button" @click="chooseEnvironment">{{ environmentShort(pickedEnvironment) }}</button>
				<button type="button" class="grid size-4 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700" :title="t('explorer.clearEnvironment')" @click="activeEnvironment = null"><X class="size-3" /></button>
			</span>
			<button v-else-if="usedEnvironments.length" type="button" class="chip text-zinc-500" :title="t('explorer.environments')" @click="chooseEnvironment">
				{{ t('explorer.environment') }}
				<ChevronDown class="size-3" />
			</button>
		</nav>

		<!-- The sections below, in the order the user dragged them into (by their headings). -->
		<!-- One scroll for all sections; each heading stays on top while its section scrolls by. -->
		<div class="sections mt-2 min-h-0 flex-1 overflow-y-auto overscroll-contain">
			<div
				v-for="key in sectionOrder"
				:key="key"
				class="relative flex flex-col pt-2"
				:draggable="armed === key"
				@pointerdown.capture="arm($event, key)"
				@dragstart="onSectionDragStart($event, key)"
				@dragend="endSectionDrag"
				@dragover="onSectionDragOver($event, key)"
				@drop="onSectionDrop($event)"
			>
				<span v-if="dropAt?.key === key" class="pointer-events-none absolute inset-x-5 z-10 h-0.5 rounded-full bg-zinc-400" :class="dropAt.after ? '-bottom-px' : 'top-0.5'" />
				<!-- Views (boards): not tied to a connection, so a top-level area of their own. -->
				<BoardsSection v-if="key === 'views'" />
				<!-- Query Book: saved queries and snippets, for every connection. -->
				<QueryBookSection v-else-if="key === 'querybook'" />
				<template v-else>
					<div class="flex items-center justify-between px-5 pb-1" data-section-head>
						<button type="button" class="flex min-w-0 items-center gap-1 text-xs font-medium text-zinc-500 hover:text-zinc-800" :aria-expanded="showConnections" @click="connectionsOpen = !connectionsOpen">
							<ChevronRight class="size-3 shrink-0 transition-transform duration-150" :class="{ 'rotate-90': showConnections }" />
							{{ t('explorer.connections') }}
							<span v-if="!showConnections && visibleConnections.length" class="text-[11px] font-normal text-zinc-400 tabular-nums">{{ visibleConnections.length }}</span>
						</button>
						<div class="flex min-w-0 items-center gap-0.5">
							<!-- Active filters as quiet tags (× ends one), otherwise the filter button -->
							<span v-if="activeEngine" class="flex h-5 min-w-0 items-center rounded-md bg-zinc-200/60 text-[11px] text-zinc-600">
								<button type="button" class="flex h-5 min-w-0 items-center gap-1 rounded-l-md pr-0.5 pl-1.5 transition-colors hover:text-zinc-900" :title="t('explorer.filter')" @click="chooseFilter"
									><EngineBadge :engine="activeEngine" class="size-3! [&_svg]:size-3!" /><span class="truncate">{{ getPlatform(activeEngine).label }}</span></button
								>
								<button type="button" class="grid size-5 shrink-0 place-items-center rounded-r-md text-zinc-400 transition-colors hover:bg-zinc-200 hover:text-zinc-700" :title="t('explorer.clearFilter')" @click="activeEngine = null"
									><X class="size-3"
								/></button>
							</span>
							<span v-if="onlyConnected" class="flex h-5 shrink-0 items-center rounded-md bg-zinc-200/60 text-[11px] text-zinc-600">
								<button type="button" class="flex h-5 items-center gap-1 rounded-l-md pr-0.5 pl-1.5 transition-colors hover:text-zinc-900" :title="t('explorer.filter')" @click="chooseFilter"
									><span class="size-1.5 rounded-full bg-emerald-500" />{{ t('explorer.connectedTag') }}</button
								>
								<button type="button" class="grid size-5 shrink-0 place-items-center rounded-r-md text-zinc-400 transition-colors hover:bg-zinc-200 hover:text-zinc-700" :title="t('explorer.clearFilter')" @click="onlyConnected = false"
									><X class="size-3"
								/></button>
							</span>
							<button
								v-if="!activeEngine && !onlyConnected"
								type="button"
								:title="t('explorer.filter')"
								class="grid size-5 place-items-center rounded text-zinc-400 hover:bg-zinc-200 hover:text-zinc-800"
								aria-haspopup="menu"
								@click="chooseFilter"
							>
								<Filter class="size-3" />
							</button>
							<button type="button" :title="t('explorer.newConnection')" class="grid size-5 place-items-center rounded text-zinc-500 hover:bg-zinc-200 hover:text-zinc-800" @click="openConnectionDialog()">
								<Plus class="size-3.5" />
							</button>
						</div>
					</div>

					<!-- Focusable as a whole (Tab lands on the selected row or the first one); arrow keys walk the rows. -->
					<div v-show="showConnections" :ref="setTree" role="tree" tabindex="0" class="px-3 pb-3 outline-none" @focus="enterTree" @keydown="onTreeKeys" @dragleave="onTreeLeave">
						<p v-if="search && visibleConnections.length === 0" class="px-2 py-3 text-xs text-zinc-400">{{ t('explorer.noMatches', { query: search }) }}</p>
						<!-- Empty like Views and Snippets: the first one is created right here. -->
						<button
							v-else-if="!connections.length"
							type="button"
							class="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-zinc-400 transition-colors hover:bg-zinc-200/50 hover:text-zinc-700"
							@click="openConnectionDialog()"
						>
							<Plus class="size-3.5 shrink-0" />{{ t('explorer.newConnectionEllipsis') }}
						</button>
						<template v-for="group in groupedConnections" :key="group.category?.id ?? 'uncategorized'">
							<!-- Folds on click (and ←/→, Enter). Dragged (or ⌥↑/⌥↓) to sort the categories. Still a drop target for connections while folded. -->
							<div
								v-if="activeCategory === 'all' || activeCategory === 'favorites'"
								data-tree-row="category"
								:data-expanded="String(!isFolded(group.category?.id ?? null))"
								:aria-expanded="!isFolded(group.category?.id ?? null)"
								tabindex="-1"
								:draggable="!!group.category"
								class="relative mt-1 flex cursor-default items-center gap-1.5 rounded-md px-1 pt-1 pb-1 text-[11px] text-zinc-400 outline-none transition-colors hover:text-zinc-700 focus-visible:ring-2 focus-visible:ring-zinc-300 focus-visible:ring-inset"
								:class="{ 'bg-zinc-200/70 text-zinc-700': groupSpot(group.category?.id ?? null), 'opacity-50': group.category && categoryOrder.dragging.value === group.category.id }"
								@click="toggleFold(group.category?.id ?? null)"
								@keydown="categoryOrder.moveByKey($event, group.category?.id ?? null)"
								@dragstart="categoryOrder.dragStart($event, group.category?.id ?? null)"
								@dragend="categoryOrder.dragEnd()"
								@dragover="categoryOrder.dragOver($event, group.category?.id ?? null) || selection.overGroup($event, group.category?.id ?? null)"
								@drop="categoryOrder.drop($event) || selection.drop($event)"
							>
								<span
									v-if="categoryOrder.dropLine(group.category?.id ?? null)"
									class="pointer-events-none absolute inset-x-1 h-0.5 rounded-full bg-zinc-400"
									:class="categoryOrder.dropLine(group.category?.id ?? null) === 'after' ? '-bottom-px' : '-top-px'"
								/>
								<ChevronRight class="size-3 shrink-0 transition-transform duration-150" :class="{ 'rotate-90': !isFolded(group.category?.id ?? null) }" />
								<CategoryDot :color="group.category?.color" />
								<span class="min-w-0 truncate">{{ group.category?.name ?? t('explorer.uncategorized') }}</span>
								<span v-if="isFolded(group.category?.id ?? null)" class="text-zinc-400 tabular-nums">{{ group.connections.length }}</span>
							</div>
							<template v-if="!isFolded(group.category?.id ?? null)">
								<ConnectionTreeItem v-for="connection in group.connections" :key="connection.id" :connection="connection" />
							</template>
						</template>
					</div>
				</template>
			</div>
		</div>
	</aside>
</template>

<style scoped>
	@reference '../../style.css';

	/* Section headings stick to the top of the one sidebar scroll while their rows pass under them. */
	.sections :deep([data-section-head]) {
		@apply sticky top-0 z-10 bg-zinc-100;
	}
	.chip {
		@apply flex h-6 items-center gap-1.5 rounded-md border border-transparent px-2 text-xs text-zinc-600 hover:bg-zinc-200/60;
	}
	.chip.active {
		@apply border-zinc-200 bg-white font-medium text-zinc-900 shadow-xs;
	}
	.chip.drop-target {
		@apply border-zinc-400 bg-white text-zinc-900;
	}
</style>
