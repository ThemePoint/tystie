<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft, ArrowRight, Copy, Ellipsis, GripVertical, Minus, MoveHorizontal, MoveVertical, Pencil, Plus, Sheet, ChartLine, Trash2, Variable } from 'lucide-vue-next';
	import { BOARD_COLUMNS, WIDGET_HEIGHTS, type Board, type BoardWidget, type WidgetHeight } from '../../../shared/boards';
	import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu';
	import WidgetBody from './WidgetBody.vue';
	import type { WidgetRun } from './widgetRun';

	/** One widget on the board: title, where it reads from, its content, and (while editing) its handles. */
	const props = defineProps<{ board: Board; widget: BoardWidget; run: WidgetRun; editing: boolean; tableView: boolean; first: boolean; last: boolean }>();
	const emit = defineEmits<{ edit: []; duplicate: []; remove: []; move: [delta: number]; width: [width: number]; height: [height: WidgetHeight]; toggleTable: [] }>();
	const { t } = useI18n();
	const { showContextMenu } = useContextMenu();

	/** Bound to a variable: its current option, so it is clear which environment is shown. */
	const variable = computed(() => (props.widget.source.variableId ? props.board.variables.find(v => v.id === props.widget.source.variableId) : undefined));
	const where = computed(() => props.run.connection?.name ?? '');
	const canTable = computed(() => props.widget.chart !== 'table' && !!props.run.result?.rows.length);

	async function menu(event: MouseEvent): Promise<void> {
		const items: ContextMenuItem[] = [
			{ id: 'edit', label: t('boards.widget.menu.edit'), icon: Pencil },
			{ id: 'duplicate', label: t('boards.widget.menu.duplicate'), icon: Copy },
			...(canTable.value ? [{ id: 'table', label: t(props.tableView ? 'boards.widget.showChart' : 'boards.widget.showTable'), icon: props.tableView ? ChartLine : Sheet }] : []),
			{ type: 'separator' },
			{
				id: 'width',
				label: t('boards.widget.width'),
				icon: MoveHorizontal,
				children: Array.from({ length: BOARD_COLUMNS }, (_v, i) => ({ id: `w:${i + 1}`, label: t('boards.widget.widthN', { n: i + 1, of: BOARD_COLUMNS }), checked: props.widget.width === i + 1 })),
			},
			{ id: 'height', label: t('boards.widget.height'), icon: MoveVertical, children: WIDGET_HEIGHTS.map(h => ({ id: `h:${h}`, label: t(`boards.heights.${h}`), checked: props.widget.height === h })) },
			{ id: 'earlier', label: t('boards.widget.menu.moveEarlier'), icon: ArrowLeft, enabled: !props.first },
			{ id: 'later', label: t('boards.widget.menu.moveLater'), icon: ArrowRight, enabled: !props.last },
			{ type: 'separator' },
			{ id: 'remove', label: t('boards.widget.menu.remove'), icon: Trash2, danger: true },
		];
		const choice = await showContextMenu(event, items);
		if (!choice) return;
		if (choice.startsWith('w:')) return emit('width', Number(choice.slice(2)));
		if (choice.startsWith('h:')) return emit('height', choice.slice(2) as WidgetHeight);
		if (choice === 'edit') emit('edit');
		else if (choice === 'duplicate') emit('duplicate');
		else if (choice === 'table') emit('toggleTable');
		else if (choice === 'earlier') emit('move', -1);
		else if (choice === 'later') emit('move', 1);
		else if (choice === 'remove') emit('remove');
	}
</script>

<template>
	<section class="group flex min-w-0 flex-col rounded-xl border bg-white px-3 pt-2 pb-3 transition-colors" :class="editing ? 'border-dashed border-zinc-300' : 'border-zinc-200'" @contextmenu.prevent="menu">
		<header class="flex h-7 shrink-0 items-center gap-1.5">
			<GripVertical v-if="editing" class="-ml-1 size-3.5 shrink-0 cursor-grab text-zinc-400" :aria-label="t('boards.widget.drag')" />
			<h3 class="min-w-0 truncate text-xs font-medium text-zinc-800" :title="widget.title">{{ widget.title || t('boards.widget.untitled') }}</h3>
			<span v-if="variable || where" class="flex min-w-0 shrink items-center gap-1 truncate text-[11px] text-zinc-400" :title="where">
				<Variable v-if="variable" class="size-3 shrink-0" />
				<span class="truncate">{{ where }}</span>
			</span>
			<span class="ml-auto" />
			<template v-if="editing">
				<button type="button" class="tool" :title="t('boards.widget.narrower')" :disabled="widget.width <= 1" @click="emit('width', widget.width - 1)"><Minus class="size-3.5" /></button>
				<button type="button" class="tool" :title="t('boards.widget.wider')" :disabled="widget.width >= BOARD_COLUMNS" @click="emit('width', widget.width + 1)"><Plus class="size-3.5" /></button>
				<button type="button" class="tool" :title="t('boards.widget.menu.edit')" @click="emit('edit')"><Pencil class="size-3.5" /></button>
			</template>
			<button
				v-else-if="canTable"
				type="button"
				class="tool opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
				:class="{ 'opacity-100': tableView }"
				:title="t(tableView ? 'boards.widget.showChart' : 'boards.widget.showTable')"
				@click="emit('toggleTable')"
			>
				<ChartLine v-if="tableView" class="size-3.5" />
				<Sheet v-else class="size-3.5" />
			</button>
			<button type="button" class="tool" :class="editing ? '' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'" :title="t('boards.widget.more')" @click="menu"><Ellipsis class="size-3.5" /></button>
		</header>
		<div class="min-h-0 flex-1 pt-1">
			<WidgetBody :widget="widget" :run="run" :table-view="tableView" />
		</div>
	</section>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-6 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-30;
	}
</style>
