<script setup lang="ts">
	import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChartArea, ChartColumnStacked, ChartBar, ChartLine, Check, Copy, Ellipsis, Hash, LayoutDashboard, Pencil, Plus, RefreshCw, Sheet, Trash2, Variable } from 'lucide-vue-next';
	import {
		BOARD_COLUMNS,
		CHART_KINDS,
		REFRESH_CHOICES,
		copyWidget,
		isValueVariable,
		plainCopy,
		resolveConnection,
		variableValue,
		variablesUsedBy,
		type BoardVariable,
		type BoardWidget,
		type ChartKind,
		type WidgetHeight,
	} from '../../../shared/boards';
	import { newWidget, useBoards } from '../../composables/useBoards';
	import { useExplorer } from '../../composables/useExplorer';
	import { useTabs } from '../../composables/useTabs';
	import { useConfirm } from '../../composables/useConfirm';
	import { useContextMenu } from '../../composables/useContextMenu';
	import UiSelect from '../ui/UiSelect.vue';
	import WidgetCard from './WidgetCard.vue';
	import WidgetEditor from './WidgetEditor.vue';
	import VariablesDialog from './VariablesDialog.vue';
	import ValueVariableInput from './ValueVariableInput.vue';
	import { runWidget, widgetConnection, type WidgetRun } from './widgetRun';
	import { useSize } from './charts/chartKit';

	/**
	 * A board ("View"): its widgets in a grid of four columns that wraps (fewer on narrow panes), each
	 * running its own read-only query. The toolbar holds the connection variables, refresh (by hand
	 * or every few minutes while the tab is shown) and the edit mode, in which widgets are added,
	 * edited, duplicated, removed, resized and dragged into another order.
	 */
	const props = defineProps<{ boardId: string; tabKey: string }>();
	const { t, locale } = useI18n();
	const boardsState = useBoards();
	const explorer = useExplorer();
	const tabs = useTabs();
	const { confirm } = useConfirm();
	const { showContextMenu } = useContextMenu();

	const board = computed(() => boardsState.boards.value.find(b => b.id === props.boardId) ?? null);
	const visible = computed(() => tabs.mainKey.value === props.tabKey || tabs.sideKey.value === props.tabKey);
	const editing = ref<boolean>(false);
	const tableViews = reactive(new Set<string>());
	const error = ref<string>('');

	// ---- running ----
	const runs = reactive(new Map<string, WidgetRun>());
	const runOf = (id: string): WidgetRun => runs.get(id) ?? { status: 'idle' };
	/** Counts runs per widget, so a slow old answer cannot overwrite a newer one. */
	const tickets = new Map<string, number>();
	async function run(widget: BoardWidget): Promise<void> {
		const current = board.value;
		if (!current) return;
		const ticket = (tickets.get(widget.id) ?? 0) + 1;
		tickets.set(widget.id, ticket);
		const previous = runs.get(widget.id);
		runs.set(widget.id, { ...(previous ?? {}), status: 'loading' });
		const next = await runWidget(current, widget, previous);
		if (tickets.get(widget.id) === ticket) runs.set(widget.id, next);
	}
	const refreshing = computed(() => [...runs.values()].some(r => r.status === 'loading'));
	const lastRun = ref<number | null>(null);
	async function refreshAll(): Promise<void> {
		const list = board.value?.widgets ?? [];
		await Promise.all(list.map(run));
		lastRun.value = Date.now();
	}

	/** The values of the value variables a widget's statement uses (`:name`): changing one reloads only those widgets. */
	function usedValues(widget: BoardWidget, connectionId: string): string[] {
		const b = board.value!;
		if (!b.variables.some(isValueVariable)) return [];
		const { source } = widget;
		const sql = source.kind === 'sql' ? (source.sql ?? '') : source.kind === 'view' ? (explorer.virtualViews.value.find(v => v.id === source.viewId)?.sql ?? '') : '';
		const engine = explorer.connections.value.find(c => c.id === connectionId)?.engine ?? 'postgres';
		return variablesUsedBy(b, sql, engine).map(v => `${v.id}=${variableValue(b, v)}`);
	}
	/** What a widget's result depends on: source, the connection it resolves to now, that connection being live and the values it uses. */
	const signature = (widget: BoardWidget): string => {
		const b = board.value!;
		const resolved = resolveConnection(b, widget.source);
		const id = resolved.ok ? resolved.connectionId : '';
		return JSON.stringify([widget.source, id, id ? explorer.statusOf(id) === 'connected' : false, usedValues(widget, id)]);
	};
	const signatures = computed(() => (board.value && visited.value ? new Map(board.value.widgets.map(w => [w.id, signature(w)])) : new Map<string, string>()));
	/** Mounted while hidden too (tabs keep their state): runs start the first time it is shown. */
	const visited = ref<boolean>(false);
	watch(visible, v => v && (visited.value = true), { immediate: true });
	watch(
		signatures,
		(next, old) => {
			for (const widget of board.value?.widgets ?? []) if (next.get(widget.id) !== old?.get(widget.id)) void run(widget);
			for (const id of [...runs.keys()]) if (!next.has(id)) runs.delete(id);
			if (next.size) lastRun.value = Date.now();
		},
		{ immediate: true },
	);

	/** Connections the widgets read from now; opening the View connects those that are not (as other tabs do). */
	const needed = computed(() => {
		const b = board.value;
		if (!b) return [];
		const ids = new Set<string>();
		for (const w of b.widgets) {
			const found = widgetConnection(b, w);
			if ('connection' in found) ids.add(found.connection.id);
		}
		return [...ids];
	});
	watch(
		() => (visible.value ? needed.value : []),
		ids => {
			for (const id of ids) if (explorer.statusOf(id) === 'disconnected') void explorer.connect(id);
		},
		{ immediate: true },
	);

	// ---- auto refresh: only while shown and the window is in front ----
	let timer: ReturnType<typeof setInterval> | undefined;
	watch(
		() => [board.value?.refreshSeconds ?? 0, visible.value] as const,
		([seconds, shown]) => {
			clearInterval(timer);
			if (!seconds || !shown) return;
			timer = setInterval(() => {
				if (document.visibilityState === 'visible' && !refreshing.value) void refreshAll();
			}, seconds * 1000);
		},
		{ immediate: true },
	);
	onBeforeUnmount(() => clearInterval(timer));
	const refreshOptions = computed(() => REFRESH_CHOICES.map(s => ({ value: String(s), label: t(`boards.page.every.${s}`) })));
	const refreshChoice = computed({
		get: () => String(board.value?.refreshSeconds ?? 0),
		set: value => void change(d => void (d.refreshSeconds = Number(value))),
	});
	const updatedText = computed(() => (lastRun.value ? new Date(lastRun.value).toLocaleTimeString(locale.value, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : ''));

	// ---- saving ----
	async function change(edit: Parameters<typeof boardsState.update>[1]): Promise<void> {
		error.value = '';
		try {
			await boardsState.update(props.boardId, edit);
		} catch (err) {
			error.value = boardsState.errorText(err);
		}
	}

	// ---- variables ----
	const variableModels = computed(() =>
		(board.value?.variables ?? [])
			.filter(v => !isValueVariable(v))
			.map(v => ({
				variable: v,
				options: v.options.map(o => ({ value: o.id, label: o.label, detail: explorer.connections.value.find(c => c.id === o.connectionId)?.name ?? t('boards.widget.unresolved.missingConnection') })),
				value: board.value!.selection[v.id] ?? v.options[0]?.id ?? '',
			})),
	);
	const pickOption = (variableId: string, optionId: string): Promise<void> => change(d => void (d.selection = { ...d.selection, [variableId]: optionId }));
	/** Value variables: inputs in the toolbar; a new value reloads the widgets whose SQL uses it. */
	const valueVariables = computed(() => (board.value?.variables ?? []).filter(isValueVariable));
	const setValue = (variable: BoardVariable, value: string): Promise<void> => change(d => void (d.values = { ...(d.values ?? {}), [variable.id]: value }));
	const variablesOpen = ref<boolean>(false);

	// ---- widgets ----
	const editor = ref<{ widget: BoardWidget; index: number | null } | null>(null);
	const CHART_ICONS: Record<ChartKind, typeof Hash> = { kpi: Hash, line: ChartLine, area: ChartArea, bar: ChartBar, stackedBar: ChartColumnStacked, table: Sheet };
	/** The connection a new widget starts with: the one asked for, else that of the last widget with a fixed one. */
	function startConnection(): string | undefined {
		const request = boardsState.editorRequest.value;
		if (request?.boardId === props.boardId && request.connectionId) return request.connectionId;
		return [...(board.value?.widgets ?? [])].reverse().find(w => w.source.connectionId)?.source.connectionId;
	}
	const addWidget = (chart: ChartKind): void => {
		const variableId = [...(board.value?.widgets ?? [])].reverse().find(w => w.source.variableId)?.source.variableId;
		const widget = newWidget(chart, variableId ? undefined : startConnection());
		if (variableId) widget.source.variableId = variableId;
		editor.value = { widget, index: null };
	};
	async function addMenu(event: MouseEvent): Promise<void> {
		const choice = await showContextMenu(
			event,
			CHART_KINDS.map(kind => ({ id: kind, label: t(`boards.charts.${kind}`), icon: CHART_ICONS[kind] })),
		);
		if (choice) addWidget(choice as ChartKind);
	}
	// A View made from a connection's menu opens with the editor.
	watch(
		() => boardsState.editorRequest.value,
		request => {
			if (request?.boardId !== props.boardId || !board.value) return;
			editing.value = true;
			addWidget('line');
			boardsState.editorRequest.value = null;
		},
		{ immediate: true },
	);

	async function saveWidget(widget: BoardWidget): Promise<void> {
		const index = editor.value?.index ?? null;
		await change(d => {
			if (index === null) d.widgets.push(widget);
			else d.widgets[index] = widget;
		});
		if (!error.value) editor.value = null;
	}
	const editWidget = (index: number): void => void (editor.value = { widget: plainCopy(board.value!.widgets[index]), index });
	const duplicateWidget = (index: number): Promise<void> => change(d => void d.widgets.splice(index + 1, 0, copyWidget(d.widgets[index], crypto.randomUUID())));
	async function removeWidget(index: number): Promise<void> {
		const widget = board.value!.widgets[index];
		const ok = await confirm({
			title: t('boards.widget.removeConfirm.title', { name: widget.title || t('boards.widget.untitled') }),
			message: t('boards.widget.removeConfirm.message'),
			confirmLabel: t('boards.widget.removeConfirm.confirm'),
			cancelLabel: t('boards.cancel'),
			destructive: true,
		});
		if (ok) await change(d => void d.widgets.splice(index, 1));
	}
	const moveWidget = (from: number, to: number): Promise<void> =>
		change(d => {
			const [widget] = d.widgets.splice(from, 1);
			d.widgets.splice(Math.max(0, Math.min(d.widgets.length, to)), 0, widget);
		});
	const resize = (index: number, width: number): Promise<void> => change(d => void (d.widgets[index].width = Math.max(1, Math.min(BOARD_COLUMNS, width))));
	const setHeight = (index: number, height: WidgetHeight): Promise<void> => change(d => void (d.widgets[index].height = height));
	const toggleTable = (id: string): void => void (tableViews.has(id) ? tableViews.delete(id) : tableViews.add(id));

	// ---- drag to reorder (edit mode) ----
	const dragFrom = ref<number | null>(null);
	const dropAt = ref<{ index: number; after: boolean } | null>(null);
	function onDragStart(event: DragEvent, index: number): void {
		dragFrom.value = index;
		event.dataTransfer?.setData('text/plain', String(index));
		if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
	}
	function onDragOver(event: DragEvent, index: number): void {
		if (dragFrom.value === null) return;
		event.preventDefault();
		const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
		dropAt.value = { index, after: event.clientX > box.left + box.width / 2 };
	}
	async function onDrop(): Promise<void> {
		const from = dragFrom.value;
		const at = dropAt.value;
		dragFrom.value = null;
		dropAt.value = null;
		if (from === null || !at) return;
		let to = at.index + (at.after ? 1 : 0);
		if (from < to) to--;
		if (to !== from) await moveWidget(from, to);
	}

	// ---- grid ----
	const grid = ref<HTMLElement | null>(null);
	const { width: gridWidth } = useSize(grid);
	const columns = computed(() => (gridWidth.value >= 900 ? BOARD_COLUMNS : gridWidth.value >= 520 ? 2 : 1));
	const HEIGHTS: Record<WidgetHeight, number> = { sm: 132, md: 268, lg: 400 };
	const cellStyle = (widget: BoardWidget): Record<string, string> => ({ gridColumn: `span ${Math.min(widget.width, columns.value)} / span ${Math.min(widget.width, columns.value)}`, height: `${HEIGHTS[widget.height]}px` });

	// ---- the board itself ----
	async function boardMenu(event: MouseEvent): Promise<void> {
		const choice = await showContextMenu(event, [
			{ id: 'rename', label: t('boards.menu.rename'), icon: Pencil },
			{ id: 'duplicate', label: t('boards.menu.duplicate'), icon: Copy },
			{ id: 'variables', label: t('boards.page.variables'), icon: Variable },
			{ type: 'separator' },
			{ id: 'delete', label: t('boards.menu.delete'), icon: Trash2, danger: true },
		]);
		if (choice === 'rename') boardsState.nameDialog.value = { mode: 'rename', boardId: props.boardId };
		else if (choice === 'duplicate') boardsState.nameDialog.value = { mode: 'duplicate', boardId: props.boardId };
		else if (choice === 'variables') variablesOpen.value = true;
		else if (choice === 'delete') await deleteBoard();
	}
	async function deleteBoard(): Promise<void> {
		const ok = await confirm({
			title: t('boards.deleteConfirm.title', { name: board.value?.name ?? '' }),
			message: t('boards.deleteConfirm.message'),
			confirmLabel: t('boards.deleteConfirm.confirm'),
			cancelLabel: t('boards.cancel'),
			destructive: true,
		});
		if (ok) await boardsState.remove(props.boardId);
	}
</script>

<template>
	<div v-if="board" class="flex h-full flex-col">
		<!-- Adding or editing a widget takes the whole page, the board comes back afterwards. -->
		<WidgetEditor v-if="editor" :key="editor.widget.id" :board="board" :initial="editor.widget" :is-new="editor.index === null" :error="error" @save="saveWidget" @close="((editor = null), (error = ''))" />
		<template v-else>
			<div class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 pr-2 pl-3">
				<LayoutDashboard class="size-4 shrink-0 text-zinc-400" />
				<p class="flex min-w-0 items-center gap-1.5 text-zinc-500">
					<span class="shrink-0">{{ t('boards.section') }}</span>
					<span class="text-zinc-300">/</span>
					<button type="button" class="truncate font-medium text-zinc-900 hover:underline" :title="t('boards.menu.rename')" @click="boardsState.nameDialog.value = { mode: 'rename', boardId }">{{ board.name }}</button>
				</p>
				<!-- Connection variables: switching one reloads every widget bound to it. -->
				<div v-for="model in variableModels" :key="model.variable.id" class="flex shrink-0 items-center gap-1 pl-2">
					<span class="text-[11px] text-zinc-400">{{ model.variable.label || model.variable.name }}</span>
					<UiSelect :model-value="model.value" :options="model.options" :label="model.variable.label || model.variable.name" variant="quiet" @update:model-value="value => pickOption(model.variable.id, value)" />
				</div>
				<!-- Value variables: bound as :name in the widgets' SQL. -->
				<div v-if="valueVariables.length" class="flex min-w-0 items-center gap-3 overflow-x-auto pl-2">
					<ValueVariableInput v-for="variable in valueVariables" :key="variable.id" :variable="variable" :value="variableValue(board, variable)" @change="value => setValue(variable, value)" />
				</div>
				<span class="ml-auto" />
				<span v-if="updatedText" class="hidden text-[11px] text-zinc-400 tabular-nums @[40rem]:inline lg:inline">{{ t('boards.page.updated', { time: updatedText }) }}</span>
				<UiSelect v-model="refreshChoice" :options="refreshOptions" :label="t('boards.page.auto')" variant="quiet" />
				<button type="button" class="tool" :title="t('boards.page.refresh')" :disabled="refreshing || !board.widgets.length" @click="refreshAll"><RefreshCw class="size-4" :class="{ 'animate-spin': refreshing }" /></button>
				<template v-if="editing">
					<button type="button" class="action" @click="variablesOpen = true"><Variable class="size-3.5" />{{ t('boards.page.variables') }}</button>
					<button type="button" class="action" @click="addMenu"><Plus class="size-3.5" />{{ t('boards.page.addWidget') }}</button>
					<button type="button" class="run" @click="editing = false"><Check class="size-3.5" />{{ t('boards.page.done') }}</button>
				</template>
				<button v-else type="button" class="action" @click="editing = true"><Pencil class="size-3.5" />{{ t('boards.page.edit') }}</button>
				<button type="button" class="tool" :title="t('boards.widget.more')" @click="boardMenu"><Ellipsis class="size-4" /></button>
			</div>
			<p v-if="error" class="border-b border-zinc-200 bg-danger-soft px-3 py-2 text-xs text-danger" data-selectable>{{ error }}</p>

			<div class="min-h-0 flex-1 overflow-auto bg-zinc-50 p-3">
				<!-- Empty: what a View is and the ways to start. -->
				<div v-if="!board.widgets.length" class="grid h-full place-items-center p-6">
					<div class="w-full max-w-md text-center">
						<h2 class="text-base font-medium text-zinc-900">{{ t('boards.page.emptyTitle') }}</h2>
						<p class="mt-1 text-zinc-500">{{ t('boards.page.emptyBody') }}</p>
						<div class="mt-5 grid grid-cols-3 gap-2">
							<button
								v-for="kind in CHART_KINDS"
								:key="kind"
								type="button"
								class="flex flex-col items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-2 py-3 text-xs text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50"
								@click="addWidget(kind)"
							>
								<component :is="CHART_ICONS[kind]" class="size-4 text-zinc-500" />{{ t(`boards.charts.${kind}`) }}
							</button>
						</div>
						<p class="mt-4 text-xs text-zinc-400">{{ t('boards.page.emptyCopilot') }}</p>
					</div>
				</div>
				<div v-else ref="grid" class="grid gap-3" :style="{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }">
					<div
						v-for="(widget, index) in board.widgets"
						:key="widget.id"
						class="relative min-w-0"
						:style="cellStyle(widget)"
						:draggable="editing"
						:class="{ 'opacity-40': dragFrom === index }"
						@dragstart="onDragStart($event, index)"
						@dragover="onDragOver($event, index)"
						@drop.prevent="onDrop"
						@dragend="((dragFrom = null), (dropAt = null))"
					>
						<span v-if="dropAt?.index === index" class="pointer-events-none absolute inset-y-1 w-0.5 rounded-full bg-zinc-900" :class="dropAt.after ? '-right-2' : '-left-2'" />
						<WidgetCard
							class="h-full"
							:board="board"
							:widget="widget"
							:run="runOf(widget.id)"
							:editing="editing"
							:table-view="tableViews.has(widget.id)"
							:first="index === 0"
							:last="index === board.widgets.length - 1"
							@edit="editWidget(index)"
							@duplicate="duplicateWidget(index)"
							@remove="removeWidget(index)"
							@move="delta => moveWidget(index, index + delta)"
							@width="w => resize(index, w)"
							@height="h => setHeight(index, h)"
							@toggle-table="toggleTable(widget.id)"
						/>
					</div>
					<button
						v-if="editing"
						type="button"
						class="flex h-[132px] items-center justify-center gap-1.5 rounded-xl border border-dashed border-zinc-300 text-xs text-zinc-500 transition-colors hover:border-zinc-400 hover:text-zinc-800"
						@click="addMenu"
					>
						<Plus class="size-3.5" />{{ t('boards.page.addWidget') }}
					</button>
				</div>
			</div>
		</template>
		<VariablesDialog v-if="variablesOpen" :board="board" @close="variablesOpen = false" />
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.action {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900;
	}
	.run {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-zinc-900 px-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800;
	}
</style>
