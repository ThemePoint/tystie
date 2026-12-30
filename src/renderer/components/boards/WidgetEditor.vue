<script setup lang="ts">
	import { shortcut } from '../../keys';
	import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft, ChartArea, ChartBar, ChartColumnStacked, ChartLine, Hash, LoaderCircle, Play, RefreshCw, Sheet } from 'lucide-vue-next';
	import {
		AGGREGATES,
		BOARD_COLUMNS,
		CHART_KINDS,
		NUMBER_STYLES,
		SOURCE_KINDS,
		WIDGET_HEIGHTS,
		WIDGET_TITLE_MAX,
		columnKinds,
		defaultMapping,
		isValueVariable,
		needsOf,
		paramNamesOf,
		plainCopy,
		sourceProblem,
		type Board,
		type BoardWidget,
		type ChartKind,
		type NumberStyle,
		type SourceKind,
		type WidgetMapping,
	} from '../../../shared/boards';
	import { dialectOf, getPlatform, isSqlPlatform, isTimeSeries } from '../../../shared/platforms';
	import TimeRangeBar from '../query/TimeRangeBar.vue';
	import { useTimeSeriesInfo, type TsSettings } from '../query/timeSeriesConsole';
	import type { ColumnCatalog } from '../../../shared/ipc';
	import UiSelect from '../ui/UiSelect.vue';
	import SqlEditor from '../query/SqlEditor.vue';
	import { useColumnCache } from '../query/columnCache';
	import { useExplorer } from '../../composables/useExplorer';
	import { useConfirm } from '../../composables/useConfirm';
	import { environmentById, environmentName } from '../../composables/useEnvironments';
	import WidgetBody from './WidgetBody.vue';
	import { useSize } from './charts/chartKit';
	import { runWidget, widgetConnection, type WidgetRun } from './widgetRun';

	/**
	 * Adds or edits one widget, as a page in the View's tab: a live preview on top at the widget's real
	 * size, the query below it (a connection or a variable of the View, then SQL, a virtual view or a
	 * table), and the chart settings on the right. The Copilot's widgets are edited here as well.
	 */
	const props = defineProps<{ board: Board; initial: BoardWidget; isNew: boolean; error?: string }>();
	const emit = defineEmits<{ save: [widget: BoardWidget]; close: [] }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const columnCache = useColumnCache();
	const { confirm } = useConfirm();

	const draft = ref<BoardWidget>(plainCopy(props.initial));

	// ---- source ----
	const target = ref<'connection' | 'variable'>(draft.value.source.variableId ? 'variable' : 'connection');
	const connectionOptions = computed(() =>
		explorer.connections.value
			.filter(c => isSqlPlatform(c.engine) || isTimeSeries(c.engine))
			.map(c => {
				const env = environmentById(c.environment);
				return { value: c.id, label: c.name, detail: [getPlatform(c.engine).label, env ? environmentName(env) : ''].filter(Boolean).join(' · ') };
			}),
	);
	const variableOptions = computed(() => props.board.variables.filter(v => !isValueVariable(v)).map(v => ({ value: v.id, label: v.label || v.name, detail: v.name })));
	/** The value variables the SQL can use, as `:name` (a date range as two). */
	const valueParams = computed(() => props.board.variables.filter(isValueVariable).flatMap(v => paramNamesOf(v).map(n => `:${n}`)));
	const connectionModel = computed({
		get: () => draft.value.source.connectionId ?? '',
		set: id => {
			draft.value.source.connectionId = id;
			delete draft.value.source.variableId;
		},
	});
	const variableModel = computed({
		get: () => draft.value.source.variableId ?? '',
		set: id => {
			draft.value.source.variableId = id;
			delete draft.value.source.connectionId;
		},
	});
	watch(target, next => {
		if (next === 'connection') {
			delete draft.value.source.variableId;
			if (!draft.value.source.connectionId && connectionOptions.value[0]) draft.value.source.connectionId = connectionOptions.value[0].value;
		} else {
			delete draft.value.source.connectionId;
			if (!draft.value.source.variableId && variableOptions.value[0]) draft.value.source.variableId = variableOptions.value[0].value;
		}
	});

	/** The connection the source resolves to now (a variable: its picked option). */
	const resolved = computed(() => {
		const found = widgetConnection(props.board, draft.value);
		return 'connection' in found ? found.connection : null;
	});
	const status = computed(() => (resolved.value ? explorer.statusOf(resolved.value.id) : 'disconnected'));
	const sessionError = computed(() => (resolved.value ? (explorer.sessions.get(resolved.value.id)?.error ?? '') : ''));
	const schemas = computed(() => (resolved.value ? (explorer.schemas.get(resolved.value.id) ?? []) : []));
	// Picking a connection opens it, as opening a table or a console does.
	watch(
		() => resolved.value?.id,
		id => {
			if (id && explorer.statusOf(id) === 'disconnected') void explorer.connect(id);
		},
		{ immediate: true },
	);

	const completionColumns = ref<Record<string, Record<string, string[]>>>({});
	watch(
		() => [resolved.value?.id, status.value] as const,
		async ([id, state]) => {
			if (!id || state !== 'connected') return;
			const cached = columnCache.get(id);
			if (cached) return void (completionColumns.value = cached);
			try {
				const catalog: ColumnCatalog = await window.api.connections.columnCatalog(id);
				const names = Object.fromEntries(Object.entries(catalog).map(([schema, tables]) => [schema, Object.fromEntries(Object.entries(tables).map(([table, cols]) => [table, cols.map(c => c[0])]))]));
				if (Object.keys(names).length) columnCache.set(id, names);
				completionColumns.value = names;
			} catch {
				// Completion then offers tables only.
			}
		},
		{ immediate: true },
	);

	// ---- InfluxDB and Prometheus: language, bucket and the time range each run covers ----
	const timeSeries = computed(() => !!resolved.value && isTimeSeries(resolved.value.engine));
	const tsInfo = useTimeSeriesInfo(
		() => resolved.value?.id ?? '',
		() => timeSeries.value && status.value === 'connected',
	);
	const tsModel = computed<TsSettings>({
		get: () => ({
			range: draft.value.source.range ?? { last: '1h' },
			...(draft.value.source.language ? { language: draft.value.source.language } : {}),
			...(draft.value.source.schema && draft.value.source.kind !== 'table' ? { database: draft.value.source.schema } : {}),
		}),
		set: value => {
			const source = draft.value.source;
			source.range = value.range;
			if (value.language) source.language = value.language;
			else delete source.language;
			if (source.kind !== 'table') {
				if (value.database) source.schema = value.database;
				else delete source.schema;
			}
		},
	});
	const kindLabel = (k: SourceKind): string =>
		timeSeries.value && k === 'sql'
			? t('timeseries.query')
			: timeSeries.value && k === 'table'
				? t(dialectOf(resolved.value!.engine) === 'prometheus' ? 'timeseries.metric' : dialectOf(resolved.value!.engine) === 'loki' ? 'timeseries.labelValue' : 'timeseries.measurement')
				: t(`boards.editor.kinds.${k}`);

	const kind = computed({
		get: () => draft.value.source.kind,
		set: (next: SourceKind) => {
			const { connectionId, variableId, range, language } = draft.value.source;
			draft.value.source = {
				kind: next,
				...(connectionId ? { connectionId } : {}),
				...(variableId ? { variableId } : {}),
				...(next === 'sql' ? { sql: props.initial.source.kind === 'sql' ? (props.initial.source.sql ?? '') : '' } : {}),
				...(range ? { range } : {}),
				...(language ? { language } : {}),
			};
		},
	});
	const sql = computed({ get: () => draft.value.source.sql ?? '', set: text => void (draft.value.source.sql = text) });
	const viewOptions = computed(() => explorer.virtualViews.value.filter(v => v.connectionId === resolved.value?.id).map(v => ({ value: v.id, label: v.name })));
	const viewModel = computed({ get: () => draft.value.source.viewId ?? '', set: id => void (draft.value.source.viewId = id) });
	const tableOptions = computed(() => schemas.value.flatMap(s => s.tables.map(x => ({ value: `${s.name}\u0000${x.name}`, label: x.name, group: s.name, detail: x.kind === 'view' ? t('explorer.kinds.view') : undefined }))));
	const tableModel = computed({
		get: () => (draft.value.source.table ? `${draft.value.source.schema ?? ''}\u0000${draft.value.source.table}` : ''),
		set: value => {
			const [schema, table] = value.split('\u0000');
			draft.value.source.schema = schema;
			draft.value.source.table = table;
		},
	});

	// The table picker needs the schema tree, which the explorer only has once the connection was opened there.
	const tables = ref<{ loading: boolean; error: string }>({ loading: false, error: '' });
	async function loadTables(): Promise<void> {
		const id = resolved.value?.id;
		if (!id || status.value !== 'connected') return;
		tables.value = { loading: true, error: '' };
		try {
			explorer.schemas.set(id, await window.api.connections.schemas(id));
			tables.value = { loading: false, error: '' };
		} catch (err) {
			tables.value = { loading: false, error: String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') };
		}
	}
	watch(
		() => [resolved.value?.id, status.value, kind.value] as const,
		([id, state, k]) => {
			if (id && state === 'connected' && k === 'table' && !explorer.schemas.get(id)?.length && !tables.value.loading) void loadTables();
		},
		{ immediate: true },
	);

	// ---- test run ----
	const run = ref<WidgetRun>({ status: 'idle' });
	const result = computed(() => run.value.result);
	const ran = ref<boolean>(false);
	async function execute(): Promise<void> {
		if (sourceProblem(draft.value.source) || run.value.status === 'loading') return;
		run.value = { ...run.value, status: 'loading' };
		ran.value = true;
		run.value = await runWidget(props.board, draft.value, run.value);
		// First result: fields picked from its columns, as far as none are chosen yet.
		const r = run.value.result;
		if (r && run.value.status === 'done' && !hasMapping(draft.value.mapping)) draft.value.mapping = { ...defaultMapping(draft.value.chart, r), ...(draft.value.mapping.aggregate ? { aggregate: draft.value.mapping.aggregate } : {}) };
	}
	const hasMapping = (m: WidgetMapping): boolean => !!(m.x || m.y?.length || m.series || m.value || m.compare || m.columns?.length);
	// The preview runs by itself: an existing widget at once, a table or virtual view as soon as it is picked.
	const picked = computed(() => JSON.stringify([draft.value.source.kind, draft.value.source.viewId, draft.value.source.schema, draft.value.source.table, resolved.value?.id]));
	watch(
		() => [status.value, picked.value] as const,
		([state, pick], old) => {
			if (state !== 'connected' || sourceProblem(draft.value.source)) return;
			if (!ran.value || (draft.value.source.kind !== 'sql' && pick !== old?.[1])) void execute();
		},
		{ immediate: true },
	);
	// A time-series preview follows its range, language and bucket.
	watch(
		() => JSON.stringify([draft.value.source.range, draft.value.source.language, draft.value.source.kind === 'table' ? '' : draft.value.source.schema]),
		() => {
			if (ran.value && timeSeries.value && status.value === 'connected' && !sourceProblem(draft.value.source)) void execute();
		},
	);
	const canRun = computed(() => !sourceProblem(draft.value.source) && status.value === 'connected' && run.value.status !== 'loading');

	// ---- chart and fields ----
	const CHART_ICONS: Record<ChartKind, typeof Hash> = { kpi: Hash, line: ChartLine, area: ChartArea, bar: ChartBar, stackedBar: ChartColumnStacked, table: Sheet };
	function setChart(chart: ChartKind): void {
		if (chart === draft.value.chart) return;
		const aggregate = draft.value.mapping.aggregate;
		draft.value.chart = chart;
		draft.value.mapping = result.value ? defaultMapping(chart, result.value) : {};
		if (aggregate && chart !== 'table') draft.value.mapping.aggregate = aggregate;
		if (props.isNew) {
			draft.value.width = chart === 'kpi' ? 1 : chart === 'table' ? BOARD_COLUMNS : 2;
			draft.value.height = chart === 'kpi' ? 'sm' : 'md';
		}
	}
	const kinds = computed(() => (result.value ? columnKinds(result.value) : []));
	const columnOptions = computed(() => (result.value ? result.value.columns.map((c, i) => ({ value: c, label: c, detail: t(`boards.editor.columnKinds.${kinds.value[i]}`) })) : []));
	const optional = computed(() => [{ value: '', label: t('boards.editor.none') }, ...columnOptions.value]);
	const numericColumns = computed(() => (result.value ? result.value.columns.filter((_c, i) => kinds.value[i] === 'number' || kinds.value[i] === 'empty') : []));
	const field = (key: 'x' | 'series' | 'value' | 'compare') =>
		computed({
			get: () => draft.value.mapping[key] ?? '',
			set: (value: string) => {
				if (value) draft.value.mapping[key] = value;
				else delete draft.value.mapping[key];
			},
		});
	const xModel = field('x');
	const seriesModel = field('series');
	const valueModel = field('value');
	const compareModel = field('compare');
	function toggleList(key: 'y' | 'columns', column: string): void {
		const list = draft.value.mapping[key] ?? [];
		draft.value.mapping[key] = list.includes(column) ? list.filter(c => c !== column) : [...list, column];
		if (!draft.value.mapping[key]!.length) delete draft.value.mapping[key];
	}
	const aggregateOptions = computed(() => [...(draft.value.chart === 'kpi' ? [{ value: '', label: t('boards.aggregates.none') }] : []), ...AGGREGATES.map(a => ({ value: a, label: t(`boards.aggregates.${a}`) }))]);
	const aggregateModel = computed({
		get: () => draft.value.mapping.aggregate ?? (draft.value.chart === 'kpi' ? '' : 'sum'),
		set: (value: string) => {
			if (value) draft.value.mapping.aggregate = value as WidgetMapping['aggregate'];
			else delete draft.value.mapping.aggregate;
		},
	});
	const isSeries = computed(() => !['kpi', 'table'].includes(draft.value.chart));

	// ---- numbers ----
	const styleOptions = computed(() => NUMBER_STYLES.map(s => ({ value: s, label: t(`boards.editor.styles.${s}`) })));
	const styleModel = computed({
		get: () => draft.value.format?.style ?? 'number',
		set: (style: NumberStyle) => void (draft.value.format = { ...draft.value.format, style, ...(style === 'currency' ? { currency: draft.value.format?.currency ?? 'EUR' } : { currency: undefined }) }),
	});
	const decimalOptions = computed(() => [{ value: '', label: t('boards.editor.decimalsAuto') }, ...[0, 1, 2, 3, 4].map(n => ({ value: String(n), label: String(n) }))]);
	const decimalsModel = computed({
		get: () => (draft.value.format?.decimals === undefined ? '' : String(draft.value.format.decimals)),
		set: (value: string) => {
			const format = { style: draft.value.format?.style ?? 'number', ...draft.value.format };
			if (value === '') delete format.decimals;
			else format.decimals = Number(value);
			draft.value.format = format;
		},
	});
	const currencyModel = computed({
		get: () => draft.value.format?.currency ?? 'EUR',
		set: (value: string) =>
			void (draft.value.format = {
				style: 'currency',
				...draft.value.format,
				currency: value
					.toUpperCase()
					.replace(/[^A-Z]/g, '')
					.slice(0, 3),
			}),
	});

	// ---- save and leave ----
	const problem = computed(() => sourceProblem(draft.value.source));
	const missing = computed(() => {
		if (!result.value) return [];
		const { required } = needsOf(draft.value.chart);
		return required.filter(f => (f === 'y' ? !draft.value.mapping.y?.length : !draft.value.mapping[f as 'x']) && !((f === 'y' || f === 'value') && draft.value.mapping.aggregate === 'count'));
	});
	const submitted = ref<boolean>(false);
	function save(): void {
		submitted.value = true;
		if (problem.value) return;
		const widget = plainCopy(draft.value);
		widget.title = widget.title.trim();
		if (widget.source.kind === 'sql') widget.source.sql = (widget.source.sql ?? '').trim().replace(/;\s*$/, '');
		if (widget.format?.style === 'number' && widget.format.decimals === undefined) delete widget.format;
		if (widget.format && widget.format.style !== 'currency') delete widget.format.currency;
		for (const key of Object.keys(widget.source) as (keyof typeof widget.source)[]) if (widget.source[key] === undefined || widget.source[key] === '') delete widget.source[key];
		if (!timeSeries.value) {
			delete widget.source.range;
			delete widget.source.language;
		}
		emit('save', widget);
	}

	const dirty = computed(() => JSON.stringify(draft.value) !== JSON.stringify(props.initial));
	async function leave(): Promise<void> {
		if (dirty.value) {
			const ok = await confirm({
				title: t('boards.editor.discard.title'),
				message: t('boards.editor.discard.message'),
				confirmLabel: t('boards.editor.discard.confirm'),
				cancelLabel: t('boards.editor.discard.keep'),
				destructive: true,
			});
			if (!ok) return;
		}
		emit('close');
	}
	/** Esc goes back, unless something on top of the page (a list, a menu, a dialog, the completion) takes it. */
	function onKeydown(event: KeyboardEvent): void {
		if (event.key !== 'Escape' || event.defaultPrevented) return;
		if (document.querySelector('[role="listbox"], [role="menu"], [role="dialog"], [role="alertdialog"], .cm-tooltip-autocomplete')) return;
		event.preventDefault();
		void leave();
	}
	onMounted(() => window.addEventListener('keydown', onKeydown));
	onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));

	// ---- preview at the widget's real size (the board's grid at this width) ----
	const stage = ref<HTMLElement | null>(null);
	const { width: stageWidth } = useSize(stage);
	const HEIGHTS = { sm: 132, md: 268, lg: 400 } as const;
	const GAP = 12;
	const previewStyle = computed(() => {
		const width = Math.max(0, stageWidth.value - 48);
		const columns = width >= 900 ? BOARD_COLUMNS : width >= 520 ? 2 : 1;
		const span = Math.min(draft.value.width, columns);
		const cell = (width - (columns - 1) * GAP) / columns;
		return { width: `${Math.max(160, Math.round(span * cell + (span - 1) * GAP))}px`, height: `${HEIGHTS[draft.value.height]}px` };
	});
</script>

<template>
	<div class="dense flex h-full min-h-0 flex-col bg-white">
		<!-- Header: back to the View, the title, and the actions. -->
		<header class="flex h-12 shrink-0 items-center gap-2 border-b border-zinc-200 pr-3 pl-2">
			<button type="button" class="icon-button" :title="t('boards.editor.back')" @click="leave"><ArrowLeft class="size-4" /></button>
			<p class="flex min-w-0 shrink-0 items-center gap-1.5 text-zinc-500">
				<span>{{ t('boards.section') }}</span>
				<span class="text-zinc-300">/</span>
				<button type="button" class="max-w-48 truncate hover:text-zinc-900 hover:underline" @click="leave">{{ board.name }}</button>
				<span class="text-zinc-300">›</span>
			</p>
			<input v-model="draft.title" class="title-input" spellcheck="false" :maxlength="WIDGET_TITLE_MAX" :placeholder="t(isNew ? 'boards.editor.newTitle' : 'boards.widget.untitled')" :aria-label="t('boards.editor.title')" />
			<p v-if="error" class="max-w-80 truncate text-xs text-danger" :title="error">{{ error }}</p>
			<button type="button" class="btn-secondary h-8 shrink-0 px-3" @click="leave">{{ t('boards.cancel') }}</button>
			<button type="button" class="btn-primary h-8 shrink-0 px-3" @click="save">{{ t(isNew ? 'boards.editor.add' : 'boards.editor.save') }}</button>
		</header>

		<div class="flex min-h-0 flex-1">
			<div class="flex min-w-0 flex-1 flex-col">
				<!-- Live preview, drawn exactly as on the board. -->
				<div ref="stage" class="flex h-[44%] min-h-40 shrink-0 items-center justify-center overflow-auto bg-zinc-50 p-6">
					<section class="flex shrink-0 flex-col rounded-xl border border-zinc-200 bg-white px-3 pt-2 pb-3" :style="previewStyle">
						<h3 class="h-7 shrink-0 truncate text-xs leading-7 font-medium text-zinc-800">{{ draft.title || t('boards.widget.untitled') }}</h3>
						<div class="min-h-0 flex-1 pt-1">
							<p v-if="run.status === 'idle'" class="grid h-full place-items-center px-2 text-center text-[11px] text-zinc-400">{{ t('boards.editor.previewHint') }}</p>
							<WidgetBody v-else :widget="draft" :run="run" />
						</div>
					</section>
				</div>

				<!-- The query. -->
				<div class="flex min-h-0 flex-1 flex-col border-t border-zinc-200">
					<div class="flex h-11 shrink-0 items-center gap-2 px-3">
						<div class="segmented" role="radiogroup" :aria-label="t('boards.editor.source')">
							<button type="button" role="radio" :aria-checked="target === 'connection'" @click="target = 'connection'">{{ t('boards.editor.connection') }}</button>
							<button type="button" role="radio" :aria-checked="target === 'variable'" @click="target = 'variable'">{{ t('boards.editor.variable') }}</button>
						</div>
						<div class="w-56 min-w-0">
							<UiSelect v-if="target === 'connection'" v-model="connectionModel" :options="connectionOptions" :label="t('boards.editor.connection')" :placeholder="t('boards.editor.pickConnection')" block searchable />
							<UiSelect v-else-if="variableOptions.length" v-model="variableModel" :options="variableOptions" :label="t('boards.editor.variable')" :placeholder="t('boards.editor.pickVariable')" block />
							<p v-else class="truncate text-xs text-zinc-400">{{ t('boards.editor.noVariables') }}</p>
						</div>
						<div class="segmented" role="radiogroup" :aria-label="t('boards.editor.source')">
							<button v-for="k in SOURCE_KINDS" :key="k" type="button" role="radio" :aria-checked="kind === k" @click="kind = k">{{ kindLabel(k) }}</button>
						</div>
						<span class="ml-auto" />
						<span v-if="status === 'connecting'" class="inline-flex items-center gap-1.5 text-xs text-zinc-400"><LoaderCircle class="size-3.5 animate-spin" />{{ t('boards.editor.connecting') }}</span>
						<span v-else-if="status === 'error'" class="flex min-w-0 items-center gap-1.5 text-xs text-danger">
							<span class="truncate" :title="sessionError">{{ sessionError || t('boards.editor.connectFirst') }}</span>
							<button type="button" class="shrink-0 font-medium underline underline-offset-2" @click="resolved && explorer.connect(resolved.id)">{{ t('boards.widget.connect') }}</button>
						</span>
						<p v-if="submitted && problem" class="truncate text-xs text-danger">{{ problem }}</p>
						<button type="button" class="btn-secondary h-8 shrink-0 px-3 text-xs" :disabled="!canRun" :title="shortcut('Mod-Return')" @click="execute">
							<LoaderCircle v-if="run.status === 'loading'" class="size-3.5 animate-spin" />
							<Play v-else class="size-3.5" />
							{{ t(run.status === 'loading' ? 'boards.editor.running' : 'boards.editor.run') }}
						</button>
					</div>
					<TimeRangeBar v-if="timeSeries && resolved" v-model="tsModel" :engine="resolved.engine" :info="tsInfo" reads />
					<div v-if="kind === 'sql'" class="flex min-h-0 flex-1 flex-col border-t border-zinc-100">
						<div class="min-h-0 flex-1">
							<SqlEditor
								v-model="sql"
								:engine="resolved?.engine ?? 'postgres'"
								:schemas="schemas"
								:columns="completionColumns"
								:default-schema="draft.source.schema"
								:connection-id="timeSeries ? resolved?.id : undefined"
								:ts-language="timeSeries ? draft.source.language : undefined"
								:placeholder="
									t(
										timeSeries
											? dialectOf(resolved!.engine) === 'prometheus'
												? 'query.placeholderPromql'
												: dialectOf(resolved!.engine) === 'loki'
													? 'timeseries.placeholderLogql'
													: 'query.placeholderInflux'
											: 'boards.editor.sqlPlaceholder',
									)
								"
								@run="execute"
							/>
						</div>
						<p class="shrink-0 truncate border-t border-zinc-100 px-3 py-1.5 text-[11px] text-zinc-400">
							{{ t('boards.editor.readOnlyHint') }}
							<template v-if="valueParams.length">
								· <span class="font-mono" data-selectable>{{ t('params.variables.use', { params: valueParams.join(', ') }) }}</span>
							</template>
						</p>
					</div>
					<div v-else class="border-t border-zinc-100 px-3 py-3">
						<template v-if="kind === 'view'">
							<div v-if="viewOptions.length" class="w-80"><UiSelect v-model="viewModel" :options="viewOptions" :label="t('boards.editor.virtualView')" :placeholder="t('boards.editor.virtualView')" block searchable /></div>
							<p v-else class="text-xs text-zinc-400">{{ t('boards.editor.noVirtualViews') }}</p>
						</template>
						<template v-else>
							<p v-if="status !== 'connected'" class="text-xs text-zinc-400">{{ t('boards.editor.tablesNeedConnection') }}</p>
							<p v-else-if="tables.loading" class="inline-flex items-center gap-1.5 text-xs text-zinc-400"><LoaderCircle class="size-3.5 animate-spin" />{{ t('boards.editor.loadingTables') }}</p>
							<p v-else-if="tables.error" class="flex items-center gap-2 text-xs text-danger">
								<span>{{ t('boards.editor.tablesFailed', { error: tables.error }) }}</span>
								<button type="button" class="inline-flex items-center gap-1 font-medium underline underline-offset-2" @click="loadTables"><RefreshCw class="size-3" />{{ t('boards.editor.retry') }}</button>
							</p>
							<p v-else-if="!tableOptions.length" class="text-xs text-zinc-400">{{ t('boards.editor.noTables') }}</p>
							<div v-else class="w-80"><UiSelect v-model="tableModel" :options="tableOptions" :label="t('boards.editor.table')" :placeholder="t('boards.editor.table')" block searchable /></div>
						</template>
					</div>
				</div>
			</div>

			<!-- Chart settings: only what the chosen chart uses. -->
			<aside class="w-[300px] shrink-0 overflow-y-auto border-l border-zinc-200 px-4 py-3">
				<section class="group-block">
					<h4>{{ t('boards.editor.chart') }}</h4>
					<div class="flex gap-1">
						<button
							v-for="chart in CHART_KINDS"
							:key="chart"
							type="button"
							class="chart-choice"
							:aria-pressed="draft.chart === chart"
							:title="t(`boards.charts.${chart}`)"
							:aria-label="t(`boards.charts.${chart}`)"
							@click="setChart(chart)"
						>
							<component :is="CHART_ICONS[chart]" class="size-4" />
						</button>
					</div>
					<p class="mt-1.5 text-[11px] text-zinc-500">{{ t(`boards.charts.${draft.chart}`) }}</p>
				</section>

				<section class="group-block">
					<h4>{{ t('boards.editor.fields') }}</h4>
					<p v-if="!result" class="text-[11px] text-zinc-400">{{ t('boards.editor.fieldsHint') }}</p>
					<template v-else-if="draft.chart === 'kpi'">
						<label class="row"
							><span>{{ t('boards.fields.value') }}</span
							><UiSelect v-model="valueModel" :options="optional" :label="t('boards.fields.value')" block
						/></label>
						<label class="row"
							><span>{{ t('boards.fields.compare') }}</span
							><UiSelect v-model="compareModel" :options="optional" :label="t('boards.fields.compare')" block
						/></label>
					</template>
					<template v-else-if="isSeries">
						<label class="row"
							><span>{{ t('boards.fields.x') }}</span
							><UiSelect v-model="xModel" :options="optional" :label="t('boards.fields.x')" block
						/></label>
						<label class="row"
							><span>{{ t('boards.fields.series') }}</span
							><UiSelect v-model="seriesModel" :options="optional" :label="t('boards.fields.series')" block
						/></label>
						<div class="row">
							<span>{{ t('boards.fields.y') }}</span>
							<div class="flex flex-wrap gap-1">
								<button v-for="column in numericColumns" :key="column" type="button" class="chip" :aria-pressed="draft.mapping.y?.includes(column) ?? false" @click="toggleList('y', column)">{{ column }}</button>
							</div>
						</div>
					</template>
					<div v-else class="row">
						<span>{{ t('boards.fields.columns') }}</span>
						<div class="flex flex-wrap gap-1">
							<button v-for="column in result.columns" :key="column" type="button" class="chip" :aria-pressed="draft.mapping.columns?.includes(column) ?? false" @click="toggleList('columns', column)">
								<span v-if="draft.mapping.columns?.includes(column)" class="opacity-60 tabular-nums">{{ draft.mapping.columns.indexOf(column) + 1 }}</span>{{ column }}
							</button>
						</div>
						<p class="mt-1 text-[11px] text-zinc-400">{{ t('boards.editor.columnsHint') }}</p>
					</div>
					<label v-if="result && draft.chart !== 'table'" class="row"
						><span>{{ t('boards.editor.aggregate') }}</span
						><UiSelect v-model="aggregateModel" :options="aggregateOptions" :label="t('boards.editor.aggregate')" block
					/></label>
					<p v-for="f in missing" :key="f" class="text-[11px] text-danger">{{ t('boards.issues.required', { field: t(`boards.fields.${f}`) }) }}</p>
				</section>

				<section v-if="draft.chart !== 'table'" class="group-block">
					<h4>{{ t('boards.editor.format') }}</h4>
					<label class="row"
						><span>{{ t('boards.editor.numberStyle') }}</span
						><UiSelect v-model="styleModel" :options="styleOptions" :label="t('boards.editor.format')" block
					/></label>
					<div class="flex gap-2">
						<label class="row flex-1"
							><span>{{ t('boards.editor.decimals') }}</span
							><UiSelect v-model="decimalsModel" :options="decimalOptions" :label="t('boards.editor.decimals')" block
						/></label>
						<label v-if="styleModel === 'currency'" class="row w-20"
							><span>{{ t('boards.editor.currency') }}</span
							><input v-model="currencyModel" class="text-input font-mono uppercase" maxlength="3" spellcheck="false"
						/></label>
					</div>
				</section>

				<section class="group-block">
					<h4>{{ t('boards.editor.size') }}</h4>
					<div class="row">
						<span>{{ t('boards.editor.width') }}</span>
						<div class="segmented w-full">
							<button v-for="n in BOARD_COLUMNS" :key="n" type="button" role="radio" class="flex-1" :aria-checked="draft.width === n" :title="t('boards.widget.widthN', { n, of: BOARD_COLUMNS })" @click="draft.width = n">{{ n }}</button>
						</div>
					</div>
					<div class="row">
						<span>{{ t('boards.editor.height') }}</span>
						<div class="segmented w-full">
							<button v-for="h in WIDGET_HEIGHTS" :key="h" type="button" role="radio" class="flex-1" :aria-checked="draft.height === h" @click="draft.height = h">{{ t(`boards.heights.${h}`) }}</button>
						</div>
					</div>
				</section>
			</aside>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	/* One control height for the whole page. */
	.dense :deep(button[aria-haspopup='listbox']) {
		@apply h-8 text-xs;
	}
	.icon-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900;
	}
	.title-input {
		@apply h-8 min-w-0 flex-1 rounded-md bg-transparent px-1.5 font-medium text-zinc-900 outline-none placeholder:font-normal placeholder:text-zinc-400 hover:bg-zinc-100 focus:bg-zinc-100;
	}
	.text-input {
		@apply h-8 w-full rounded-lg border border-zinc-200 bg-white px-2.5 text-xs outline-none focus:border-zinc-500;
	}
	.segmented {
		@apply inline-flex h-8 shrink-0 gap-0.5 rounded-lg bg-zinc-100 p-0.5;
	}
	.segmented > button {
		@apply rounded-md px-2.5 text-xs font-medium text-zinc-500 transition-colors hover:text-zinc-900;
	}
	.segmented > button[aria-checked='true'] {
		@apply bg-white text-zinc-900 shadow-xs;
	}
	.group-block {
		@apply flex flex-col gap-2.5 border-b border-zinc-100 py-3 first:pt-0 last:border-b-0;
	}
	.group-block > h4 {
		@apply text-xs font-medium text-zinc-900;
	}
	.row {
		@apply flex flex-col gap-1;
	}
	.row > span:first-child {
		@apply text-[11px] text-zinc-500;
	}
	.chart-choice {
		@apply grid size-8 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900;
	}
	.chart-choice[aria-pressed='true'] {
		@apply bg-zinc-900 text-white hover:bg-zinc-900 hover:text-white;
	}
	.chip {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2 font-mono text-[11px] text-zinc-600 transition-colors hover:border-zinc-300;
	}
	.chip[aria-pressed='true'] {
		@apply border-zinc-900 bg-zinc-900 text-white;
	}
</style>
