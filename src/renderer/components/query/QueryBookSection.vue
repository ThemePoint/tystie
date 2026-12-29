<script setup lang="ts">
	import { computed, h, nextTick, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { BookMarked, ChevronRight, ClipboardCopy, Copy, Eye, Filter, FolderInput, Pencil, Play, Plus, SquareTerminal, Trash2, X } from 'lucide-vue-next';
	import CategoryDot from '../ui/CategoryDot.vue';
	import { getPlatform, hasQueries, type PlatformId } from '../../../shared/platforms';
	import { entryFits, type QueryBookEntry } from '../../../shared/queryBook';
	import { useQueryBook } from '../../composables/useQueryBook';
	import { useExplorer } from '../../composables/useExplorer';
	import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu';
	import { useConfirm } from '../../composables/useConfirm';
	import { copyToClipboard } from '../../composables/useClipboard';
	import EngineBadge from '../ui/EngineBadge.vue';

	/**
	 * The explorer's "Query Book" section, below the Views: saved queries and snippets of the account,
	 * for every connection. Grouped by folder, filtered by the explorer search and, if picked, by platform.
	 */
	const { t } = useI18n();
	const book = useQueryBook();
	const { search, connections, categories, inPickedCategory } = useExplorer();
	const categoryOf = (id: string | undefined) => categories.value.find(c => c.id === id);
	const { showContextMenu } = useContextMenu();
	const { confirm } = useConfirm();

	const OPEN_KEY = 'tystie.explorer.queryBookOpen';
	const open = ref<boolean>(localStorage.getItem(OPEN_KEY) !== '0');
	watch(open, value => localStorage.setItem(OPEN_KEY, value ? '1' : '0'));

	/** Platform filter: shown as a chip while set, for this session only. */
	const engineFilter = ref<PlatformId | null>(null);
	const usedEngines = computed(() => [...new Set(book.entries.value.flatMap(e => (e.engine ? [e.engine] : [])))]);
	watch(usedEngines, list => {
		if (engineFilter.value && !list.includes(engineFilter.value)) engineFilter.value = null;
	});

	const groups = computed(() => {
		const query = search.value.trim().toLowerCase();
		const shown = book.entries.value
			.filter(e => !engineFilter.value || entryFits(e, engineFilter.value))
			.filter(e => inPickedCategory(categoryOf(e.categoryId)?.id))
			.filter(e => !query || [e.name, e.folder, e.prefix].some(x => x?.toLowerCase().includes(query)))
			.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
		const byFolder = new Map<string, QueryBookEntry[]>();
		for (const entry of shown) byFolder.set(entry.folder ?? '', [...(byFolder.get(entry.folder ?? '') ?? []), entry]);
		return [...byFolder.entries()].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b))).map(([folder, entries]) => ({ folder, entries }));
	});
	const shownCount = computed(() => groups.value.reduce((n, g) => n + g.entries.length, 0));

	const newEntry = (): void => void book.create('');

	async function chooseEngine(event: MouseEvent): Promise<void> {
		const choice = await showContextMenu(event, [
			{ id: '', label: t('queryBook.filterAll'), checked: !engineFilter.value },
			{ type: 'separator' },
			...usedEngines.value.map(engine => ({ id: engine, label: getPlatform(engine).label, icon: () => h(EngineBadge, { engine }), checked: engineFilter.value === engine })),
		]);
		if (choice !== null) engineFilter.value = (choice || null) as PlatformId | null;
	}

	// ---- inline rename (from the context menu or a double click) ----
	const draft = ref<string>('');
	const renameInput = ref<HTMLInputElement[]>([]);
	watch(book.renaming, id => {
		const entry = book.entries.value.find(e => e.id === id);
		if (!entry) return;
		draft.value = entry.name;
		void nextTick(() => renameInput.value[0]?.select());
	});
	function finishRename(entry: QueryBookEntry): void {
		if (book.renaming.value !== entry.id) return;
		const name = draft.value.trim();
		book.renaming.value = null;
		if (name && name !== entry.name) {
			book.edit(entry.id, { name });
			void book.flush(entry.id);
		}
	}

	async function remove(entry: QueryBookEntry): Promise<void> {
		const ok = await confirm({
			title: t('queryBook.deleteConfirm.title', { name: entry.name }),
			message: t('queryBook.deleteConfirm.message'),
			confirmLabel: t('queryBook.deleteConfirm.confirm'),
			cancelLabel: t('queryBook.deleteConfirm.cancel'),
			destructive: true,
		});
		if (ok) await book.remove(entry.id);
	}

	/** Connections the entry fits, as submenu items `prefix:<id>`. */
	const connectionItems = (entry: QueryBookEntry, prefix: string): ContextMenuItem[] => {
		const list = connections.value.filter(c => hasQueries(c.engine) && entryFits(entry, c.engine));
		if (!list.length) return [{ id: 'none', label: t('queryBook.noConnection'), enabled: false }];
		const item = (c: (typeof list)[number]): ContextMenuItem => ({ id: `${prefix}:${c.id}`, label: c.name, icon: () => h(EngineBadge, { engine: c.engine }), detail: getPlatform(c.engine).label });
		// The entry's own platform first, other platforms of the same SQL dialect (e.g. CockroachDB for PostgreSQL) below, under a heading.
		const own = entry.engine ? list.filter(c => c.engine === entry.engine) : list;
		const related = entry.engine ? list.filter(c => c.engine !== entry.engine) : [];
		return [...own.map(item), ...(related.length ? [...(own.length ? [{ type: 'separator' as const }] : []), { id: 'dialect', label: t('queryBook.sameDialect'), enabled: false }, ...related.map(item)] : [])];
	};

	async function itemMenu(event: MouseEvent, entry: QueryBookEntry): Promise<void> {
		const choice = await showContextMenu(event, [
			{ id: 'open', label: t('queryBook.menu.open'), icon: Eye },
			{ id: 'console', label: t('queryBook.menu.openInConsole'), icon: SquareTerminal, enabled: !!entry.sql.trim(), children: connectionItems(entry, 'console') },
			{ id: 'run', label: t('queryBook.menu.run'), icon: Play, enabled: !!entry.sql.trim(), children: connectionItems(entry, 'run') },
			{ type: 'separator' },
			{ id: 'rename', label: t('queryBook.menu.rename'), icon: Pencil },
			{ id: 'duplicate', label: t('queryBook.menu.duplicate'), icon: Copy },
			{ id: 'copy', label: t('queryBook.menu.copy'), icon: ClipboardCopy, enabled: !!entry.sql.trim() },
			{
				id: 'category',
				label: t('explorer.category'),
				icon: FolderInput,
				children: [
					...categories.value.map(c => ({ id: `category:${c.id}`, label: c.name, icon: () => h(CategoryDot, { color: c.color }), checked: entry.categoryId === c.id })),
					{ type: 'separator' as const },
					{ id: 'category:', label: t('explorer.uncategorized'), checked: !entry.categoryId || !categories.value.some(c => c.id === entry.categoryId) },
				],
			},
			{ type: 'separator' },
			{ id: 'delete', label: t('queryBook.menu.delete'), icon: Trash2, danger: true },
		]);
		if (!choice) return;
		if (choice === 'open') book.select(entry.id);
		else if (choice === 'rename') book.renaming.value = entry.id;
		else if (choice === 'duplicate') await book.duplicate(entry.id);
		else if (choice === 'copy') await copyToClipboard(entry.sql, t('queryBook.copied'));
		else if (choice.startsWith('category:')) book.edit(entry.id, { categoryId: choice.slice(9) || undefined });
		else if (choice === 'delete') await remove(entry);
		else if (choice.startsWith('console:') || choice.startsWith('run:')) {
			const [kind, ...id] = choice.split(':');
			await book.openInConsole(entry.id, id.join(':'), kind === 'run');
		}
	}
	async function sectionMenu(event: MouseEvent): Promise<void> {
		if ((await showContextMenu(event, [{ id: 'new', label: t('queryBook.new'), icon: Plus }])) === 'new') newEntry();
	}
</script>

<template>
	<div class="px-3">
		<div class="flex items-center justify-between gap-1 px-2 pb-1" data-section-head @contextmenu.prevent="sectionMenu">
			<button type="button" class="flex min-w-0 items-center gap-1 text-xs font-medium text-zinc-500 hover:text-zinc-800" :aria-expanded="open" :title="t('queryBook.sectionHint')" @click="open = !open">
				<ChevronRight class="size-3 shrink-0 transition-transform duration-150" :class="{ 'rotate-90': open }" />
				{{ t('queryBook.section') }}
				<span v-if="!open && book.entries.value.length" class="text-[11px] font-normal text-zinc-400 tabular-nums">{{ book.entries.value.length }}</span>
			</button>
			<div class="flex min-w-0 items-center gap-0.5">
				<!-- The active platform filter: a quiet tag in the heading, like the category chip above -->
				<span v-if="engineFilter" class="flex h-5 min-w-0 items-center rounded-md bg-zinc-200/60 text-[11px] text-zinc-600">
					<button type="button" class="flex h-5 min-w-0 items-center gap-1 rounded-l-md pr-0.5 pl-1.5 transition-colors hover:text-zinc-900" :title="t('queryBook.filter')" @click="chooseEngine"
						><EngineBadge :engine="engineFilter" class="size-3! [&_svg]:size-3!" /><span class="truncate">{{ getPlatform(engineFilter).label }}</span></button
					>
					<button type="button" class="grid size-5 shrink-0 place-items-center rounded-r-md text-zinc-400 transition-colors hover:bg-zinc-200 hover:text-zinc-700" :title="t('queryBook.clearFilter')" @click="engineFilter = null"
						><X class="size-3"
					/></button>
				</span>
				<button v-else-if="open && usedEngines.length" type="button" :title="t('queryBook.filter')" class="grid size-5 place-items-center rounded text-zinc-400 hover:bg-zinc-200 hover:text-zinc-800" aria-haspopup="menu" @click="chooseEngine">
					<Filter class="size-3" />
				</button>
				<button type="button" :title="t('queryBook.new')" class="grid size-5 place-items-center rounded text-zinc-500 hover:bg-zinc-200 hover:text-zinc-800" @click="newEntry"><Plus class="size-3.5" /></button>
			</div>
		</div>
		<div v-if="open" class="pb-1" role="group" :aria-label="t('queryBook.section')">
			<template v-for="group in groups" :key="group.folder">
				<div v-if="group.folder" class="truncate px-2 pt-1.5 pb-0.5 text-[11px] text-zinc-400">{{ group.folder }}</div>
				<div
					v-for="entry in group.entries"
					:key="entry.id"
					data-tree-row="item"
					tabindex="-1"
					class="flex h-7 cursor-default items-center gap-1.5 rounded-md pr-2 outline-none focus-visible:ring-2 focus-visible:ring-zinc-300 focus-visible:ring-inset"
					:class="[group.folder ? 'pl-4' : 'pl-2', book.selectedEntryId.value === entry.id ? 'bg-zinc-200/70 font-medium text-zinc-900' : 'text-zinc-700 hover:bg-zinc-200/50']"
					:data-selected="book.selectedEntryId.value === entry.id || undefined"
					:title="entry.description || undefined"
					@click="book.select(entry.id)"
					@dblclick="book.renaming.value = entry.id"
					@keydown.enter="book.select(entry.id)"
					@contextmenu.prevent="itemMenu($event, entry)"
				>
					<BookMarked class="size-3.5 shrink-0 opacity-60" />
					<input
						v-if="book.renaming.value === entry.id"
						ref="renameInput"
						v-model="draft"
						class="h-6 min-w-0 flex-1 rounded border border-zinc-300 bg-white px-1.5 font-normal text-zinc-900 outline-none focus:border-zinc-500"
						maxlength="100"
						:aria-label="t('queryBook.menu.rename')"
						@click.stop
						@keydown.enter.prevent.stop="finishRename(entry)"
						@keydown.esc.prevent.stop="book.renaming.value = null"
						@blur="finishRename(entry)"
					/>
					<span v-else class="truncate">{{ entry.name }}</span>
					<CategoryDot v-if="categoryOf(entry.categoryId) && book.renaming.value !== entry.id" :color="categoryOf(entry.categoryId)!.color" :title="categoryOf(entry.categoryId)!.name" class="size-1.5! shrink-0" />
					<span v-if="book.isDirty(entry.id)" class="size-1.5 shrink-0 rounded-full bg-zinc-400" :title="t('queryBook.unsaved')" />
					<span v-if="entry.prefix && book.renaming.value !== entry.id" class="shrink-0 font-mono text-[11px] font-normal text-zinc-400">{{ entry.prefix }}</span>
					<EngineBadge v-if="entry.engine && book.renaming.value !== entry.id" :engine="entry.engine" class="ml-auto opacity-70" />
				</div>
			</template>
			<button
				v-if="!book.entries.value.length"
				type="button"
				class="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-zinc-400 transition-colors hover:bg-zinc-200/50 hover:text-zinc-700"
				:title="t('queryBook.emptyHint')"
				@click="newEntry"
			>
				<Plus class="size-3.5 shrink-0" />{{ t('queryBook.newEllipsis') }}
			</button>
			<p v-else-if="!shownCount" class="px-2 py-1 text-xs text-zinc-400">{{ t('queryBook.noMatch') }}</p>
		</div>
	</div>
</template>
