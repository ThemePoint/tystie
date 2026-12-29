<script setup lang="ts">
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Info, TriangleAlert } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { QueryParams } from '../../../shared/sqlParams';
	import { BOARD_NAME_MAX, BOARD_VARIABLES_MAX, BOARD_WIDGETS_MAX, SERIES_MAX, WIDGET_TITLE_MAX, plainCopy, type BoardWidget, type WidgetMapping } from '../../../shared/boards';
	import { paramLabel } from '../../../shared/sqlParams';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { useBoards } from '../../composables/useBoards';
	import { showToast } from '../../composables/useToast';
	import { planVariables, widgetSqlProblem, type QuickChartKind } from './quickChart';

	/**
	 * "Add to View" from a console's chart: a widget with the console's statement, its connection and
	 * schema and the chart's fields, on an existing View or a new one. Parameters (`:name`) the View has
	 * no variable for become value variables with the console's values as defaults. Views only run
	 * statements that read: anything else is refused here, and main refuses it again when saving.
	 */
	const props = defineProps<{ connection: Connection; sql: string; schema?: string; params?: QueryParams; chart: QuickChartKind; mapping: WidgetMapping; name: string }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const boards = useBoards();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const NEW = '\u0000new';
	const target = ref<string>(NEW);
	const sorted = computed(() => [...boards.boards.value].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
	onMounted(async () => {
		if (!boards.loaded.value) await boards.load().catch(() => undefined);
		if (sorted.value[0]) target.value = sorted.value[0].id;
	});
	const boardOptions = computed(() => [...sorted.value.map(b => ({ value: b.id, label: b.name, detail: t('queryTools.addToView.widgets', { n: b.widgets.length }, b.widgets.length) })), { value: NEW, label: t('queryTools.addToView.newBoard') }]);
	const board = computed(() => (target.value === NEW ? null : (boards.boards.value.find(b => b.id === target.value) ?? null)));
	const newName = ref<string>(boards.freeName(props.name.trim().slice(0, BOARD_NAME_MAX) || t('boards.nameDialog.defaultName')));
	const title = ref<string>(props.name.slice(0, WIDGET_TITLE_MAX));

	const problem = computed(() => {
		const p = widgetSqlProblem(props.sql, props.connection.engine);
		if (p) return t(`queryTools.addToView.problems.${p}`);
		if (board.value && board.value.widgets.length >= BOARD_WIDGETS_MAX) return t('queryTools.addToView.problems.full', { max: BOARD_WIDGETS_MAX });
		return '';
	});
	const plan = computed(() => planVariables(board.value, props.sql, props.connection.engine, props.params));
	const list = (names: string[]): string => names.map(paramLabel).join(', ');
	const notes = computed(() => {
		const p = plan.value;
		const out: { kind: 'info' | 'warn'; text: string }[] = [];
		if (p.created.length) out.push({ kind: 'info', text: t('queryTools.addToView.variables.created', { names: p.created.map(v => (v.type === 'dateRange' ? `:${v.name}_from/_to` : `:${v.name}`)).join(', ') }) });
		if (p.existing.length) out.push({ kind: 'info', text: t('queryTools.addToView.variables.existing', { names: list(p.existing) }) });
		if (p.lists.length) out.push({ kind: 'warn', text: t('queryTools.addToView.variables.lists', { names: list(p.lists) }) });
		for (const r of p.refused) out.push({ kind: 'warn', text: t(`queryTools.addToView.variables.${r.reason}`, { name: paramLabel(r.name), max: BOARD_VARIABLES_MAX }) });
		return out;
	});

	const submitted = ref<boolean>(false);
	const saving = ref<boolean>(false);
	const error = ref<string>('');
	async function add(): Promise<void> {
		submitted.value = true;
		if (problem.value || saving.value) return;
		if (!board.value && !newName.value.trim()) return;
		saving.value = true;
		error.value = '';
		const mapping = plainCopy(props.mapping);
		if (mapping.y) mapping.y = mapping.y.slice(0, SERIES_MAX);
		const widget: BoardWidget = {
			id: crypto.randomUUID(),
			title: title.value.trim(),
			source: { kind: 'sql', connectionId: props.connection.id, sql: props.sql.trim().replace(/;\s*$/, ''), ...(props.schema ? { schema: props.schema } : {}) },
			chart: props.chart,
			mapping,
			width: 2,
			height: 'md',
		};
		const variables = plainCopy(plan.value.created);
		try {
			const saved = board.value
				? await boards.update(board.value.id, d => {
						d.widgets.push(widget);
						d.variables.push(...variables);
					})
				: await boards.save({ name: newName.value.trim(), widgets: [widget], variables, selection: {}, values: {}, refreshSeconds: 0 });
			if (!saved) throw new Error(t('queryTools.addToView.gone'));
			showToast(t('queryTools.addToView.added', { name: saved.name }));
			boards.select(saved.id);
			dialog.value?.close();
		} catch (err) {
			error.value = t('queryTools.addToView.failed', { error: boards.errorText(err) });
		} finally {
			saving.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t('queryTools.addToView.title')" :close-label="t('queryTools.addToView.cancel')" width="max-w-md" @close="emit('close')">
		<form id="add-to-view-form" class="flex flex-col gap-4" data-testid="add-to-view-dialog" @submit.prevent="add">
			<p class="text-xs text-zinc-500">{{ t('queryTools.addToView.summary', { chart: t(`boards.charts.${chart}`), connection: connection.name }) }}</p>
			<div>
				<span class="field-label">{{ t('queryTools.addToView.board') }}</span>
				<UiSelect v-model="target" :options="boardOptions" :label="t('queryTools.addToView.board')" block searchable />
			</div>
			<label v-if="!board" class="block">
				<span class="field-label">{{ t('queryTools.addToView.newName') }}</span>
				<input v-model="newName" class="field-input" spellcheck="false" :maxlength="BOARD_NAME_MAX" :aria-invalid="submitted && !newName.trim()" data-testid="new-board-name" />
				<p v-if="submitted && !newName.trim()" class="field-error">{{ t('connectionDialog.required') }}</p>
			</label>
			<label class="block">
				<span class="field-label">{{ t('queryTools.addToView.widgetTitle') }}</span>
				<input v-model="title" class="field-input" spellcheck="false" :maxlength="WIDGET_TITLE_MAX" :placeholder="t('boards.widget.untitled')" />
			</label>
			<ul v-if="notes.length && !problem" class="flex flex-col gap-1.5" data-testid="variable-notes">
				<li v-for="(note, i) in notes" :key="i" class="flex items-start gap-1.5 text-xs" :class="note.kind === 'warn' ? 'text-amber-700' : 'text-zinc-600'">
					<component :is="note.kind === 'warn' ? TriangleAlert : Info" class="mt-0.5 size-3.5 shrink-0" :class="note.kind === 'warn' ? '' : 'text-zinc-400'" />
					<span>{{ note.text }}</span>
				</li>
			</ul>
			<p v-if="problem" class="flex items-start gap-1.5 rounded-lg bg-danger-soft px-3 py-2 text-xs text-danger" data-testid="add-problem"><TriangleAlert class="mt-0.5 size-3.5 shrink-0" />{{ problem }}</p>
			<p v-if="error" class="field-error" data-selectable>{{ error }}</p>
		</form>
		<template #footer>
			<span class="ml-auto" />
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('queryTools.addToView.cancel') }}</button>
			<button type="submit" form="add-to-view-form" class="btn-primary" :disabled="saving || !!problem" data-testid="add-to-view-submit">{{ t('queryTools.addToView.add') }}</button>
		</template>
	</UiDialog>
</template>
