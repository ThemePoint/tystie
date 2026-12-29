<script setup lang="ts">
	import { computed, h, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Copy, Eye, FolderInput, LayoutDashboard, Pencil, Plus, Trash2 } from 'lucide-vue-next';
	import CategoryDot from '../ui/CategoryDot.vue';
	import type { Board } from '../../../shared/boards';
	import { useBoards } from '../../composables/useBoards';
	import { useExplorer } from '../../composables/useExplorer';
	import { useContextMenu } from '../../composables/useContextMenu';
	import { useConfirm } from '../../composables/useConfirm';

	/**
	 * The explorer's "Views" section, above the connections: boards belong to no connection, so they
	 * have a top-level area of their own. Collapsible (remembered), filtered by the explorer search.
	 */
	const { t } = useI18n();
	const boards = useBoards();
	const { search, categories, inPickedCategory } = useExplorer();
	const categoryOf = (id: string | undefined) => categories.value.find(c => c.id === id);
	const { showContextMenu } = useContextMenu();
	const { confirm } = useConfirm();

	const OPEN_KEY = 'querynook.explorer.viewsOpen';
	const open = ref<boolean>(localStorage.getItem(OPEN_KEY) !== '0');
	watch(open, value => localStorage.setItem(OPEN_KEY, value ? '1' : '0'));

	const list = computed(() => {
		const query = search.value.trim().toLowerCase();
		return [...boards.boards.value].filter(b => inPickedCategory(categoryOf(b.categoryId)?.id) && (!query || b.name.toLowerCase().includes(query))).sort((a, b) => a.name.localeCompare(b.name));
	});
	const newBoard = (): void => void (boards.nameDialog.value = { mode: 'new' });

	async function remove(board: Board): Promise<void> {
		const ok = await confirm({
			title: t('boards.deleteConfirm.title', { name: board.name }),
			message: t('boards.deleteConfirm.message'),
			confirmLabel: t('boards.deleteConfirm.confirm'),
			cancelLabel: t('boards.cancel'),
			destructive: true,
		});
		if (ok) await boards.remove(board.id);
	}

	async function itemMenu(event: MouseEvent, board: Board): Promise<void> {
		const choice = await showContextMenu(event, [
			{ id: 'open', label: t('boards.menu.open'), icon: Eye },
			{ id: 'rename', label: t('boards.menu.rename'), icon: Pencil },
			{ id: 'duplicate', label: t('boards.menu.duplicate'), icon: Copy },
			{
				id: 'category',
				label: t('explorer.category'),
				icon: FolderInput,
				children: [
					...categories.value.map(c => ({ id: `category:${c.id}`, label: c.name, icon: () => h(CategoryDot, { color: c.color }), checked: board.categoryId === c.id })),
					{ type: 'separator' as const },
					{ id: 'category:', label: t('explorer.uncategorized'), checked: !board.categoryId || !categories.value.some(c => c.id === board.categoryId) },
				],
			},
			{ type: 'separator' },
			{ id: 'delete', label: t('boards.menu.delete'), icon: Trash2, danger: true },
		]);
		if (choice === 'open') boards.select(board.id);
		else if (choice === 'rename') boards.nameDialog.value = { mode: 'rename', boardId: board.id };
		else if (choice === 'duplicate') boards.nameDialog.value = { mode: 'duplicate', boardId: board.id };
		else if (choice === 'delete') await remove(board);
		else if (choice?.startsWith('category:'))
			await boards.update(board.id, draft => {
				const id = choice.slice(9);
				if (id) draft.categoryId = id;
				else delete draft.categoryId;
			});
	}
	async function sectionMenu(event: MouseEvent): Promise<void> {
		if ((await showContextMenu(event, [{ id: 'new', label: t('boards.new'), icon: Plus }])) === 'new') newBoard();
	}
</script>

<template>
	<div class="px-3">
		<div class="flex items-center justify-between px-2 pb-1" data-section-head @contextmenu.prevent="sectionMenu">
			<button type="button" class="flex min-w-0 items-center gap-1 text-xs font-medium text-zinc-500 hover:text-zinc-800" :aria-expanded="open" :title="t('boards.sectionHint')" @click="open = !open">
				<ChevronRight class="size-3 shrink-0 transition-transform duration-150" :class="{ 'rotate-90': open }" />
				{{ t('boards.section') }}
				<span v-if="!open && boards.boards.value.length" class="text-[11px] font-normal text-zinc-400 tabular-nums">{{ boards.boards.value.length }}</span>
			</button>
			<button type="button" :title="t('boards.new')" class="grid size-5 place-items-center rounded text-zinc-500 hover:bg-zinc-200 hover:text-zinc-800" @click="newBoard"><Plus class="size-3.5" /></button>
		</div>
		<div v-if="open" class="pb-1" role="group" :aria-label="t('boards.section')">
			<div
				v-for="board in list"
				:key="board.id"
				data-tree-row="item"
				tabindex="-1"
				class="flex h-7 cursor-default items-center gap-1.5 rounded-md pr-2 pl-2 outline-none focus-visible:ring-2 focus-visible:ring-zinc-300 focus-visible:ring-inset"
				:class="boards.selectedBoardId.value === board.id ? 'bg-zinc-200/70 font-medium text-zinc-900' : 'text-zinc-700 hover:bg-zinc-200/50'"
				:data-selected="boards.selectedBoardId.value === board.id || undefined"
				@click="boards.select(board.id)"
				@keydown.enter="boards.select(board.id)"
				@contextmenu.prevent="itemMenu($event, board)"
			>
				<LayoutDashboard class="size-3.5 shrink-0 opacity-60" />
				<span class="truncate">{{ board.name }}</span>
				<CategoryDot v-if="categoryOf(board.categoryId)" :color="categoryOf(board.categoryId)!.color" :title="categoryOf(board.categoryId)!.name" class="size-1.5! shrink-0" />
				<span v-if="board.widgets.length" class="ml-auto pl-2 text-[11px] text-zinc-400 tabular-nums">{{ board.widgets.length }}</span>
			</div>
			<button v-if="!list.length && !search" type="button" class="flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-zinc-400 transition-colors hover:bg-zinc-200/50 hover:text-zinc-700" @click="newBoard">
				<Plus class="size-3.5 shrink-0" />{{ t('boards.new') }}
			</button>
		</div>
	</div>
</template>
