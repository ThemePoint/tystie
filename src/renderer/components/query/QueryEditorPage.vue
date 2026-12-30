<script setup lang="ts">
	import { inferIdentSpecs } from '../../../shared/paramSpecs';
	import { computed, onBeforeUnmount, ref, watch } from 'vue';
	import { dialectOf, isSqlPlatform, isTimeSeries } from '../../../shared/platforms';
	import { isVectorEngine } from '../../../shared/vectorRequests';
	import TimeRangeBar from './TimeRangeBar.vue';
	import { runTimeSeries, saveTsSettings, tsSettings, useTimeSeriesInfo, type TsSettings } from './timeSeriesConsole';
	import { useI18n } from 'vue-i18n';
	import { BookPlus, ChevronDown, FileCode, FileText, Gauge, History, ListChecks, Play, Save, Sparkle, Square, SquareTerminal, TextCursor, TextSelect, WandSparkles } from 'lucide-vue-next';
	import { splitStatements, statementAt, statementLimit } from '../../../shared/sqlStatements';
	import { useCopilot } from '../../composables/useCopilot';
	import { explainPrompt } from './explainPrompt';
	import ResultViewToggle from './ResultViewToggle.vue';
	import { useView } from '../../composables/useView';
	import type { ColumnCatalog, Connection, QueryConsole, QueryFile } from '../../../shared/ipc';
	import type { QueryParams } from '../../../shared/sqlParams';
	import SqlEditor from './SqlEditor.vue';
	import ConsoleResults from './ConsoleResults.vue';
	import ResultCompare from './ResultCompare.vue';
	import ResultFooter from '../data/ResultFooter.vue';
	import { useGridActions } from '../data/useResultExport';
	import StatusDot from '../ui/StatusDot.vue';
	import { COMPARE_TAB, OUTPUT_TAB, useStatementRunner, type RunScope } from './useStatementRunner';
	import ResultTabs from './ResultTabs.vue';
	import OutputLog from './OutputLog.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { schemaSwitchable } from './consoleSchema';
	import HistoryPanel from './HistoryPanel.vue';
	import ParamsBar from './ParamsBar.vue';
	import TransactionBar from './TransactionBar.vue';
	import { refreshHeld, useHeldTransactions } from '../../composables/useHeldTransactions';
	import PlanView from './PlanView.vue';
	import { useContextMenu } from '../../composables/useContextMenu';
	import { useColumnCache } from './columnCache';
	import { useExplorer } from '../../composables/useExplorer';
	import { useQueryDocs } from '../../composables/useQueryDocs';
	import { useQueryBook } from '../../composables/useQueryBook';
	import { shortcut } from '../../keys';

	const props = defineProps<{ connection: Connection; queryConsole?: QueryConsole | null; file?: QueryFile | null }>();
	const columnCache = useColumnCache();
	const { t } = useI18n();
	const { statusOf, connect, selectConnection, schemas } = useExplorer();
	const docs = useQueryDocs();
	const status = computed(() => statusOf(props.connection.id));
	const live = computed(() => status.value === 'connected');

	// Opening a console or file connects, as opening a table does.
	if (status.value === 'disconnected' || status.value === 'error') void connect(props.connection.id);

	const selectionSize = ref<{ rows: number; cols: number } | null>(null);
	const fileLoadError = ref<string>('');
	watch(
		() => props.file?.id,
		id => {
			fileLoadError.value = '';
			if (id) docs.ensureFile(id).catch((err: Error) => (fileLoadError.value = err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')));
		},
		{ immediate: true },
	);

	const text = computed<string>({
		get: () => (props.queryConsole ? props.queryConsole.sql : props.file ? (docs.buffers.get(props.file.id)?.content ?? '') : ''),
		set: value => {
			if (props.queryConsole) docs.editConsole(props.queryConsole.id, value);
			else if (props.file) docs.editFile(props.file.id, value);
		},
	});
	const ready = computed(() => !!props.queryConsole || (!!props.file && docs.buffers.has(props.file.id)));
	const dirty = computed(() => !!props.file && docs.isDirty(props.file.id));
	const completionSchemas = computed(() => schemas.get(props.connection.id) ?? []);
	// Column names for completion, loaded once the connection is live (cached per connection for the session).
	const completionColumns = ref<Record<string, Record<string, string[]>>>({});
	const namesOf = (catalog: ColumnCatalog): Record<string, Record<string, string[]>> =>
		Object.fromEntries(Object.entries(catalog).map(([schema, tables]) => [schema, Object.fromEntries(Object.entries(tables).map(([table, cols]) => [table, cols.map(c => c[0])]))]));
	watch(
		() => [props.connection.id, status.value] as const,
		async ([id, state]) => {
			if (state !== 'connected') return;
			const cached = columnCache.get(id);
			if (cached) return void (completionColumns.value = cached);
			try {
				const names = namesOf(await window.api.connections.columnCatalog(id));
				// An empty catalog is not kept: the next connect asks again.
				if (Object.keys(names).length) columnCache.set(id, names);
				if (id === props.connection.id) completionColumns.value = names;
			} catch {
				// Completion then offers tables only.
			}
		},
		{ immediate: true },
	);

	// ---- running: the selection (all its statements) or the statement at the cursor ----
	/** Schema the console runs in (search_path, USE, …); unset: the connection's default. */
	const consoleSchema = computed(() => props.queryConsole?.schema);
	// `:name` parameters ask for their values under the editor; the last ones are kept per console or file.
	/** Same as the tab's key: a transaction held for this console (protected environments) is found again after ⌘R. */
	/** Footer element the console result's edit state and actions go into. */
	const editToolsId = computed(() => `console-edit-tools-${(props.queryConsole?.id ?? props.file?.id ?? props.connection.id).replace(/[^\w-]/g, '')}`);
	const transactionKey = computed(() => (props.queryConsole ? `console:${props.queryConsole.id}` : props.file ? `file:${props.file.id}` : undefined));
	// ---- InfluxDB and Prometheus: language, bucket and time range above the editor, kept per console ----
	const timeSeries = isTimeSeries(props.connection.engine);
	const tsKey = computed(() => props.queryConsole?.id ?? props.file?.id ?? props.connection.id);
	const tsInfo = useTimeSeriesInfo(
		() => props.connection.id,
		() => live.value && timeSeries,
	);
	const tsModel = computed<TsSettings>({
		get: () => tsSettings(tsKey.value),
		set: value => saveTsSettings(tsKey.value, value),
	});
	const runner = useStatementRunner(() => props.connection, {
		schema: () => consoleSchema.value,
		outputTab: true,
		// Time-series queries have no `:name` parameters (PromQL and Flux use colons of their own).
		...(timeSeries ? { run: (sql: string, maxRows?: number) => runTimeSeries(props.connection.id, props.connection.engine, sql, tsModel.value, tsInfo.value, maxRows) } : { paramsKey: () => props.queryConsole?.id ?? props.file?.id }),
		transactionKey: () => transactionKey.value,
		// Typed parameters copied from the snippet the console was opened from, plus names the text puts
		// where SQL wants a table or schema (`from :table`): those are picked from the catalog, not bound.
		specs: () => [...(props.queryConsole?.params ?? []), ...inferIdentSpecs(text.value, props.connection.engine, props.queryConsole?.params)],
	});
	const { held } = useHeldTransactions();
	const heldTransaction = computed(() => (transactionKey.value ? held.get(transactionKey.value) : undefined));
	void refreshHeld();
	const paramsBar = ref<InstanceType<typeof ParamsBar> | null>(null);
	const pendingRun = computed(() => runner.pending.value);
	function closeParams(): void {
		runner.dismiss();
		editor.value?.focus();
	}
	const grid = ref<InstanceType<typeof ConsoleResults> | null>(null);
	const actions = useGridActions({
		connection: () => props.connection,
		result: () => runner.result.value,
		grid: () => grid.value,
		name: () => props.queryConsole?.name ?? props.file?.name.replace(/\.sql$/i, '') ?? 'result',
		sql: () => runner.active.value?.sql,
		schema: () => consoleSchema.value,
		params: () => runner.active.value?.params,
	});
	const { result, error, loading, cancelling, canLoadMore, outcomes, activeIndex, historyVersion } = runner;
	const outputEntries = runner.output.entries;
	const showOutput = computed(() => activeIndex.value === OUTPUT_TAB);

	// ---- Output tab: its badge counts the statements logged since it was last shown ----
	const seen = ref<number>(0);
	watch(
		[showOutput, () => outputEntries.value.length],
		() => {
			if (showOutput.value) seen.value = outputEntries.value.length;
		},
		{ immediate: true },
	);
	const unseenEntries = computed(() => outputEntries.value.slice(Math.min(seen.value, outputEntries.value.length)));
	const unseen = computed(() => unseenEntries.value.filter(e => e.kind === 'ok' || e.kind === 'error').length);
	const unseenErrors = computed(() => unseenEntries.value.filter(e => e.kind === 'error').length);
	function clearOutput(): void {
		runner.output.clear();
		seen.value = 0;
	}

	// ---- schema of the console, changed in the toolbar ----
	const schemaOptions = computed(() => {
		const names = completionSchemas.value.map(s => s.name);
		if (consoleSchema.value && !names.includes(consoleSchema.value)) names.unshift(consoleSchema.value);
		return [{ value: '', label: t('query.schemaDefault') }, ...names.map(name => ({ value: name, label: name }))];
	});
	const schemaModel = computed<string>({
		get: () => consoleSchema.value ?? '',
		set: value => {
			if (props.queryConsole) void docs.setConsoleSchema(props.queryConsole.id, value || undefined);
		},
	});
	// Cypher consoles pick their database the same way (Neo4j runs the statements there).
	const showSchemaPicker = computed(
		() =>
			!!props.queryConsole &&
			((isSqlPlatform(props.connection.engine) && dialectOf(props.connection.engine) !== 'opensearch' && dialectOf(props.connection.engine) !== 'rest') ||
				dialectOf(props.connection.engine) === 'cypher' ||
				props.connection.engine === 'milvus' ||
				props.connection.engine === 'chroma') &&
			(!!consoleSchema.value || completionSchemas.value.length > 1),
	);
	const schemaTitle = computed(() => (schemaSwitchable(props.connection.engine) ? t('query.schemaHint') : t('query.schemaCompletionOnly')));
	/** Format and EXPLAIN exist for SQL only (MongoDB's console speaks mongosh). */
	const sqlConsole = computed(() => isSqlPlatform(props.connection.engine));
	const placeholderKey = computed(() =>
		isVectorEngine(props.connection.engine)
			? `vector.placeholder.${props.connection.engine}`
			: dialectOf(props.connection.engine) === 'mongodb'
				? 'query.placeholderMongodb'
				: dialectOf(props.connection.engine) === 'cosmos'
					? 'docStores.cosmosPlaceholder'
					: dialectOf(props.connection.engine) === 'firestore'
						? 'docStores.firestorePlaceholder'
						: dialectOf(props.connection.engine) === 'redis'
							? 'query.placeholderRedis'
							: dialectOf(props.connection.engine) === 'kvstore'
								? 'kvstore.consolePlaceholder'
								: dialectOf(props.connection.engine) === 'opensearch'
									? 'query.placeholderSearch'
									: dialectOf(props.connection.engine) === 'rest'
										? `searchPlatforms.placeholder.${props.connection.engine}`
										: dialectOf(props.connection.engine) === 'cypher'
											? 'graph.consolePlaceholder'
											: dialectOf(props.connection.engine) === 'influxdb'
												? 'query.placeholderInflux'
												: dialectOf(props.connection.engine) === 'prometheus'
													? 'query.placeholderPromql'
													: dialectOf(props.connection.engine) === 'loki'
														? 'timeseries.placeholderLogql'
														: 'query.placeholder',
	);
	const plan = computed(() => runner.active.value?.plan ?? null);
	const showHistory = ref<boolean>(false);
	const { showContextMenu } = useContextMenu();
	/** EXPLAIN for the selection's first statement or the one at the cursor; ANALYZE runs it. */
	async function explainMenu(event: MouseEvent): Promise<void> {
		const choice = await showContextMenu(event, [
			{ id: 'plan', label: t('plan.explain') },
			{ id: 'analyze', label: t('plan.analyze'), enabled: dialectOf(props.connection.engine) !== 'sqlite' },
		]);
		if (!choice || !live.value) return;
		const range = editor.value?.selection();
		const selected = !!range && range.from !== range.to;
		await runner.explain(selected ? text.value.slice(range.from, range.to) : text.value, selected, range?.head ?? text.value.length, choice === 'analyze');
	}
	// ---- the copilot explains the statement at the cursor (or the selection), or why a run failed ----
	const copilot = useCopilot();
	const docName = computed(() => props.queryConsole?.name ?? props.file?.name ?? '');
	function explainWithCopilot(source: string, cursor: number, selected: boolean): void {
		const sql = selected ? source : (statementAt(source, props.connection.engine, cursor)?.text ?? '');
		if (!sql.trim()) return;
		copilot.ask(explainPrompt({ connection: props.connection, consoleName: docName.value, schema: consoleSchema.value, sql }));
	}
	function explainButton(): void {
		const range = editor.value?.selection();
		const selected = !!range && range.from !== range.to;
		explainWithCopilot(selected ? text.value.slice(range.from, range.to) : text.value, range?.head ?? text.value.length, selected);
	}
	function explainError(sql: string | undefined = runner.active.value?.sql, message: string = error.value): void {
		if (sql && message) copilot.ask(explainPrompt({ connection: props.connection, consoleName: docName.value, schema: consoleSchema.value, sql, error: message }));
	}
	/** ⌘↩ while the parameter form is open runs with the values typed there. */
	/** Values typed into an open form (⌘↩ while it is shown): the first set, then any further ones. */
	const runValues = (): [QueryParams?, QueryParams[]?] => {
		const sets = pendingRun.value?.kind === 'run' ? paramsBar.value?.sets() : undefined;
		return sets ? [sets[0], sets.slice(1)] : [];
	};
	const execute = (source: string, scope: RunScope, cursor: number): Promise<void> => (live.value ? runner.execute(source, scope, cursor, ...runValues()) : Promise.resolve());
	const editor = ref<InstanceType<typeof SqlEditor> | null>(null);

	// ---- Query Book: add the selection (else the text), run a console made by an entry's "Run", insert from the palette ----
	const queryBook = useQueryBook();
	function addToBook(source?: string): void {
		const range = editor.value?.selection();
		const sql = source ?? (range && range.from !== range.to ? text.value.slice(range.from, range.to) : text.value);
		if (sql.trim()) void queryBook.create(sql, props.connection.engine);
	}
	const tabKey = computed(() => (props.queryConsole ? `console:${props.queryConsole.id}` : props.file ? `file:${props.file.id}` : ''));
	watch(
		tabKey,
		(key, old) => {
			if (old) queryBook.editorTargets.delete(old);
			if (key) queryBook.editorTargets.set(key, sql => editor.value?.insert(sql));
		},
		{ immediate: true },
	);
	onBeforeUnmount(() => queryBook.editorTargets.delete(tabKey.value));
	watch(
		[live, ready, status, () => !!props.queryConsole && queryBook.hasRunRequest(props.queryConsole.id)],
		([isLive, isReady, state]) => {
			if (!props.queryConsole) return;
			// A connection that fails drops the request: it does not run later by surprise.
			if (state === 'error') queryBook.takeRunRequest(props.queryConsole.id);
			else if (isLive && isReady && queryBook.takeRunRequest(props.queryConsole.id)) void execute(text.value, 'all', 0);
		},
		{ immediate: true },
	);
	/** The button runs like ⌘↩: the selection, else the statement at the cursor (marked in the editor). */
	const runButton = (): void => {
		const range = editor.value?.selection();
		if (range && range.from !== range.to) void execute(text.value.slice(range.from, range.to), 'selection', range.from);
		else void execute(text.value, 'cursor', range?.head ?? text.value.length);
	};
	/** The arrow next to it: what to run, named with its shortcut (no mode: each choice runs once). */
	async function runMenu(event: MouseEvent): Promise<void> {
		const range = editor.value?.selection();
		const selected = !!range && range.from !== range.to;
		const choice = await showContextMenu(event, [
			{ id: 'cursor', label: t('query.runScope.cursor'), icon: TextCursor, detail: shortcut('Mod-Enter'), enabled: !selected },
			{ id: 'selection', label: t('query.runScope.selection'), icon: TextSelect, detail: shortcut('Mod-Enter'), enabled: selected },
			{ id: 'all', label: t('query.runScope.all'), icon: ListChecks, detail: shortcut('Shift-Mod-Enter') },
		]);
		if (choice === 'all') void execute(text.value, 'all', 0);
		else if (choice === 'selection' && range) void execute(text.value.slice(range.from, range.to), 'selection', range.from);
		else if (choice === 'cursor') void execute(text.value, 'cursor', range?.head ?? text.value.length);
	}

	// ---- console name (inline rename) ----
	const renaming = ref<boolean>(false);
	const draftName = ref<string>('');
	function startRename(): void {
		if (!props.queryConsole) return;
		draftName.value = props.queryConsole.name;
		renaming.value = true;
	}
	function finishRename(): void {
		if (props.queryConsole && renaming.value) void docs.renameConsole(props.queryConsole.id, draftName.value);
		renaming.value = false;
	}

	// A virtual view holds exactly one statement.
	const { openVirtualViewDialog } = useView();
	const single = computed(() => {
		const statements = splitStatements(text.value, props.connection.engine);
		return statements.length === 1 ? statements[0].text : null;
	});
	function saveAsVirtual(): void {
		if (single.value) openVirtualViewDialog(props.connection.id, null, { name: props.queryConsole?.name ?? props.file?.name.replace(/\.sql$/i, '') ?? '', sql: single.value });
	}

	async function save(): Promise<void> {
		if (props.file) await docs.saveFile(props.file.id);
		else if (props.queryConsole) await docs.saveAsFile(props.connection.id, props.queryConsole.sql, props.queryConsole.name);
	}

	// ---- editor / result split, dragged by the bar between them ----
	const split = ref<number>(0.45);
	const body = ref<HTMLElement | null>(null);
	let stopDrag: (() => void) | null = null;
	function startDrag(event: PointerEvent): void {
		const box = body.value?.getBoundingClientRect();
		if (!box) return;
		const move = (e: PointerEvent): void => {
			split.value = Math.min(0.85, Math.max(0.15, (e.clientY - box.top) / box.height));
		};
		const up = (): void => stopDrag?.();
		stopDrag = () => {
			window.removeEventListener('pointermove', move);
			window.removeEventListener('pointerup', up);
			stopDrag = null;
		};
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', up);
		event.preventDefault();
	}
	onBeforeUnmount(() => stopDrag?.());
</script>

<template>
	<div class="flex h-full flex-col">
		<div class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 pr-2 pl-3">
			<component :is="file ? FileText : SquareTerminal" class="size-4 shrink-0 text-zinc-400" />
			<p class="flex min-w-0 items-center gap-1.5 text-zinc-500">
				<button type="button" class="truncate hover:text-zinc-900" @click="selectConnection(connection.id)">{{ connection.name }}</button>
				<span class="text-zinc-300">/</span>
				<input
					v-if="renaming"
					v-model="draftName"
					class="h-6 w-48 rounded border border-zinc-300 bg-white px-1.5 font-medium text-zinc-900 outline-none focus:border-zinc-500"
					maxlength="100"
					autofocus
					@keydown.enter.prevent="finishRename"
					@keydown.esc.prevent="renaming = false"
					@blur="finishRename"
				/>
				<button v-else-if="queryConsole" type="button" class="truncate font-medium text-zinc-900" :title="t('query.rename')" @dblclick="startRename">{{ queryConsole.name }}</button>
				<span v-else-if="file" class="truncate font-medium text-zinc-900" :title="file.path">{{ file.name }}</span>
				<span v-if="dirty" class="size-1.5 shrink-0 rounded-full bg-zinc-400" :title="t('query.unsaved')" />
				<template v-if="showSchemaPicker">
					<span class="text-zinc-300">·</span>
					<span class="min-w-0" :title="schemaTitle"><UiSelect v-model="schemaModel" variant="quiet" searchable :options="schemaOptions" :label="t('query.schema')" /></span>
				</template>
			</p>
			<span class="ml-auto" />
			<span v-if="!live" class="flex items-center gap-1.5 pr-1 text-xs text-zinc-500">
				<StatusDot :status="status" />
				<template v-if="status === 'connecting'">{{ t('explorer.connecting') }}</template>
				<button v-else type="button" class="font-medium underline underline-offset-2 hover:text-zinc-900" @click="connect(connection.id)">{{ t('explorer.connect') }}</button>
			</span>
			<button type="button" class="tool" :title="file ? t('query.save') : t('query.saveAsFile')" :disabled="!!file && !dirty" @click="save"><Save class="size-4" /></button>
			<button type="button" class="tool" :disabled="!single" :title="single ? t('explorer.tree.saveAsVirtual') : t('query.virtualNeedsOne')" @click="saveAsVirtual"><FileCode class="size-4" /></button>
			<button type="button" class="tool" :disabled="!ready || !text.trim()" :title="t('queryBook.addHint')" :aria-label="t('queryBook.add')" @click="addToBook()"><BookPlus class="size-4" /></button>
			<button v-if="sqlConsole" type="button" class="tool" :disabled="!ready" :title="t('query.format')" @click="editor?.format()"><WandSparkles class="size-4" /></button>
			<button type="button" class="tool" :class="showHistory ? 'bg-zinc-100 text-zinc-900' : ''" :title="t('history.title')" @click="showHistory = !showHistory"><History class="size-4" /></button>
			<button v-if="sqlConsole" type="button" class="tool" :disabled="!ready || !text.trim()" :title="t('queryTools.explain.hint')" :aria-label="t('queryTools.explain.action')" data-testid="explain-copilot" @click="explainButton"
				><Sparkle class="size-4"
			/></button>
			<button v-if="sqlConsole && dialectOf(connection.engine) !== 'opensearch' && dialectOf(connection.engine) !== 'rest'" type="button" class="tool" :disabled="!live || loading || !ready" :title="t('plan.explain')" @click="explainMenu"
				><Gauge class="size-4"
			/></button>
			<button v-if="loading" type="button" class="run" :disabled="cancelling" :title="t('query.cancelHint')" @click="runner.cancel"> <Square class="size-3 fill-current" /> {{ t(cancelling ? 'query.cancelling' : 'query.cancel') }} </button>
			<span v-else class="run-split">
				<button type="button" class="run run-main" :disabled="!live || !ready" :title="t('query.runHint')" @click="runButton">
					<Play class="size-3.5" /> {{ t('virtualView.run') }}
					<kbd class="font-sans text-[11px] text-zinc-400">{{ shortcut('Mod-Enter') }}</kbd>
				</button>
				<button type="button" class="run run-more" :disabled="!live || !ready" :title="t('query.runScope.choose')" :aria-label="t('query.runScope.choose')" @click="runMenu"><ChevronDown class="size-3.5" /></button>
			</span>
		</div>

		<TimeRangeBar v-if="timeSeries" v-model="tsModel" :engine="connection.engine" :info="tsInfo" :reads="!!connection.readOnly" />
		<div class="flex min-h-0 flex-1">
			<div ref="body" class="flex min-h-0 min-w-0 flex-1 flex-col">
				<div class="min-h-0" :style="{ flexBasis: `${split * 100}%` }">
					<p v-if="fileLoadError" class="px-3 py-2 text-danger" data-selectable>{{ fileLoadError }}</p>
					<SqlEditor
						v-else-if="ready"
						:key="queryConsole?.id ?? file?.id"
						ref="editor"
						v-model="text"
						:engine="connection.engine"
						:schemas="completionSchemas"
						:columns="completionColumns"
						:default-schema="timeSeries ? tsModel.database || tsInfo?.defaultDatabase : consoleSchema"
						:connection-id="connection.id"
						:ts-language="timeSeries ? tsModel.language : undefined"
						:placeholder="t(placeholderKey)"
						@run="execute"
						@save="save"
						@explain="(source: string, cursor: number, selected: boolean) => sqlConsole && explainWithCopilot(source, cursor, selected)"
						@bookmark="addToBook"
					/>
				</div>
				<ParamsBar v-if="pendingRun" ref="paramsBar" :pending="pendingRun" :connection-id="connection.id" :schemas="completionSchemas" :columns="completionColumns" @cancel="closeParams" />
				<div class="h-1 shrink-0 cursor-row-resize border-t border-zinc-200 bg-zinc-50 hover:bg-zinc-200" @pointerdown="startDrag" />
				<TransactionBar v-if="heldTransaction" :transaction="heldTransaction" :busy="loading" />
				<ResultTabs v-if="outcomes.length || outputEntries.length" v-model="activeIndex" :outcomes="outcomes" output :unseen="unseen" :unseen-errors="unseenErrors" />
				<div class="min-h-0 flex-1 overflow-hidden">
					<OutputLog v-if="showOutput" :entries="outputEntries" :explainable="sqlConsole" @clear="clearOutput" @explain="explainError" />
					<ResultCompare v-else-if="activeIndex === COMPARE_TAB" :outcomes="outcomes" />
					<div v-else-if="error" class="flex items-start gap-3 border-b border-zinc-200 bg-danger-soft px-3 py-2">
						<p class="min-w-0 flex-1 font-mono text-xs whitespace-pre-wrap text-danger" data-selectable>{{ error }}</p>
						<button
							v-if="sqlConsole && runner.active.value?.sql"
							type="button"
							class="flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-zinc-600 hover:bg-white/60 hover:text-zinc-900"
							data-testid="explain-error"
							@click="explainError()"
						>
							<Sparkle class="size-3.5" />{{ t('queryTools.explain.error') }}
						</button>
					</div>
					<PlanView v-else-if="plan" :plan="plan" />
					<ConsoleResults
						v-else-if="result"
						ref="grid"
						:connection="connection"
						:result="result"
						:sql="runner.active.value?.sql"
						:params="runner.active.value?.params"
						:doc-id="queryConsole?.id ?? file?.id ?? connection.id"
						:schema="consoleSchema"
						:name="docName.replace(/\.sql$/i, '')"
						:tools-target="editToolsId"
						:transaction-held="!!heldTransaction"
						@selection-size="size => (selectionSize = size)"
						@cell-menu="actions.cellMenu"
					/>
					<p v-else class="px-3 py-3 text-zinc-400">{{ t('query.empty') }}</p>
				</div>
				<ResultFooter
					:selection="selectionSize"
					:result="error ? null : result"
					:loading="loading"
					:can-load-more="canLoadMore"
					limitable
					:query-limit="runner.active.value?.sql ? statementLimit(runner.active.value.sql) : undefined"
					:can-continue-scan="runner.canContinueScan.value"
					:unbounded="runner.fromCursor.value"
					:streaming="runner.streaming.value"
					:notice="actions.notice.value"
					exportable
					@more="runner.loadMore"
					@stop="runner.cancel"
					@continue-scan="runner.continueScan"
					@export="actions.exportMenu"
				>
					<template #tools>
						<span :id="editToolsId" class="contents" />
						<ResultViewToggle v-if="result && !error && !plan && result.columns.length" :doc-id="queryConsole?.id ?? file?.id ?? connection.id" :result="result" />
					</template>
				</ResultFooter>
			</div>
			<HistoryPanel v-if="showHistory" :connection-id="connection.id" :refresh-key="historyVersion" @insert="(sql: string) => editor?.insert(sql)" @bookmark="addToBook" @close="showHistory = false" />
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	/* One button with two parts: no gap, square inner corners, a hairline between them. */
	.run-split {
		@apply inline-flex shrink-0;
	}
	.run-split .run-main {
		@apply rounded-r-none pr-2;
	}
	.run-split .run-more {
		@apply rounded-l-none px-1.5;
		box-shadow: inset 1px 0 0 color-mix(in oklab, currentColor 20%, transparent);
	}
	.run {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md whitespace-nowrap bg-zinc-900 px-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-50;
	}
</style>
