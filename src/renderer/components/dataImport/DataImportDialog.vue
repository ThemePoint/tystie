<script setup lang="ts">
	import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check, ChevronRight, FileUp, Info, Lock, TriangleAlert, X } from 'lucide-vue-next';
	import {
		DATE_ORDERS,
		DEFAULT_BATCH_SIZE,
		IMPORT_DELIMITERS,
		IMPORT_ENCODINGS,
		IMPORT_EXTENSIONS,
		IMPORT_FORMATS,
		MAX_BATCH_SIZE,
		VALUE_KINDS,
		autoMatch,
		columnNameFor,
		convertCell,
		designColumnsFor,
		importSupport,
		kindOfType,
		suggestRule,
		type CheckResult,
		type ColumnRule,
		type DateOrder,
		type EmptyAs,
		type FileSample,
		type ImportFile,
		type ImportPlan,
		type ImportProgress,
		type ImportSummary,
		type InvalidExample,
		type ParseSettings,
		type ValueKind,
	} from '../../../shared/dataImport';
	import type { ColumnInfo, TableShape } from '../../../shared/ipc';
	import { dialectOf } from '../../../shared/platforms';
	import type { DesignColumn } from '../../../shared/tableDesign';
	import { isProtected } from '../../composables/useEnvironments';
	import { useExplorer } from '../../composables/useExplorer';
	import { useConfirm } from '../../composables/useConfirm';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import { reloadTable, tableKey } from '../data/tableLinks';
	import { formatBytes, formatCount } from '../../format';
	import EngineBadge from '../ui/EngineBadge.vue';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiCodeView from '../ui/UiCodeView.vue';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import TableDesignDialog from '../explorer/TableDesignDialog.vue';

	/**
	 * Rows from a file into a table: pick the file (main reads it), check how it is read, map its columns
	 * to the table's and say how each is read, choose how to write, run with progress, see what happened.
	 * `table` null: a new table, designed from the file in the structure editor first.
	 */
	const props = defineProps<{ connectionId: string; schema: string; table: string | null; file?: ImportFile }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const { confirm } = useConfirm();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const connection = computed(() => explorer.connections.value.find(c => c.id === props.connectionId));
	const engine = computed(() => connection.value?.engine ?? 'postgres');
	const dialect = computed(() => dialectOf(engine.value));
	const support = computed(() => importSupport(engine.value));
	const documents = computed(() => dialect.value === 'mongodb');
	const readOnly = computed(() => !!connection.value?.readOnly);
	const production = computed(() => isProtected(connection.value));
	const showSchema = computed(() => dialect.value !== 'sqlite' && !!props.schema);
	const creating = props.table === null;
	/** The table rows go to; for a new table set once it is created. */
	const tableName = ref<string>(props.table ?? '');

	type Step = 'file' | 'columns' | 'options' | 'running' | 'summary';
	const step = ref<Step>('file');
	const STEPS: Step[] = ['file', 'columns', 'options'];

	// ---- the file ----
	const file = shallowRef<ImportFile | null>(props.file ?? null);
	const settings = ref<ParseSettings | null>(props.file ? { ...props.file.settings } : null);
	const sample = shallowRef<FileSample | null>(null);
	const sampling = ref<boolean>(false);
	const fileError = ref<string>('');

	function useFile(next: ImportFile): void {
		if (file.value && file.value.token !== next.token) void window.api.dataImport.close(file.value.token);
		file.value = next;
		settings.value = { ...next.settings };
		fileError.value = '';
	}
	async function pickFile(): Promise<void> {
		try {
			const next = await window.api.dataImport.pick();
			if (next) useFile(next);
		} catch (err) {
			fileError.value = cleanError(err);
		}
	}

	let sampleRun = 0;
	let sampleTimer: ReturnType<typeof setTimeout> | undefined;
	watch(
		settings,
		() => {
			clearTimeout(sampleTimer);
			sampleTimer = setTimeout(() => void loadSample(), 150);
		},
		{ deep: true, immediate: true },
	);
	async function loadSample(): Promise<void> {
		const f = file.value;
		const s = settings.value;
		if (!f || !s) return;
		const run = ++sampleRun;
		sampling.value = true;
		try {
			const next = await window.api.dataImport.sample(f.token, { ...s });
			if (run !== sampleRun) return;
			sample.value = next;
			fileError.value = '';
			resetMapping();
		} catch (err) {
			if (run !== sampleRun) return;
			sample.value = null;
			fileError.value = cleanError(err);
		} finally {
			if (run === sampleRun) sampling.value = false;
		}
	}

	const formatOptions = computed(() => IMPORT_FORMATS.map(f => ({ value: f, label: t(`dataImport.formats.${f}`) })));
	const encodingOptions = computed(() => IMPORT_ENCODINGS.map(e => ({ value: e, label: t(`dataImport.encodings.${e}`) })));
	const DELIMITER_KEYS: Record<string, string> = { ',': 'comma', ';': 'semicolon', '\t': 'tab', '|': 'pipe' };
	const delimiterOptions = computed(() => IMPORT_DELIMITERS.map(d => ({ value: d as string, label: t(`dataImport.delimiters.${DELIMITER_KEYS[d]}`) })));
	const quoteOptions = computed(() => [
		{ value: '"', label: t('dataImport.quotes.double') },
		{ value: "'", label: t('dataImport.quotes.single') },
		{ value: 'none', label: t('dataImport.quotes.none') },
	]);
	/** UiSelect needs a non-empty value for "no quotes". */
	const quoteModel = computed<string>({
		get: () => (settings.value?.quote ? settings.value.quote : 'none'),
		set: v => settings.value && (settings.value.quote = v === 'none' ? '' : v),
	});
	const sheetOptions = computed(() => (file.value?.sheets ?? []).map(s => ({ value: s, label: s })));
	const sizeText = computed(() => (file.value ? formatBytes(file.value.size) : ''));
	const rowsText = computed(() => {
		const s = sample.value;
		if (!s) return '';
		return s.complete ? t('dataImport.file.rows', { n: formatCount(s.profiled) }, s.profiled) : t('dataImport.file.moreRows', { n: formatCount(s.profiled) });
	});

	// Files dropped onto the dialog replace the one shown (never reach the connection import behind it).
	const dragOver = ref<boolean>(false);
	const hasFiles = (event: DragEvent): boolean => !!event.dataTransfer?.types.includes('Files');
	function onDrag(event: DragEvent): void {
		if (!hasFiles(event)) return;
		event.preventDefault();
		event.stopPropagation();
		if (step.value !== 'file') return;
		if (event.type === 'dragleave') dragOver.value = (event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null);
		else dragOver.value = true;
		if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
	}
	async function onDrop(event: DragEvent): Promise<void> {
		if (!hasFiles(event)) return;
		event.preventDefault();
		event.stopPropagation();
		dragOver.value = false;
		const dropped = event.dataTransfer?.files[0];
		if (!dropped || step.value !== 'file') return;
		if (!IMPORT_EXTENSIONS.includes(dropped.name.split('.').pop()?.toLowerCase() ?? '')) return showToast(t('dataImport.drop.wrongType'), 'error', 3500);
		try {
			useFile(await window.api.dataImport.open(window.api.connections.pathOf(dropped)));
		} catch (err) {
			fileError.value = cleanError(err);
		}
	}

	// ---- the table ----
	const shape = shallowRef<Omit<TableShape, 'readOnly'> | null>(null);
	const shapeError = ref<string>('');
	async function loadShape(): Promise<void> {
		if (documents.value || !tableName.value) return;
		try {
			const s = await window.api.connections.tableInfo(props.connectionId, props.schema, tableName.value);
			shape.value = s;
			shapeError.value = s.kind === 'view' ? t('dataImport.view') : '';
			resetMapping();
		} catch (err) {
			shapeError.value = cleanError(err);
		}
	}
	void loadShape();
	const columnOf = (name: string): ColumnInfo | undefined => shape.value?.columns.find(c => c.name === name);

	// ---- mapping: one row per file column ----
	interface MapRow extends Omit<ColumnRule, 'target'> {
		/** Empty: skipped. */
		target: string;
	}
	const rows = ref<MapRow[]>([]);
	/** The columns the new table was designed from (names may have been changed in the editor). */
	let usedPreset: { columns: DesignColumn[] } | undefined;
	const trim = ref<boolean>(true);
	const matchedCount = ref<number>(0);
	function resetMapping(): void {
		const s = sample.value;
		if (!s) return;
		const targets: (string | null)[] = documents.value ? s.columns.map(c => c) : shape.value ? autoMatch(s.columns, shape.value.columns) : s.columns.map(() => null);
		// A table just designed from the file: its columns were made from the file's, in the same order.
		const made = usedPreset?.columns ?? [];
		if (shape.value && made.length === s.columns.length)
			targets.forEach((target, i) => {
				const name = made[i].name;
				if (!target && !targets.includes(name) && shape.value?.columns.some(c => c.name === name)) targets[i] = name;
			});
		matchedCount.value = targets.filter(Boolean).length;
		rows.value = s.columns.map((_c, i) => {
			const target = targets[i] ?? '';
			return { ...suggestRule(i, target, s.profiles[i], target ? columnOf(target) : undefined), target };
		});
	}
	/** A new target: the rule follows its type (decimal separator and date order stay as read from the file). */
	function setTarget(row: MapRow, target: string): void {
		row.target = target;
		if (!target || !sample.value) return;
		const next = suggestRule(row.source, target, sample.value.profiles[row.source], columnOf(target));
		row.kind = next.kind;
		row.empty = next.empty;
	}
	const rules = computed<ColumnRule[]>(() => rows.value.filter(r => r.target.trim()).map(r => ({ ...r, target: r.target.trim() })));
	const targetOptions = computed(() => [{ value: '', label: t('dataImport.columns.skip') }, ...(shape.value?.columns ?? []).filter(c => !c.generated).map(c => ({ value: c.name, label: c.name, detail: c.type }))]);
	const kindOptions = computed(() => VALUE_KINDS.map(k => ({ value: k, label: t(`dataImport.kinds.${k}`) })));
	const decimalOptions = computed(() => [
		{ value: '.', label: t('dataImport.decimals.dot') },
		{ value: ',', label: t('dataImport.decimals.comma') },
	]);
	const dateOptions = computed(() => DATE_ORDERS.map(o => ({ value: o, label: t(`dataImport.dateOrders.${o}`) })));
	const emptyOptions = (kind: ValueKind) => (['null', 'default', ...(kind === 'text' ? ['empty'] : [])] as EmptyAs[]).map(e => ({ value: e, label: t(`dataImport.empties.${e}`) }));
	/** Target columns taken by another row. */
	const duplicate = (row: MapRow): boolean => !!row.target && rows.value.some(r => r !== row && r.target === row.target);
	const firstValue = (row: MapRow): string | null => {
		for (const r of sample.value?.rows ?? []) {
			const v = r[row.source];
			if (v !== null && v !== undefined && v.trim() !== '') return v;
		}
		return null;
	};
	/** The first value as it will be written, or why it can not be. */
	function converted(row: MapRow): { text: string; invalid: boolean } | null {
		const raw = firstValue(row);
		if (raw === null || !row.target) return null;
		const out = convertCell(raw, { ...row, target: row.target }, columnOf(row.target), engine.value, trim.value);
		if ('invalid' in out) return { text: t(`dataImport.reason.${out.invalid}`), invalid: true };
		return { text: 'omit' in out ? t('dataImport.empties.default') : (out.value ?? 'NULL'), invalid: false };
	}
	/** Columns that need a value but get none (no default, not mapped). */
	const missingRequired = computed(() => (shape.value?.columns ?? []).filter(c => !c.nullable && !c.hasDefault && !c.generated && !rules.value.some(r => r.target === c.name)).map(c => c.name));
	const mappingValid = computed(() => rules.value.length > 0 && !rows.value.some(duplicate) && !missingRequired.value.length && (documents.value || !!shape.value));

	// ---- check: every row with the rules, in main ----
	const check = shallowRef<CheckResult | null>(null);
	const checking = ref<boolean>(false);
	const checkError = ref<string>('');
	let checkRun = 0;
	let checkTimer: ReturnType<typeof setTimeout> | undefined;
	const checkOf = (row: MapRow): { invalid: number; examples: InvalidExample[] } | undefined => {
		const i = rules.value.findIndex(r => r.source === row.source && r.target === row.target.trim());
		return i >= 0 ? check.value?.columns[i] : undefined;
	};
	const examples = computed(() =>
		(check.value?.columns ?? [])
			.flatMap(c => c.examples)
			.sort((a, b) => a.row - b.row)
			.slice(0, 12),
	);

	// ---- options ----
	const mode = ref<ImportPlan['mode']>('insert');
	const truncate = ref<boolean>(false);
	const transaction = ref<ImportPlan['transaction']>(support.value?.transactions ? 'single' : 'batches');
	const batchSize = ref<number>(DEFAULT_BATCH_SIZE);
	const onError = ref<ImportPlan['onError']>('stop');
	const keyMapped = computed(() => !!shape.value?.primaryKey.length && shape.value.primaryKey.every(k => rules.value.some(r => r.target === k)));
	const upsertReason = computed(() => (!support.value?.upsert ? t('dataImport.options.upsertUnsupported') : !keyMapped.value ? t('dataImport.options.upsertNoKey') : ''));
	watch(upsertReason, reason => reason && (mode.value = 'insert'));
	const typed = ref<string>('');
	const confirmed = computed(() => !production.value || typed.value.trim() === tableName.value);

	const plan = computed<ImportPlan | null>(() =>
		settings.value && tableName.value
			? {
					schema: props.schema,
					table: tableName.value,
					settings: { ...settings.value },
					rules: rules.value,
					mode: mode.value,
					truncate: truncate.value,
					transaction: transaction.value,
					batchSize: Math.min(MAX_BATCH_SIZE, Math.max(1, Math.floor(Number(batchSize.value)) || DEFAULT_BATCH_SIZE)),
					onError: onError.value,
					trim: trim.value,
				}
			: null,
	);
	const plainPlan = (): ImportPlan => JSON.parse(JSON.stringify(plan.value)) as ImportPlan;

	watch(
		[plan, step],
		() => {
			clearTimeout(checkTimer);
			if (step.value !== 'columns' || !file.value || !plan.value || !rules.value.length || rows.value.some(duplicate)) return;
			const run = ++checkRun;
			checking.value = true;
			checkTimer = setTimeout(async () => {
				try {
					const result = await window.api.dataImport.check(props.connectionId, file.value!.token, plainPlan());
					if (run !== checkRun || !result) return;
					check.value = result;
					checkError.value = '';
				} catch (err) {
					if (run !== checkRun) return;
					check.value = null;
					checkError.value = cleanError(err);
				} finally {
					if (run === checkRun) checking.value = false;
				}
			}, 300);
		},
		{ deep: true },
	);

	// ---- preview of the first batch ----
	const preview = shallowRef<{ text: string; rows: number; statements: number } | null>(null);
	const previewError = ref<string>('');
	const previewing = ref<boolean>(false);
	let previewRun = 0;
	let previewTimer: ReturnType<typeof setTimeout> | undefined;
	watch(
		[plan, step],
		() => {
			clearTimeout(previewTimer);
			if (step.value !== 'options' || !file.value || !plan.value) return;
			const run = ++previewRun;
			previewing.value = true;
			previewTimer = setTimeout(async () => {
				try {
					const result = await window.api.dataImport.preview(props.connectionId, file.value!.token, plainPlan());
					if (run !== previewRun) return;
					preview.value = result;
					previewError.value = '';
				} catch (err) {
					if (run !== previewRun) return;
					preview.value = null;
					previewError.value = cleanError(err);
				} finally {
					if (run === previewRun) previewing.value = false;
				}
			}, 250);
		},
		{ deep: true },
	);
	const previewLanguage = computed(() => (documents.value ? 'javascript' : dialect.value === 'clickhouse' ? 'text' : 'sql'));

	// ---- a new table from the file ----
	const designing = ref<boolean>(false);
	const designPreset = computed<{ table: string; columns: DesignColumn[]; primaryKey: string[] } | undefined>(() => {
		const s = sample.value;
		if (!s || !file.value) return undefined;
		const columns = designColumnsFor(engine.value, s.columns, s.profiles);
		const base = file.value.name.replace(/\.[^.]+$/, '');
		const id = columns.find(c => /^id$/i.test(c.name) && /int|number/i.test(c.type));
		return { table: columnNameFor(base, engine.value, 0), columns, primaryKey: id ? [id.name] : [] };
	});
	async function onCreated(name: string): Promise<void> {
		usedPreset = designPreset.value;
		tableName.value = name;
		await loadShape();
		step.value = 'columns';
		showToast(t('dataImport.columns.created', { name }), 'success', 2500);
	}

	// ---- steps ----
	const canNext = computed(() => {
		if (step.value === 'file') return !!sample.value && sample.value.columns.length > 0 && !sampling.value && !fileError.value;
		if (step.value === 'columns') return mappingValid.value && !shapeError.value;
		return false;
	});
	function next(): void {
		if (!canNext.value) return;
		if (step.value === 'file') {
			if (creating && !tableName.value) {
				designing.value = true;
				return;
			}
			step.value = 'columns';
		} else if (step.value === 'columns') step.value = 'options';
	}
	function back(): void {
		if (step.value === 'options') step.value = 'columns';
		else if (step.value === 'columns') step.value = 'file';
	}
	const stepIndex = computed(() => STEPS.indexOf(step.value));

	// ---- run ----
	const jobId = ref<string>('');
	const progress = shallowRef<ImportProgress | null>(null);
	const summary = shallowRef<ImportSummary | null>(null);
	const runError = ref<string>('');
	const stopping = ref<boolean>(false);
	let unsubscribe: (() => void) | null = null;
	const blocked = computed(() => (readOnly.value ? t('dataImport.readOnly') : !support.value ? t('dataImport.unsupported') : shapeError.value));
	const runnable = computed(() => !blocked.value && !!plan.value && mappingValid.value && confirmed.value && !previewError.value);

	async function start(): Promise<void> {
		if (!runnable.value || !file.value || !plan.value) return;
		if (truncate.value) {
			const ok = await confirm({
				title: t('dataImport.confirmTruncate.title', { name: tableName.value }),
				message: t(transaction.value === 'single' && support.value?.transactions ? 'dataImport.confirmTruncate.message' : 'dataImport.confirmTruncate.messageBatches'),
				confirmLabel: t('dataImport.confirmTruncate.confirm'),
				cancelLabel: t('dataImport.cancel'),
				destructive: true,
			});
			if (!ok) return;
		}
		const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
		jobId.value = id;
		progress.value = null;
		summary.value = null;
		runError.value = '';
		stopping.value = false;
		step.value = 'running';
		unsubscribe = window.api.dataImport.onProgress(p => p.jobId === id && (progress.value = p));
		try {
			summary.value = await window.api.dataImport.run(props.connectionId, file.value.token, plainPlan(), id);
		} catch (err) {
			runError.value = cleanError(err);
		} finally {
			unsubscribe?.();
			unsubscribe = null;
			jobId.value = '';
		}
		step.value = 'summary';
		// The table and its counts changed (also after a stop: committed batches stay).
		void explorer.refresh(props.connectionId);
		reloadTable(tableKey(props.connectionId, props.schema, tableName.value));
		const s = summary.value;
		if (s && !s.error && !s.invalid && !s.cancelled) showToast(t('dataImport.summary.toast', { n: formatCount(s.committed), table: tableName.value }, s.committed), 'success', 2500);
	}
	function stop(): void {
		if (!jobId.value) return;
		stopping.value = true;
		void window.api.dataImport.cancel(jobId.value);
	}
	const percent = computed(() => {
		const p = progress.value;
		if (!p || !p.totalBytes) return 0;
		return Math.min(100, Math.round((p.bytes / p.totalBytes) * 100));
	});
	const outcome = computed<'done' | 'cancelled' | 'failed'>(() => (runError.value || summary.value?.error || summary.value?.invalid ? 'failed' : summary.value?.cancelled ? 'cancelled' : 'done'));
	const rolledBack = computed(() => !!summary.value && outcome.value !== 'done' && summary.value.committed === 0 && transaction.value === 'single' && !!support.value?.transactions);
	const exampleText = (e: InvalidExample): string => e.message ?? `${e.column ?? ''}: „${e.value ?? ''}“ ${e.reason ? t(`dataImport.reason.${e.reason}`) : ''}`;
	function openTable(): void {
		explorer.selectTable({ connectionId: props.connectionId, schema: props.schema, table: tableName.value });
		dialog.value?.close();
	}

	onBeforeUnmount(() => {
		clearTimeout(sampleTimer);
		clearTimeout(checkTimer);
		clearTimeout(previewTimer);
		unsubscribe?.();
		if (jobId.value) void window.api.dataImport.cancel(jobId.value);
		if (file.value) void window.api.dataImport.close(file.value.token);
	});

	const title = computed(() => (creating && !tableName.value ? t('dataImport.titleCreate') : t('dataImport.title')));
	const targetLabel = computed(() => `${showSchema.value ? `${props.schema}.` : ''}${tableName.value || t('dataImport.newTable')}`);
	const cell = (v: string | null | undefined): string => (v === null || v === undefined ? '' : v.length > 120 ? `${v.slice(0, 120)}…` : v);
	const durationText = (ms: number): string => t('dataImport.duration', { s: (ms / 1000).toLocaleString(undefined, { maximumFractionDigits: ms < 1000 ? 2 : 1 }) });
	const formatOf = (kind: ValueKind): 'decimal' | 'date' | null => (kind === 'integer' || kind === 'decimal' ? 'decimal' : kind === 'date' || kind === 'datetime' ? 'date' : null);
	const typeHint = (row: MapRow): string => {
		const c = row.target ? columnOf(row.target) : undefined;
		return c ? `${c.type}${c.nullable ? '' : ' not null'}` : '';
	};
	const kindMismatch = (row: MapRow): boolean => {
		const c = row.target ? columnOf(row.target) : undefined;
		return !!c && row.kind !== 'text' && kindOfType(c.type) === 'text' && dialect.value !== 'sqlite';
	};
	const setDecimal = (row: MapRow, v: string): void => void (row.decimal = v === ',' ? ',' : '.');
	const setDateOrder = (row: MapRow, v: string): void => void (row.dateOrder = v as DateOrder);
</script>

<template>
	<UiDialog ref="dialog" bare :title="title" :close-label="t('dataImport.close')" width="max-w-[1180px] h-[min(800px,calc(100vh-48px))]" @close="emit('close')">
		<div class="relative flex min-h-0 flex-1 flex-col" @dragenter="onDrag" @dragover="onDrag" @dragleave="onDrag" @drop="onDrop">
			<!-- ---- header: where the rows go, and the steps ---- -->
			<header class="flex h-14 shrink-0 items-center gap-3 border-b border-zinc-100 pr-3 pl-5">
				<h2 class="shrink-0 text-sm font-medium">{{ title }}</h2>
				<span class="min-w-0 truncate font-mono text-[13px] text-zinc-500" data-selectable>{{ targetLabel }}</span>
				<ol v-if="step !== 'running' && step !== 'summary'" class="ml-4 flex shrink-0 items-center gap-1 text-xs">
					<li v-for="(s, i) in STEPS" :key="s" class="flex items-center gap-1">
						<ChevronRight v-if="i > 0" class="size-3.5 text-zinc-300" />
						<span class="rounded-md px-1.5 py-0.5" :class="i === stepIndex ? 'bg-zinc-100 font-medium text-zinc-900' : i < stepIndex ? 'text-zinc-600' : 'text-zinc-400'">{{ i + 1 }} {{ t(`dataImport.steps.${s}`) }}</span>
					</li>
				</ol>
				<span v-if="connection" class="ml-auto flex min-w-0 items-center gap-2 text-xs text-zinc-500">
					<EngineBadge :engine="connection.engine" />
					<span class="truncate">{{ connection.name }}</span>
				</span>
				<button
					type="button"
					class="grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800"
					:class="connection ? 'ml-2' : 'ml-auto'"
					:title="t('dataImport.close')"
					@click="dialog?.close()"
				>
					<X class="size-4" />
				</button>
			</header>

			<p v-if="blocked && step !== 'summary'" class="mx-5 mt-4 flex shrink-0 gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-600"> <Lock class="mt-px size-3.5 shrink-0" /> {{ blocked }} </p>

			<!-- ---- 1: the file ---- -->
			<div v-if="step === 'file'" class="flex min-h-0 flex-1 flex-col">
				<div v-if="!file" class="grid flex-1 place-items-center p-8">
					<div class="flex w-full max-w-md flex-col items-center gap-3 rounded-2xl border-2 border-dashed px-6 py-12 text-center" :class="dragOver ? 'border-zinc-400 bg-zinc-50' : 'border-zinc-200'">
						<span class="grid size-11 place-items-center rounded-xl bg-zinc-900 text-white"><FileUp class="size-5" /></span>
						<button type="button" class="btn-primary h-8 px-3" autofocus @click="pickFile">{{ t('dataImport.file.choose') }}</button>
						<p class="text-xs text-zinc-500">{{ t('dataImport.file.dropHint') }}</p>
						<p class="text-xs text-zinc-400">{{ t('dataImport.file.formats') }}</p>
						<p v-if="fileError" class="field-error" data-selectable>{{ fileError }}</p>
					</div>
				</div>
				<template v-else-if="settings">
					<div class="flex shrink-0 flex-wrap items-end gap-3 border-b border-zinc-100 px-5 py-3" :class="dragOver ? 'bg-zinc-50' : ''">
						<div class="mr-2 flex min-w-0 flex-col">
							<span class="truncate font-medium" data-selectable>{{ file.name }}</span>
							<span class="text-xs text-zinc-500"
								>{{ sizeText }}<template v-if="rowsText"> · {{ rowsText }}</template></span
							>
						</div>
						<label class="flex flex-col">
							<span class="field-label">{{ t('dataImport.file.format') }}</span>
							<UiSelect v-model="settings.format" :options="formatOptions" :label="t('dataImport.file.format')" />
						</label>
						<label v-if="settings.format !== 'xlsx'" class="flex flex-col">
							<span class="field-label">{{ t('dataImport.file.encoding') }}</span>
							<UiSelect v-model="settings.encoding" :options="encodingOptions" :label="t('dataImport.file.encoding')" />
						</label>
						<template v-if="settings.format === 'csv'">
							<label class="flex flex-col">
								<span class="field-label">{{ t('dataImport.file.delimiter') }}</span>
								<UiSelect v-model="settings.delimiter" :options="delimiterOptions" :label="t('dataImport.file.delimiter')" />
							</label>
							<label class="flex flex-col">
								<span class="field-label">{{ t('dataImport.file.quote') }}</span>
								<UiSelect v-model="quoteModel" :options="quoteOptions" :label="t('dataImport.file.quote')" />
							</label>
						</template>
						<label v-if="settings.format === 'xlsx' && sheetOptions.length > 1" class="flex flex-col">
							<span class="field-label">{{ t('dataImport.file.sheet') }}</span>
							<UiSelect v-model="settings.sheet" :options="sheetOptions" :label="t('dataImport.file.sheet')" />
						</label>
						<label v-if="settings.format !== 'ndjson'" class="flex h-8 items-center gap-2 text-xs text-zinc-700"> <UiCheckbox v-model="settings.header" :label="t('dataImport.file.header')" />{{ t('dataImport.file.header') }} </label>
						<button type="button" class="btn-secondary ml-auto h-8 px-3 text-xs" @click="pickFile">{{ t('dataImport.file.other') }}</button>
					</div>
					<p v-if="fileError" class="mx-5 mt-3 flex gap-2 text-xs text-danger" data-selectable><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ fileError }}</p>
					<div v-else-if="sample" class="min-h-0 flex-1 overflow-auto" :class="sampling ? 'opacity-60' : ''">
						<p v-if="!sample.columns.length" class="p-8 text-center text-xs text-zinc-400">{{ t('dataImport.file.noColumns') }}</p>
						<p v-else-if="!sample.rows.length" class="p-8 text-center text-xs text-zinc-400">{{ t('dataImport.file.empty') }}</p>
						<table v-else class="w-max min-w-full border-separate border-spacing-0 font-mono text-xs" data-selectable>
							<thead class="sticky top-0 z-10 bg-zinc-50">
								<tr>
									<th class="sticky left-0 z-10 w-12 border-r border-b border-zinc-200 bg-zinc-50 px-2 py-1.5 text-right font-normal text-zinc-400">#</th>
									<th v-for="(c, i) in sample.columns" :key="i" class="max-w-64 truncate border-b border-zinc-200 px-3 py-1.5 text-left font-medium text-zinc-700">{{ c }}</th>
								</tr>
							</thead>
							<tbody>
								<tr v-for="(r, ri) in sample.rows" :key="ri" class="hover:bg-zinc-50/60">
									<td class="sticky left-0 border-r border-b border-zinc-100 bg-white px-2 py-1 text-right text-zinc-400 tabular-nums">{{ ri + 1 }}</td>
									<td v-for="(_c, ci) in sample.columns" :key="ci" class="max-w-64 truncate border-b border-zinc-100 px-3 py-1 whitespace-pre text-zinc-800" :title="r[ci] ?? ''">
										<span v-if="r[ci] === null" class="text-zinc-300">NULL</span>{{ cell(r[ci]) }}
									</td>
								</tr>
							</tbody>
						</table>
					</div>
					<p v-else class="p-8 text-center text-xs text-zinc-400">{{ t('dataImport.file.reading') }}</p>
				</template>
			</div>

			<!-- ---- 2: columns ---- -->
			<div v-else-if="step === 'columns'" class="flex min-h-0 flex-1 flex-col">
				<div class="flex shrink-0 items-center gap-4 border-b border-zinc-100 px-5 py-2.5 text-xs text-zinc-600">
					<span v-if="!documents && sample">{{ t('dataImport.columns.matched', { n: matchedCount, total: sample.columns.length }) }}</span>
					<label class="flex items-center gap-2"><UiCheckbox v-model="trim" :label="t('dataImport.columns.trim')" />{{ t('dataImport.columns.trim') }}</label>
					<span class="ml-auto flex items-center gap-2" :class="checkError ? 'text-danger' : ''">
						<template v-if="checking">{{ t('dataImport.columns.checking') }}</template>
						<template v-else-if="checkError">{{ checkError }}</template>
						<template v-else-if="check">
							{{ t('dataImport.columns.checked', { n: formatCount(check.rows) }, check.rows) }} ·
							<span v-if="check.invalidRows" class="text-danger">{{ t('dataImport.columns.invalidRows', { n: formatCount(check.invalidRows) }, check.invalidRows) }}</span>
							<span v-else class="text-emerald-700">{{ t('dataImport.columns.allValid') }}</span>
						</template>
					</span>
				</div>
				<div class="min-h-0 flex-1 overflow-auto px-5 pt-3 pb-5">
					<div class="overflow-hidden rounded-lg border border-zinc-200" role="table" :aria-label="t('dataImport.steps.columns')">
						<div class="map-grid h-7 border-b border-zinc-200 bg-zinc-50 text-[11px] text-zinc-500" role="row">
							<span class="px-3" role="columnheader">{{ t('dataImport.columns.fileColumn') }}</span>
							<span class="px-2" role="columnheader">{{ documents ? t('dataImport.columns.field') : t('dataImport.columns.target') }}</span>
							<span class="px-2" role="columnheader">{{ t('dataImport.columns.kind') }}</span>
							<span class="px-2" role="columnheader">{{ t('dataImport.columns.format') }}</span>
							<span class="px-2" role="columnheader">{{ t('dataImport.columns.empty') }}</span>
							<span class="px-3" role="columnheader">{{ t('dataImport.columns.example') }}</span>
							<span class="px-3 text-right" role="columnheader">{{ t('dataImport.columns.status') }}</span>
						</div>
						<div v-for="row in rows" :key="row.source" class="map-grid min-h-9 border-b border-zinc-100 py-0.5 last:border-b-0" :class="row.target ? '' : 'bg-zinc-50/60'" role="row">
							<span class="min-w-0 truncate px-3 font-mono text-xs" :class="row.target ? 'text-zinc-900' : 'text-zinc-400'" :title="sample?.columns[row.source]" data-selectable>{{ sample?.columns[row.source] }}</span>
							<span class="min-w-0 px-1">
								<input
									v-if="documents"
									:value="row.target"
									class="h-8 w-full rounded-md border border-zinc-200 bg-white px-2 font-mono text-xs outline-none focus:border-zinc-500"
									:placeholder="t('dataImport.columns.skip')"
									:aria-invalid="duplicate(row)"
									spellcheck="false"
									@input="row.target = ($event.target as HTMLInputElement).value"
								/>
								<UiSelect v-else :model-value="row.target" :options="targetOptions" :label="t('dataImport.columns.target')" variant="field" block searchable @update:model-value="setTarget(row, $event)" />
							</span>
							<template v-if="row.target">
								<span class="min-w-0 px-1" :title="typeHint(row)">
									<UiSelect v-model="row.kind" :options="kindOptions" :label="t('dataImport.columns.kind')" variant="field" block />
								</span>
								<span class="min-w-0 px-1">
									<UiSelect v-if="formatOf(row.kind) === 'decimal'" :model-value="row.decimal" :options="decimalOptions" :label="t('dataImport.columns.format')" variant="field" block @update:model-value="setDecimal(row, $event)" />
									<UiSelect
										v-else-if="formatOf(row.kind) === 'date'"
										:model-value="row.dateOrder"
										:options="dateOptions"
										:label="t('dataImport.columns.format')"
										variant="field"
										block
										@update:model-value="setDateOrder(row, $event)"
									/>
									<span v-else class="px-2 text-xs text-zinc-300">–</span>
								</span>
								<span class="min-w-0 px-1">
									<UiSelect v-model="row.empty" :options="emptyOptions(row.kind)" :label="t('dataImport.columns.empty')" variant="field" block />
								</span>
								<span class="min-w-0 truncate px-3 font-mono text-xs" :title="firstValue(row) ?? ''" data-selectable>
									<template v-if="converted(row)">
										<span class="text-zinc-400">{{ cell(firstValue(row)) }}</span>
										<span class="px-1 text-zinc-300">→</span>
										<span :class="converted(row)!.invalid ? 'font-sans text-danger' : 'text-zinc-800'">{{ converted(row)!.text }}</span>
									</template>
								</span>
								<span class="flex items-center justify-end gap-1.5 px-3 text-xs">
									<span v-if="duplicate(row)" class="text-danger" :title="row.target"><TriangleAlert class="size-3.5" /></span>
									<span v-else-if="kindMismatch(row)" class="text-zinc-400" :title="typeHint(row)"><Info class="size-3.5" /></span>
									<template v-if="checkOf(row)">
										<span v-if="checkOf(row)!.invalid" class="text-danger tabular-nums">{{ t('dataImport.columns.invalid', { n: formatCount(checkOf(row)!.invalid) }) }}</span>
										<Check v-else class="size-3.5 text-emerald-600" :aria-label="t('dataImport.columns.ok')" />
									</template>
								</span>
							</template>
							<template v-else>
								<span class="col-span-5" />
							</template>
						</div>
					</div>

					<p v-if="!rules.length" class="mt-3 text-xs text-zinc-500">{{ t('dataImport.columns.noneMapped') }}</p>
					<p v-if="missingRequired.length" class="mt-3 flex gap-2 text-xs text-danger"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('dataImport.columns.required', { names: missingRequired.join(', ') }) }}</p>
					<p v-if="shapeError" class="mt-3 flex gap-2 text-xs text-danger" data-selectable><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ shapeError }}</p>

					<section v-if="examples.length" class="mt-5">
						<h3 class="mb-2 text-xs font-medium text-zinc-700">{{ t('dataImport.columns.status') }}</h3>
						<ul class="overflow-hidden rounded-lg border border-zinc-200 text-xs" data-selectable>
							<li v-for="(e, i) in examples" :key="i" class="flex gap-3 border-b border-zinc-100 px-3 py-1.5 last:border-b-0">
								<span class="w-20 shrink-0 text-zinc-500 tabular-nums">{{ t('dataImport.columns.row', { n: formatCount(e.row) }) }}</span>
								<span class="min-w-0 truncate font-mono text-zinc-800">{{ exampleText(e) }}</span>
							</li>
						</ul>
					</section>
				</div>
			</div>

			<!-- ---- 3: options and the statements of the first batch ---- -->
			<div v-else-if="step === 'options'" class="grid min-h-0 flex-1 grid-cols-[minmax(320px,0.8fr)_minmax(0,1.2fr)]">
				<div class="flex min-h-0 flex-col gap-5 overflow-y-auto px-5 py-4 text-xs">
					<fieldset class="flex flex-col gap-2">
						<legend class="field-label">{{ t('dataImport.options.mode') }}</legend>
						<label class="option"><input v-model="mode" type="radio" value="insert" class="radio" />{{ t('dataImport.options.insert') }}</label>
						<label class="option" :class="upsertReason ? 'text-zinc-400' : ''" :title="upsertReason"><input v-model="mode" type="radio" value="upsert" class="radio" :disabled="!!upsertReason" />{{ t('dataImport.options.upsert') }}</label>
						<p v-if="upsertReason" class="hint">{{ upsertReason }}</p>
						<label class="option mt-1"><UiCheckbox v-model="truncate" :label="t('dataImport.options.truncate')" />{{ t('dataImport.options.truncate') }}</label>
						<p class="hint">{{ t('dataImport.options.truncateHint') }}</p>
					</fieldset>
					<fieldset class="flex flex-col gap-2">
						<legend class="field-label">{{ t('dataImport.options.transaction') }}</legend>
						<template v-if="support?.transactions">
							<label class="option"><input v-model="transaction" type="radio" value="single" class="radio" />{{ t('dataImport.options.single') }}</label>
							<p class="hint">{{ t('dataImport.options.singleHint') }}</p>
							<label class="option"><input v-model="transaction" type="radio" value="batches" class="radio" />{{ t('dataImport.options.batches') }}</label>
							<p class="hint">{{ t('dataImport.options.batchesHint') }}</p>
						</template>
						<p v-else class="hint ml-0">{{ t('dataImport.options.noTransactions') }}</p>
						<label class="mt-1 flex items-center gap-3">
							<span class="text-zinc-700">{{ t('dataImport.options.batchSize') }}</span>
							<input v-model.number="batchSize" type="number" min="1" :max="MAX_BATCH_SIZE" step="100" class="h-8 w-28 rounded-md border border-zinc-200 bg-white px-2 font-mono text-xs outline-none focus:border-zinc-500" />
						</label>
					</fieldset>
					<fieldset class="flex flex-col gap-2">
						<legend class="field-label">{{ t('dataImport.options.onError') }}</legend>
						<label class="option"><input v-model="onError" type="radio" value="stop" class="radio" />{{ t('dataImport.options.stop') }}</label>
						<label class="option"><input v-model="onError" type="radio" value="skip" class="radio" />{{ t('dataImport.options.skip') }}</label>
						<p v-if="onError === 'skip'" class="hint">{{ t(transaction === 'single' && support?.transactions ? 'dataImport.options.skipSingle' : 'dataImport.options.skipBatches') }}</p>
					</fieldset>
					<div v-if="production && !readOnly" class="flex flex-col gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-rose-700">
						<p class="flex items-start gap-2"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('dataImport.options.production', { name: connection?.name ?? '' }) }}</p>
						<label class="block">
							<span class="mb-1 block">{{ t('dataImport.options.typeName', { name: tableName }) }}</span>
							<input v-model="typed" class="field-input h-8 bg-white font-mono text-xs" spellcheck="false" :placeholder="tableName" />
						</label>
					</div>
				</div>
				<aside class="flex min-h-0 flex-col border-l border-zinc-100">
					<div class="flex h-11 shrink-0 items-center gap-2 border-b border-zinc-100 px-4">
						<h3 class="text-xs font-medium text-zinc-700">{{ t('dataImport.options.preview') }}</h3>
						<span v-if="preview" class="truncate text-xs text-zinc-500">{{ t('dataImport.options.previewCount', { rows: formatCount(preview.rows), n: preview.statements }, preview.statements) }}</span>
					</div>
					<div class="relative min-h-0 flex-1">
						<p v-if="previewError" class="m-4 flex gap-2 text-xs leading-relaxed text-danger" data-selectable><TriangleAlert class="mt-0.5 size-3.5 shrink-0" /> {{ previewError }}</p>
						<UiCodeView v-else-if="preview" :text="preview.text" :language="previewLanguage" :engine="engine" class="transition-opacity" :class="previewing ? 'opacity-50' : ''" />
						<p v-else class="absolute inset-x-8 top-1/3 text-center text-xs text-zinc-400">{{ t('dataImport.options.previewLoading') }}</p>
					</div>
					<p class="shrink-0 border-t border-zinc-100 px-4 py-2.5 text-xs text-zinc-500">{{ support?.sql ? t('dataImport.options.previewBound') : t('dataImport.options.previewBulk') }}</p>
				</aside>
			</div>

			<!-- ---- running ---- -->
			<div v-else-if="step === 'running'" class="grid flex-1 place-items-center p-8">
				<div class="flex w-full max-w-md flex-col gap-3">
					<p class="text-sm font-medium">
						{{ stopping ? t('dataImport.run.stopping') : progress?.phase === 'truncate' ? t('dataImport.run.truncating') : progress?.phase === 'commit' ? t('dataImport.run.committing') : t('dataImport.run.running') }}
					</p>
					<div class="h-1.5 overflow-hidden rounded-full bg-zinc-100">
						<div class="h-full rounded-full bg-zinc-900 transition-[width] duration-200" :style="{ width: `${percent}%` }" />
					</div>
					<p class="flex gap-4 text-xs text-zinc-500 tabular-nums">
						<span>{{ formatCount(progress?.rowsRead ?? 0) }} {{ t('dataImport.run.read') }}</span>
						<span>{{ formatCount(progress?.written ?? 0) }} {{ t('dataImport.run.written') }}</span>
						<span v-if="progress?.skipped">{{ formatCount(progress.skipped) }} {{ t('dataImport.run.skipped') }}</span>
						<span class="ml-auto">{{ percent }} %</span>
					</p>
				</div>
			</div>

			<!-- ---- summary ---- -->
			<div v-else class="min-h-0 flex-1 overflow-y-auto px-5 py-5">
				<div class="mx-auto flex max-w-2xl flex-col gap-4">
					<h3 class="flex items-center gap-2 text-[15px] font-medium" :class="outcome === 'failed' ? 'text-danger' : ''">
						<Check v-if="outcome === 'done'" class="size-4 text-emerald-600" /><TriangleAlert v-else class="size-4" />
						{{ t(`dataImport.summary.${outcome}`) }}
					</h3>
					<p v-if="runError" class="text-xs text-danger" data-selectable>{{ runError }}</p>
					<template v-if="summary">
						<dl class="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-xs">
							<dt class="text-zinc-500">{{ t('dataImport.summary.read') }}</dt>
							<dd class="tabular-nums">{{ formatCount(summary.rowsRead) }}</dd>
							<dt class="text-zinc-500">{{ t('dataImport.summary.written') }}</dt>
							<dd class="font-medium tabular-nums">{{ formatCount(summary.committed) }}</dd>
							<template v-if="summary.skipped">
								<dt class="text-zinc-500">{{ t('dataImport.summary.skipped') }}</dt>
								<dd class="tabular-nums">{{ formatCount(summary.skipped) }}</dd>
							</template>
							<template v-if="summary.failed">
								<dt class="text-zinc-500">{{ t('dataImport.summary.refused') }}</dt>
								<dd class="tabular-nums">{{ formatCount(summary.failed) }}</dd>
							</template>
							<dt class="text-zinc-500">{{ t('dataImport.summary.duration') }}</dt>
							<dd class="tabular-nums">{{ durationText(summary.durationMs) }}</dd>
						</dl>
						<p v-if="summary.invalid" class="flex gap-2 text-xs text-danger" data-selectable>
							<TriangleAlert class="mt-px size-3.5 shrink-0" />
							{{
								t('dataImport.summary.stoppedAt', {
									row: formatCount(summary.invalid.row),
									column: summary.invalid.column ?? '',
									value: summary.invalid.value ?? '',
									reason: summary.invalid.reason ? t(`dataImport.reason.${summary.invalid.reason}`) : '',
								})
							}}
						</p>
						<p v-if="summary.error" class="flex gap-2 text-xs text-danger" data-selectable>
							<TriangleAlert class="mt-px size-3.5 shrink-0" />
							<span
								><template v-if="summary.errorRow">{{ t('dataImport.summary.errorAt', { row: formatCount(summary.errorRow) }) }}: </template>{{ summary.error }}</span
							>
						</p>
						<p v-if="rolledBack" class="text-xs text-zinc-600">{{ t('dataImport.summary.rolledBack') }}</p>
						<p v-else-if="outcome !== 'done' && summary.committed" class="text-xs text-zinc-600">{{ t('dataImport.summary.kept', { n: formatCount(summary.committed) }, summary.committed) }}</p>
						<p v-if="summary.truncated" class="text-xs text-zinc-600">{{ t('dataImport.summary.truncated') }}</p>
						<section v-if="summary.examples.length">
							<h4 class="mb-2 text-xs font-medium text-zinc-700">{{ t('dataImport.summary.examples') }}</h4>
							<ul class="overflow-hidden rounded-lg border border-zinc-200 text-xs" data-selectable>
								<li v-for="(e, i) in summary.examples" :key="i" class="flex gap-3 border-b border-zinc-100 px-3 py-1.5 last:border-b-0">
									<span class="w-20 shrink-0 text-zinc-500 tabular-nums">{{ t('dataImport.columns.row', { n: formatCount(e.row) }) }}</span>
									<span class="min-w-0 truncate font-mono text-zinc-800" :title="exampleText(e)">{{ exampleText(e) }}</span>
								</li>
							</ul>
						</section>
					</template>
				</div>
			</div>

			<!-- ---- footer ---- -->
			<footer class="flex h-14 shrink-0 items-center gap-2 border-t border-zinc-100 bg-zinc-50/60 px-4">
				<p v-if="step === 'file' && creating && !tableName && sample" class="mr-auto max-w-xl truncate text-xs text-zinc-500" :title="t('dataImport.columns.designHint')">{{ t('dataImport.columns.designHint') }}</p>
				<span v-else class="mr-auto" />
				<template v-if="step === 'running'">
					<button type="button" class="btn-secondary h-8 px-3" :disabled="stopping" @click="stop">{{ stopping ? t('dataImport.run.stopping') : t('dataImport.run.stop') }}</button>
				</template>
				<template v-else-if="step === 'summary'">
					<button type="button" class="btn-secondary h-8 px-3" @click="openTable">{{ t('dataImport.summary.openTable') }}</button>
					<button type="button" class="btn-primary h-8 px-3" @click="dialog?.close()">{{ t('dataImport.close') }}</button>
				</template>
				<template v-else>
					<button type="button" class="btn-secondary h-8 px-3" @click="step === 'file' ? dialog?.close() : back()">{{ step === 'file' ? t('dataImport.cancel') : t('dataImport.back') }}</button>
					<button v-if="step !== 'options'" type="button" class="btn-primary h-8 px-3" :disabled="!canNext || !!blocked" @click="next">
						{{ step === 'file' && creating && !tableName ? t('dataImport.columns.designTable') : t('dataImport.next') }}
					</button>
					<button v-else type="button" class="h-8 px-3" :class="truncate || production ? 'btn-danger' : 'btn-primary'" :disabled="!runnable" @click="start">
						{{ check && check.rows ? t('dataImport.run.startRows', { n: formatCount(check.rows - (onError === 'skip' ? check.invalidRows : 0)) }, check.rows) : t('dataImport.run.start') }}
					</button>
				</template>
			</footer>
		</div>

		<TableDesignDialog v-if="designing && designPreset" :connection-id="connectionId" :schema="schema" :table="null" :preset="designPreset" @created="onCreated" @close="designing = false" />
	</UiDialog>
</template>

<style scoped>
	@reference '../../style.css';

	/* file column · target · kind · format · empty · first value · check */
	.map-grid {
		@apply grid items-center;
		grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr) 150px 140px 130px minmax(0, 1.2fr) 110px;
	}
	.option {
		@apply flex items-center gap-2 text-zinc-800;
	}
	.radio {
		@apply size-3.5 accent-zinc-900;
	}
	.hint {
		@apply -mt-1 ml-5.5 leading-relaxed text-zinc-500;
	}
</style>
