<script setup lang="ts">
	import { shortcut } from '../../keys';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { dialectOf, isSqlPlatform, hasQueries } from '../../../shared/platforms';
	import { parseCouchView } from '../../../shared/restRequests';
	import { isVectorEngine, vectorBrowseRequest } from '../../../shared/vectorRequests';
	import { JOB_STATES, queueCommands, type QueueStatus } from '../../../shared/bullmq';
	import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		ArrowDownWideNarrow,
		ArrowUpRight,
		ArrowUpWideNarrow,
		ChevronDown,
		ClipboardCopy,
		Eraser,
		Eye,
		FileCode,
		Filter,
		FilterX,
		Lock,
		Minus,
		PanelRight,
		Pause,
		Pencil,
		Play,
		Plus,
		Redo2,
		RefreshCw,
		RotateCcw,
		SquareTerminal,
		Table2,
		Undo2,
		X,
	} from 'lucide-vue-next';
	import type { CellValue, Connection, ForeignKeyRef, TableDetails, TableShape } from '../../../shared/ipc';
	import { quoteIdent, selectAll, type TableFilter } from '../../../shared/sqlNames';
	import { cypherCondition } from '../../../shared/cypher';
	import { mongoAnd, mongoCondition, mongoFind } from './mongoFilter';
	import { firestoreFind } from '../../../shared/firestoreQuery';
	import { isFilterExpression } from '../../../shared/mongoFilterExpression';
	import ResultGrid, { type GridSort } from './ResultGrid.vue';
	import TablePager from './TablePager.vue';
	import ResultFooter from './ResultFooter.vue';
	import SqlFilterInput from './SqlFilterInput.vue';
	import UiCodeView from '../ui/UiCodeView.vue';
	import { formatRows } from '../../../shared/exporters';
	import { COPY_FORMATS, type CopyFormat } from './copyFormat';
	import UiSelect from '../ui/UiSelect.vue';
	import { format } from 'sql-formatter';
	import { formatLanguage } from '../query/dialects';
	import RecordPanel from './RecordPanel.vue';
	import TableStructure from './TableStructure.vue';
	import ChangesPreviewDialog from './ChangesPreviewDialog.vue';
	import { cleanError } from '../query/useStatementRunner';
	import NotConnected from '../workspace/NotConnected.vue';
	import { useQueryRunner } from './useQueryRunner';
	import { useTableEdits } from './useTableEdits';
	import { useEditSave } from './useEditSave';
	import { applyTextDiff, diffText, isEditableTextFormat, parseText, type TextDiff, type TextProblem } from './textEdits';
	import { pick, useResultExport } from './useResultExport';
	import { openTableFiltered, pendingFilters, pendingSchedulers, tableKey, tableReloads, whereFor } from './tableLinks';
	import { useQueueActions } from './queueActions';
	import QueueDashboard from './QueueDashboard.vue';
	import RedisBrowser from './RedisBrowser.vue';
	import DocumentView from './DocumentView.vue';
	import SearchSettingsView from '../search/SearchSettingsView.vue';
	import type { ColumnMeta } from './cellKinds';
	import { useExplorer } from '../../composables/useExplorer';
	import { useView } from '../../composables/useView';
	import { useQueryDocs } from '../../composables/useQueryDocs';
	import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu';
	import { useTableDesign } from '../../composables/useTableDesign';
	import { designSupport } from '../../../shared/tableDesign';
	import { useMongoAdmin } from '../../composables/useMongoAdmin';
	import { ChartColumn } from 'lucide-vue-next';
	import { inspectable, type ProfileKind } from '../../../shared/inspect';
	import { kindOf } from './cellKinds';
	import { profileKindOf } from './columnProfile';
	import { rememberStructure } from './rowLinks';
	import { cascadeMenu } from '../../composables/useRowCascade';
	import RowPeek, { type PeekTarget } from './RowPeek.vue';
	import ReferencedBy from './ReferencedBy.vue';
	import ColumnProfilePanel from './ColumnProfilePanel.vue';
	import TableFileDrop from '../dataImport/TableFileDrop.vue';

	const props = defineProps<{ connection: Connection; schema: string; table: string }>();
	const { t } = useI18n();
	const { statusOf, selectConnection } = useExplorer();
	const { openVirtualViewDialog } = useView();
	const { showContextMenu } = useContextMenu();
	const docs = useQueryDocs();
	const exporter = useResultExport();
	const status = computed(() => statusOf(props.connection.id));
	const { result, error, loading, run } = useQueryRunner();
	const engine = computed(() => props.connection.engine);
	const selectionSize = ref<{ rows: number; cols: number } | null>(null);
	/** Data as a grid or as text (the rows of the page as JSON, CSV, XML, …), or the table's structure. */
	// BullMQ queues open on their dashboard (see QueueDashboard).
	// BullMQ queues open on their dashboard (see QueueDashboard), Redis keys in the key browser (RedisBrowser).
	// MongoDB collections as documents (DocumentView). The table itself is then "Raw".
	const view = ref<'dashboard' | 'keys' | 'documents' | 'data' | 'text' | 'structure' | 'settings'>(
		props.connection.engine === 'bullmq' ? 'dashboard' : dialectOf(props.connection.engine) === 'redis' ? 'keys' : ['mongodb', 'cosmos', 'firestore'].includes(dialectOf(props.connection.engine)) ? 'documents' : 'data',
	);
	const documentTable = computed(() => ['mongodb', 'cosmos', 'firestore'].includes(dialectOf(engine.value)));
	/** Meilisearch, Typesense, Solr, CouchDB: index settings, schema, synonyms, design documents (see shared/searchAdmin). */
	const settingsTable = computed(() => dialectOf(engine.value) === 'rest');
	const settingsView = ref<InstanceType<typeof SearchSettingsView> | null>(null);
	/** Firestore filters with conditions like SQL's (`total > 100 and paid = true`), see main/drivers/firestoreShell. */
	const firestoreTable = computed(() => dialectOf(engine.value) === 'firestore');
	/** Qdrant, Weaviate, Milvus, Chroma: the same conditions, translated per platform (see shared/vectorFilter). */
	const vectorTable = computed(() => isVectorEngine(engine.value));
	const sqlFilter = computed(() => sqlTable.value || firestoreTable.value || vectorTable.value);
	/** A view of its own in front of the table: the table is labelled "Raw" then. */
	const ownView = computed(() => queueTable.value || redisTable.value || documentTable.value);
	const TEXT_FORMAT_KEY = 'querynook.textViewFormat';
	const textFormat = ref<CopyFormat>(COPY_FORMATS.find(f => f.id === localStorage.getItem(TEXT_FORMAT_KEY))?.id ?? 'json');
	watch(textFormat, f => localStorage.setItem(TEXT_FORMAT_KEY, f));
	const textFormatOptions = COPY_FORMATS.map(f => ({ value: f.id, label: f.label }));

	// ---- loading, with WHERE / ORDER BY as typed (applied with Enter) ----
	const where = ref<string>('');
	const orderBy = ref<string>('');
	const applied = ref<{ where: string; orderBy: string }>({ where: '', orderBy: '' });
	const shape = shallowRef<TableShape | null>(null);
	const details = shallowRef<TableDetails | null>(null);
	const detailsError = ref<string>('');
	// ---- pages: LIMIT / OFFSET; the total is counted only when asked for ----
	const SIZE_KEY = 'querynook.pageSize';
	/** Rows per table page until the user picks another size (consoles keep loading PAGE_ROWS at a time). */
	const DEFAULT_PAGE_SIZE = 50;
	const pageSize = ref<number>(Number(localStorage.getItem(SIZE_KEY)) || DEFAULT_PAGE_SIZE);
	const offset = ref<number>(0);
	const total = ref<number | null>(null);
	const counting = ref<boolean>(false);
	/** Back to the first page; a new filter or table also forgets the total. */
	const resetPages = (): void => {
		offset.value = 0;
		total.value = null;
	};
	/** A BullMQ queue in Redis: jobs as rows, filtered by state (see shared/bullmq). */
	const queueTable = computed(() => engine.value === 'bullmq');
	const tableView = (): boolean => view.value === 'data' || view.value === 'text';
	const load = (): Promise<void> => {
		if (queueTable.value) void loadQueueStatus();
		// The document view follows the filter itself (props).
		if (!tableView()) return Promise.resolve();
		return run(() => window.api.connections.tableRows(props.connection.id, props.schema, props.table, { ...applied.value }, pageSize.value, offset.value));
	};

	// ---- BullMQ queue: paused or not, failed jobs; pause / resume / retry all failed ----
	const queueActions = useQueueActions();
	const queueStatus = ref<QueueStatus | null>(null);
	const dashboard = ref<InstanceType<typeof QueueDashboard> | null>(null);
	const keyBrowser = ref<InstanceType<typeof RedisBrowser> | null>(null);
	const documentView = ref<InstanceType<typeof DocumentView> | null>(null);
	async function loadQueueStatus(): Promise<void> {
		queueStatus.value = await queueActions.status(props.connection, props.schema, props.table).catch(() => null);
	}
	async function queueAction(action: string | null): Promise<void> {
		if (!action) return;
		const next = await queueActions.run(props.connection, props.schema, props.table, action, queueStatus.value);
		if (next) queueStatus.value = next;
		if (next && view.value === 'dashboard') void dashboard.value?.refresh();
	}
	/** Retry, run delayed now, remove completed / failed: one menu, pause has a button of its own. */
	async function openQueueMenu(event: MouseEvent): Promise<void> {
		if (!queueStatus.value) return;
		await queueAction(await showContextMenu(event, queueActions.menuItems(props.connection, queueStatus.value, false)));
	}
	// A queue action from the explorer: the rows changed.
	watch(
		() => tableReloads.get(tableKey(props.connection.id, props.schema, props.table)),
		() => {
			if (status.value !== 'connected' || edits.count.value > 0) return;
			if (tableView()) void load();
			else if (queueTable.value) void loadQueueStatus();
			// Also after a structure change (TableDesignDialog): the grid's columns and keys come from it.
			void loadStructure();
			if (view.value === 'dashboard') void dashboard.value?.refresh();
			// A shown total is counted again (rows were imported, say).
			if (total.value !== null && !counting.value) void countRows();
		},
	);
	function goToPage(page: number): void {
		if (edits.count.value > 0) return;
		offset.value = Math.max(0, page) * pageSize.value;
		void load();
	}
	function setPageSize(size: number): void {
		if (edits.count.value > 0) return;
		// Keep the first row shown on screen.
		offset.value = Math.floor(offset.value / size) * size;
		pageSize.value = size;
		localStorage.setItem(SIZE_KEY, String(size));
		void load();
	}
	async function countRows(): Promise<void> {
		counting.value = true;
		const filter = { ...applied.value };
		try {
			const n = await window.api.connections.tableCount(props.connection.id, props.schema, props.table, filter);
			if (filter.where === applied.value.where) total.value = n;
		} catch {
			total.value = null;
		} finally {
			counting.value = false;
		}
	}
	async function loadStructure(): Promise<void> {
		const [s, d] = await Promise.allSettled([window.api.connections.tableInfo(props.connection.id, props.schema, props.table), window.api.connections.tableDetails(props.connection.id, props.schema, props.table)]);
		shape.value = s.status === 'fulfilled' ? s.value : null;
		details.value = d.status === 'fulfilled' ? d.value : null;
		// Links from other tables and consoles use the same structure.
		rememberStructure(props.connection.id, props.schema, props.table, shape.value, details.value);
		detailsError.value = d.status === 'rejected' ? cleanError(d.reason) : '';
	}
	function apply(): void {
		applied.value = { where: where.value, orderBy: orderBy.value };
		resetPages();
		void load();
	}
	function setFilter(next: string): void {
		where.value = next;
		apply();
	}
	/** A filter handed over by "go to referenced row" and the like. */
	function takePendingFilter(): boolean {
		const key = tableKey(props.connection.id, props.schema, props.table);
		const pending = pendingFilters.get(key);
		if (pending === undefined) return false;
		pendingFilters.delete(key);
		view.value = 'data';
		where.value = pending;
		orderBy.value = '';
		applied.value = { where: pending, orderBy: '' };
		return true;
	}
	watch(
		() => [status.value, props.schema, props.table],
		() => {
			if (status.value !== 'connected') return;
			takePendingFilter();
			resetPages();
			// The key browser and the queue dashboard load what they show themselves; the rows (with every
			// value) only when the table is looked at.
			if (tableView()) void load();
			else {
				result.value = null;
				if (queueTable.value) void loadQueueStatus();
			}
			void loadStructure();
		},
		{ immediate: true },
	);
	watch(view, () => {
		if (tableView() && status.value === 'connected' && !result.value && !loading.value) void load();
	});
	// A scheduler picked in the explorer is shown on the queue view (QueueDashboard takes it from there).
	watch(
		() => pendingSchedulers.get(tableKey(props.connection.id, props.schema, props.table)),
		id => {
			if (id !== undefined && queueTable.value) view.value = 'dashboard';
		},
		{ immediate: true },
	);
	// The page stays mounted while hidden; a new filter for it applies right away.
	watch(
		() => pendingFilters.get(tableKey(props.connection.id, props.schema, props.table)),
		pending => {
			if (pending !== undefined && status.value === 'connected' && takePendingFilter()) {
				resetPages();
				void load();
			}
		},
	);
	const saveAsVirtual = (): void => openVirtualViewDialog(props.connection.id, null, { name: props.table, sql: selectAll(engine.value, props.schema, props.table, undefined, applied.value) });

	// ---- columns: types and keys for the grid header ----
	const fkOfColumn = (name: string): ForeignKeyRef | undefined => details.value?.foreignKeys.find(k => k.columns.includes(name));
	/** The rows of the page (with unsaved edits) in the chosen text format; built only while it is shown. */
	const pageText = computed(() =>
		view.value === 'text' && result.value
			? formatRows(
					textFormat.value,
					{ columns: result.value.columns, rows: edits.rows.value.filter(r => r.state !== 'deleted').map(r => r.cells.map(v => v ?? null)), engine: engine.value, table: { schema: props.schema, name: props.table } },
					{ header: true },
				)
			: '',
	);
	const textLanguage = computed((): 'json' | 'sql' | 'text' => (textFormat.value === 'json' ? 'json' : textFormat.value === 'sql' ? 'sql' : 'text'));
	/** Columns offered while typing WHERE / ORDER BY: from the table's structure, else the result's headers. */
	const filterColumns = computed(() => shape.value?.columns.map(c => ({ name: c.name, type: c.type })) ?? result.value?.columns.map(name => ({ name })) ?? []);
	const columnMeta = computed<(ColumnMeta | undefined)[]>(
		() =>
			result.value?.columns.map(name => {
				const column = shape.value?.columns.find(c => c.name === name);
				return column ? { type: column.type, pk: shape.value?.primaryKey.includes(name), fk: !!fkOfColumn(name), ...(column.options ? { options: column.options } : {}) } : undefined;
			}) ?? [],
	);

	// ---- sorting by clicking a header: written into ORDER BY ----
	const IDENT = /^\s*(?:"((?:[^"]|"")+)"|`((?:[^`]|``)+)`|\[((?:[^\]]|\]\])+)\]|([\w$]+))\s+(asc|desc)\s*$/i;
	const gridSort = computed<GridSort | null>(() => {
		const match = IDENT.exec(applied.value.orderBy);
		if (!match) return null;
		const name = (match[1] ?? match[2] ?? match[3] ?? match[4]).replace(/""|``|\]\]/g, m => m[0]);
		const col = result.value?.columns.indexOf(name) ?? -1;
		return col < 0 ? null : { col, dir: match[5].toLowerCase() as GridSort['dir'] };
	});
	function sortBy(sort: GridSort | null): void {
		const name = sort ? result.value?.columns[sort.col] : undefined;
		orderBy.value = sort && name ? `${quoteIdent(engine.value, name)} ${sort.dir}` : '';
		apply();
	}
	/** Adds a condition to what is already filtered. */
	// Redis filters are a single key pattern: a new condition replaces it.
	const andWhere = (condition: string): void =>
		setFilter(
			redisTable.value || queueTable.value
				? condition
				: cypherTable.value
					? applied.value.where.trim()
						? `(${applied.value.where.trim()}) AND ${condition}`
						: condition
					: !sqlFilter.value
						? mongoAnd(applied.value.where, condition)
						: applied.value.where.trim()
							? `(${applied.value.where.trim()}) and ${condition}`
							: condition,
		);
	// Redis, Valkey, Dragonfly (BullMQ shares the dialect, its tables are queues).
	const redisTable = computed(() => dialectOf(engine.value) === 'redis' && engine.value !== 'bullmq');
	/** Labels of the filter bar: SQL clauses, MongoDB documents or a Redis key pattern. */
	const filterLabels = computed(() =>
		sqlFilter.value || cypherTable.value ? { where: 'WHERE', order: 'ORDER BY' } : redisTable.value ? { where: 'MATCH', order: '' } : queueTable.value ? { where: 'STATE', order: '' } : { where: 'FILTER', order: 'SORT' },
	);
	/** OpenSearch takes SQL conditions and Lucene queries. */
	const sqlWhere = (): string =>
		dialectOf(engine.value) === 'rest'
			? `searchPlatforms.where.${parseCouchView(props.table) ? 'couchdbView' : engine.value}`
			: dialectOf(engine.value) === 'opensearch'
				? 'data.searchWherePlaceholder'
				: dialectOf(engine.value) === 'cosmos'
					? 'docStores.cosmosWherePlaceholder'
					: 'data.wherePlaceholder';
	const wherePlaceholder = computed(() =>
		t(
			isVectorEngine(engine.value)
				? `vector.where.${engine.value}`
				: sqlTable.value
					? sqlWhere()
					: firestoreTable.value
						? 'docStores.firestoreWherePlaceholder'
						: cypherTable.value
							? relationshipTable.value
								? 'graph.whereRelationshipPlaceholder'
								: 'graph.wherePlaceholder'
							: redisTable.value
								? 'data.redisMatchPlaceholder'
								: queueTable.value
									? 'data.queueStatePlaceholder'
									: 'data.mongoFilterPlaceholder',
		),
	);
	/** MongoDB tables filter with documents instead of SQL conditions. */
	const sqlTable = computed(() => isSqlPlatform(engine.value));
	/** Neo4j, Memgraph: a label's nodes (`n`) or a relationship type's relationships (`r`, listed as `[TYPE]`), filtered in Cypher. */
	const cypherTable = computed(() => dialectOf(engine.value) === 'cypher');
	const relationshipTable = computed(() => cypherTable.value && /^\[.+\]$/s.test(props.table));
	const typeOfColumn = (name: string): string | undefined => shape.value?.columns.find(c => c.name === name)?.type;
	const valueFilter = (name: string, value: CellValue | undefined, negate: boolean = false): string =>
		sqlFilter.value
			? whereFor(engine.value, [name], [value], negate, [typeOfColumn(name)])
			: cypherTable.value
				? cypherCondition(relationshipTable.value ? 'r' : 'n', name, value, typeOfColumn(name), negate)
				: redisTable.value
					? redisKeyPattern(value)
					: queueTable.value
						? queueStateFilter(name, value, negate)
						: mongoCondition(name, value, typeOfColumn(name), negate, isFilterExpression(applied.value.where));
	/** Redis: filtering by a value only means something for the key (the pattern matching exactly it). */
	const redisKeyPattern = (value: CellValue | undefined): string => (value ? value.replace(/[*?[\]\\]/g, c => `\\${c}`) : '*');
	/** Queues filter by state only: "filter by value" on the state column picks that state (or all others). */
	const queueStateFilter = (name: string, value: CellValue | undefined, negate: boolean): string => {
		if (name !== 'state' || !value) return applied.value.where;
		return negate ? JOB_STATES.filter(s => s !== value).join(', ') : value;
	};
	/** A vector table's page as a console request. A filter it can not express (a sort on Milvus) becomes a comment. */
	const vectorQuery = (filter: TableFilter, limit?: number): string => {
		if (!isVectorEngine(engine.value)) return '';
		try {
			return vectorBrowseRequest(engine.value, props.schema, props.table, filter, limit, Object.fromEntries((shape.value?.columns ?? []).map(c => [c.name, c.type])));
		} catch (err) {
			return `# ${err instanceof Error ? err.message : String(err)}\n${vectorBrowseRequest(engine.value, props.schema, props.table, { where: filter.where }, limit)}`;
		}
	};
	/** The table's query in the platform's language (consoles, "export all"). */
	const tableQuery = (filter: TableFilter, limit?: number): string =>
		isVectorEngine(engine.value)
			? vectorQuery(filter, limit)
			: sqlTable.value
				? selectAll(engine.value, props.schema, props.table, limit, filter)
				: queueTable.value
					? queueCommands(props.table, filter.where, limit)
					: redisTable.value
						? `SCAN 0 MATCH ${JSON.stringify(filter.where?.trim() || props.table)} COUNT ${limit ?? 1000}`
						: firestoreTable.value
							? firestoreFind(props.table, filter, limit)
							: mongoFind(props.table, filter, limit, props.schema === props.connection.database ? undefined : props.schema);

	async function headerMenu(event: MouseEvent, col: number): Promise<void> {
		const name = result.value?.columns[col];
		if (!name) return;
		const q = quoteIdent(engine.value, name);
		const items: ContextMenuItem[] = [
			{ id: 'asc', label: t('data.sortAsc'), icon: ArrowUpWideNarrow, checked: gridSort.value?.col === col && gridSort.value.dir === 'asc' },
			{ id: 'desc', label: t('data.sortDesc'), icon: ArrowDownWideNarrow, checked: gridSort.value?.col === col && gridSort.value.dir === 'desc' },
			...(gridSort.value ? [{ id: 'unsort', label: t('data.sortNone'), icon: X }] : []),
			{ type: 'separator' },
			{ id: 'null', label: t('data.filterNull'), icon: Filter },
			{ id: 'notNull', label: t('data.filterNotNull'), icon: Filter },
			{ type: 'separator' },
			{ id: 'copy', label: t('data.copyColumnName'), icon: ClipboardCopy },
			...(view.value === 'data' ? [{ type: 'separator' as const }, { id: 'profile', label: t('results.profile.action'), icon: ChartColumn }] : []),
		];
		const actions: Record<string, () => void> = {
			asc: () => sortBy({ col, dir: 'asc' }),
			desc: () => sortBy({ col, dir: 'desc' }),
			unsort: () => sortBy(null),
			null: () => andWhere(cypherTable.value ? valueFilter(name, null) : sqlFilter.value ? `${q} is null` : mongoCondition(name, null, undefined, false, isFilterExpression(applied.value.where))),
			notNull: () => andWhere(cypherTable.value ? valueFilter(name, null, true) : sqlFilter.value ? `${q} is not null` : mongoCondition(name, null, undefined, true, isFilterExpression(applied.value.where))),
			copy: () => void copyToClipboard(name),
			profile: () => openProfile(col),
		};
		const choice = await showContextMenu(event, items);
		if (choice) actions[choice]?.();
	}

	// ---- editing ----
	const edits = useTableEdits(
		() => `${props.connection.id}|${props.schema}|${props.table}`,
		() => result.value,
		() => shape.value,
	);
	// Undo steps belong to what was loaded: a reload (refresh, filter, page) starts afresh; the edits stay.
	watch(result, () => edits.resetHistory());
	const grid = ref<InstanceType<typeof ResultGrid> | null>(null);
	const selectedRow = ref<number | null>(null);
	const columnOf = (col: number): TableShape['columns'][number] | undefined => shape.value?.columns.find(c => c.name === result.value?.columns[col]);

	function addRow(): void {
		const row = edits.addRow();
		const first = result.value?.columns.findIndex((_c, i) => !edits.readOnlyColumns.value.has(i) && !columnOf(i)?.hasDefault) ?? 0;
		requestAnimationFrame(() => grid.value?.select(row, Math.max(0, first)));
	}

	// Saving: the SQL preview, on production always through it (shared with editable console results).
	const { submitting, submitError, production, preview, previewDialog, showPreview, submit, saveChanges, discard } = useEditSave({
		connection: () => props.connection,
		table: () => ({ schema: props.schema, table: props.table }),
		edits,
		saved: () => load(),
	});

	// ---- editing the text view (JSON, CSV, TSV): applied as pending edits, saved like grid edits ----
	const textRoot = ref<HTMLElement | null>(null);
	/** The text as typed; null: the rows as they are (with unsaved edits). */
	const draft = ref<string | null>(null);
	const textEditable = computed(() => edits.editable.value && isEditableTextFormat(textFormat.value) && status.value === 'connected');
	const shownText = computed(() => draft.value ?? pageText.value);
	// The editor keeps line breaks as \n, the CSV export writes \r\n.
	const sameText = (a: string, b: string): boolean => a.replace(/\r\n?/g, '\n') === b.replace(/\r\n?/g, '\n');
	const textChanged = computed(() => draft.value !== null && !sameText(draft.value, pageText.value));
	const textProblems = ref<TextProblem[]>([]);
	/** The text leaves out rows: what happens to them is asked before anything is applied. */
	const missingAsk = shallowRef<TextDiff | null>(null);
	const textNotice = ref<{ applied: number; ignored: number } | null>(null);
	function clearTextState(): void {
		textProblems.value = [];
		missingAsk.value = null;
		textNotice.value = null;
	}
	function typed(text: string): void {
		draft.value = text;
		clearTextState();
	}
	function resetText(): void {
		draft.value = null;
		clearTextState();
	}
	// Typed text belongs to the rows loaded, the format and this visit of the text view.
	watch([result, textFormat, view], resetText);
	function applyText(): void {
		const format = textFormat.value;
		if (!result.value || !shape.value || draft.value === null || !textEditable.value || !isEditableTextFormat(format)) return;
		clearTextState();
		const parsed = parseText(format, draft.value);
		if ('problem' in parsed) return void (textProblems.value = [parsed.problem]);
		const diff = diffText({ format, columns: result.value.columns, rows: edits.rows.value, loaded: result.value.rows.length, primaryKey: shape.value.primaryKey, table: shape.value.columns, readOnly: edits.readOnlyColumns.value }, parsed);
		if ('problems' in diff) return void (textProblems.value = diff.problems);
		if (diff.missing.length) missingAsk.value = diff;
		else commitText(diff, false);
	}
	/** One undo step; the text then shows the rows with the edits again. */
	function commitText(diff: TextDiff, deleteMissing: boolean): void {
		applyTextDiff(edits, diff, result.value?.rows.length ?? 0, deleteMissing);
		draft.value = null;
		missingAsk.value = null;
		textNotice.value = { applied: diff.cells.length + diff.inserts.length + diff.restore.length + (deleteMissing ? diff.missing.length : 0), ignored: diff.ignored };
	}
	// ⌘Z / ⇧⌘Z in the text view outside the editor (which keeps its own): the pending edits.
	function textKeydown(event: KeyboardEvent): void {
		if (view.value !== 'text' || !edits.editable.value || !textRoot.value || textRoot.value.offsetParent === null || event.defaultPrevented) return;
		if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 'z') return;
		if ((event.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
		event.preventDefault();
		if (event.shiftKey) edits.redo();
		else edits.undo();
	}
	onMounted(() => window.addEventListener('keydown', textKeydown));
	onBeforeUnmount(() => window.removeEventListener('keydown', textKeydown));

	// ---- following foreign keys ----
	/** Values of a key's columns in one row. */
	const valuesOf = (row: number, columns: string[]): (CellValue | undefined)[] => columns.map(c => edits.rows.value[row]?.cells[result.value?.columns.indexOf(c) ?? -1]);
	/** Opens the other table at the rows linked to this one (works for keys in both directions). */
	function followKey(key: ForeignKeyRef, row: number): void {
		openTableFiltered(props.connection.id, key.schema, key.table, whereFor(engine.value, key.otherColumns, valuesOf(row, key.columns)));
	}
	/** The link in a cell: a quick look beside the grid, or (⌘-click) the table as a tab. */
	function follow(row: number, col: number, newTab: boolean = false): void {
		const key = fkOfColumn(result.value?.columns[col] ?? '');
		if (!key) return;
		if (newTab) return followKey(key, row);
		peek.value = { schema: key.schema, table: key.table, columns: key.otherColumns, values: valuesOf(row, key.columns) };
		profiled.value = null;
	}
	/** The row a foreign key points at, looked at beside the grid. */
	const peek = shallowRef<PeekTarget | null>(null);
	/** Foreign keys can be counted and profiles run on the server (SQL engines with keys). */
	const countable = computed(() => inspectable(engine.value) && status.value === 'connected');

	// ---- column profile: on the server for SQL tables, else over the loaded rows ----
	const profiled = ref<{ column: string; kind: ProfileKind; type?: string } | null>(null);
	function openProfile(col: number): void {
		const name = result.value?.columns[col];
		if (!name || !result.value) return;
		const meta = columnMeta.value[col];
		profiled.value = {
			column: name,
			kind: profileKindOf(
				kindOf(
					result.value.rows.map(r => r[col] ?? null),
					meta,
				),
			),
			type: meta?.type,
		};
		peek.value = null;
	}
	const profileTable = computed(() => (inspectable(engine.value) ? { connectionId: props.connection.id, schema: props.schema, table: props.table, where: applied.value.where } : null));
	const profileValues = (): CellValue[] => {
		const col = result.value?.columns.indexOf(profiled.value?.column ?? '') ?? -1;
		return col < 0 ? [] : (result.value?.rows.map(r => r[col] ?? null) ?? []);
	};
	watch(
		() => [props.connection.id, props.schema, props.table],
		() => {
			peek.value = null;
			profiled.value = null;
		},
	);
	const label = (key: ForeignKeyRef): string => (key.schema !== props.schema ? `${key.schema}.${key.table}` : key.table);

	// ---- record view ----
	const recordRow = ref<number | null>(null);
	const recordShown = computed(() => (recordRow.value !== null && edits.rows.value[recordRow.value] ? recordRow.value : null));
	function toggleRecord(): void {
		recordRow.value = recordRow.value !== null ? null : (selectedRow.value ?? 0);
	}
	function moveRecord(step: number): void {
		if (recordRow.value === null) return;
		recordRow.value = Math.min(edits.rows.value.length - 1, Math.max(0, recordRow.value + step));
		grid.value?.select(recordRow.value, 0);
	}
	watch(selectedRow, row => {
		if (recordRow.value !== null && row !== null) recordRow.value = row;
	});

	async function cellMenu(event: MouseEvent, row: number, col: number): Promise<void> {
		selectedRow.value = row;
		const shown = edits.rows.value[row];
		const column = columnOf(col);
		const name = result.value?.columns[col] ?? '';
		const value = shown?.cells[col];
		const canWrite = edits.editable.value && !edits.readOnlyColumns.value.has(col) && shown?.state !== 'deleted';
		const isNew = edits.isNewRow(row);
		const outgoing = fkOfColumn(name);
		const incoming = (details.value?.referencedBy ?? []).filter(k => k.columns.includes(name)).slice(0, 40);
		const filterable = value !== undefined && !isNew;
		// A selection of several cells: actions for all of them come first.
		const picked = grid.value?.selection();
		const cellCount = picked ? picked.rows.length * picked.cols.length : 1;
		const rowCount = picked?.rows.length ?? 1;
		const many = cellCount > 1;
		// Delete with dependent rows, update key everywhere (see useRowCascade).
		const cascade = cascadeMenu({
			connection: props.connection,
			schema: props.schema,
			table: props.table,
			shape: shape.value,
			details: details.value,
			columns: result.value?.columns ?? [],
			saved: r => (edits.isNewRow(r) ? undefined : result.value?.rows[r]),
			shown: r => edits.rows.value[r]?.cells,
			row,
			col,
			rows: rowCount > 1 ? (picked?.rows ?? []) : [row],
			single: !many,
			revert: (r, c) => edits.setCell(r, c, result.value?.rows[r]?.[c]),
			t: (key, values) => t(key, values ?? {}),
		});
		const items: ContextMenuItem[] = [
			...(edits.editable.value && many
				? [
						{ id: 'fill', label: t('data.multi.edit', { n: cellCount }), icon: Pencil, detail: shortcut('Alt-Enter') },
						{ id: 'fillNull', label: t('data.multi.null', { n: cellCount }), icon: Eraser },
						...(rowCount > 1 ? [{ id: 'deleteRows', label: t('data.multi.deleteRows', { n: rowCount }), icon: Minus, danger: true }] : []),
						{ type: 'separator' as const },
					]
				: []),
			...(edits.editable.value && !many
				? [
						{ id: 'edit', label: t('data.edit.value'), icon: Pencil, enabled: canWrite },
						{ id: 'null', label: t('data.edit.setNull'), icon: Eraser, enabled: canWrite && column?.nullable !== false },
						...(isNew ? [{ id: 'default', label: t('data.edit.setDefault'), icon: RotateCcw, enabled: canWrite && !!column?.hasDefault }] : []),
						...(shown?.modified?.has(col) ? [{ id: 'revert', label: t('data.edit.revert'), icon: Undo2 }] : []),
						...(cascade.key ? [cascade.key] : []),
						{ type: 'separator' as const },
					]
				: []),
			{ id: 'filter', label: t('data.filterValue'), icon: Filter, enabled: filterable },
			{ id: 'exclude', label: t('data.excludeValue'), icon: FilterX, enabled: filterable },
			...(outgoing && value !== null && value !== undefined ? [{ id: 'follow', label: t('data.followTo', { table: label(outgoing) }), icon: ArrowUpRight }] : []),
			// Tables pointing at this value, grouped in one submenu.
			...(incoming.length
				? [
						{
							id: 'incoming',
							label: t('data.referencingMenu'),
							icon: ArrowUpRight,
							enabled: !isNew,
							children: incoming.map((k, i) => ({ id: `in:${i}`, label: t('data.referencingItem', { table: label(k), column: k.otherColumns.join(', ') }) })),
						},
					]
				: []),
			{ type: 'separator' },
			{ id: 'record', label: t('data.record.open'), icon: PanelRight },
			{ id: 'copy', label: t('data.edit.copy'), icon: ClipboardCopy },
			...(many ? [] : exporter.vectorCopyItems(value)),
			...exporter.copyItems(),
			...(edits.editable.value
				? [
						{ type: 'separator' as const },
						{ id: 'add', label: t('data.edit.addRow'), icon: Plus },
						shown?.state === 'deleted' ? { id: 'delete', label: t('data.edit.undelete'), icon: Undo2 } : { id: 'delete', label: t('data.edit.deleteRow'), icon: Minus, danger: true },
						...(cascade.remove ? [cascade.remove] : []),
					]
				: []),
		];
		const original: CellValue | undefined = result.value?.rows[row]?.[col];
		const actions: Record<string, () => void> = {
			edit: () => grid.value?.startEdit(row, col),
			null: () => edits.setCell(row, col, null),
			default: () => edits.setCell(row, col, undefined),
			revert: () => edits.setCell(row, col, original),
			filter: () => andWhere(valueFilter(name, value)),
			exclude: () => andWhere(valueFilter(name, value, true)),
			follow: () => outgoing && followKey(outgoing, row),
			record: () => (recordRow.value = row),
			copy: () => grid.value?.copySelection(),
			add: addRow,
			delete: () => edits.toggleDelete(row),
			fill: () => grid.value?.editSelection(),
			fillNull: () => grid.value?.fillSelection(null),
			deleteRows: () => picked && edits.toggleDeletes(picked.rows),
			...cascade.actions,
		};
		incoming.forEach((k, i) => (actions[`in:${i}`] = () => followKey(k, row)));
		const choice = await showContextMenu(event, items);
		if (!choice || !result.value) return;
		const cells = edits.rows.value.map(r => r.cells);
		if (exporter.copyChoice(choice, props.connection, pick(result.value, cells, grid.value?.selection() ?? null), { schema: props.schema, name: props.table }, value)) return;
		actions[choice]?.();
	}

	function exportMenu(event: MouseEvent): void {
		if (!result.value) return;
		void exporter.exportMenu(event, {
			connection: props.connection,
			name: props.table,
			result: result.value,
			// Redis: SCAN pages are no table; only the rows shown are exported.
			sql: redisTable.value || queueTable.value ? undefined : tableQuery(applied.value),
			table: { schema: props.schema, name: props.table },
		});
	}

	function openStructureTable(key: ForeignKeyRef): void {
		openTableFiltered(props.connection.id, key.schema, key.table, '');
	}
	// The structure editor, for tables of databases it knows; read-only connections see why not.
	const { openTableDesign } = useTableDesign();
	const mongoAdmin = useMongoAdmin();
	const mongo = computed(() => dialectOf(engine.value) === 'mongodb');
	const structureEdit = computed(() => {
		// MongoDB: indexes and the validator (both dialogs also show what is there on read-only connections).
		if (mongo.value) return shape.value?.kind === 'table' ? { sections: { indexes: t('mongoAdmin.manageIndexes'), constraints: t('mongoAdmin.editValidator') } } : undefined;
		return designSupport(engine.value) && shape.value?.kind === 'table' ? (props.connection.readOnly ? { disabled: t('tableDesign.readOnlyHint') } : {}) : undefined;
	});
	function editStructure(section: string): void {
		if (!mongo.value) return openTableDesign(props.connection.id, props.schema, props.table);
		if (section === 'constraints') mongoAdmin.openValidator(props.connection.id, props.schema, props.table);
		else mongoAdmin.openIndexes(props.connection.id, props.schema, props.table);
	}
	const openDdlConsole = (sql: string): void => void docs.newConsole(props.connection.id, `${props.table} DDL`, `${sql}\n`);

	/** The table's query with WHERE and ORDER BY as typed (applied or not), laid out on lines with uppercase keywords, in a new console. */
	function openQueryConsole(): void {
		const text = tableQuery({ where: where.value, orderBy: orderBy.value }, pageSize.value);
		let sql = text;
		if (!sqlTable.value) return void docs.newConsole(props.connection.id, props.table, `${text}\n`);
		try {
			sql = format(text, { language: formatLanguage(engine.value), keywordCase: 'upper', tabWidth: 2 });
		} catch {
			// A condition the formatter does not understand stays on one line.
		}
		void docs.newConsole(props.connection.id, props.table, `${sql};\n`);
	}

	const readOnlyText = computed(() => (shape.value?.readOnly ? t(`data.edit.readOnly.${shape.value.readOnly}`) : ''));
</script>

<template>
	<div class="relative flex h-full flex-col">
		<!-- A data file dropped here imports into this table (not the window's connection import). -->
		<TableFileDrop :connection="connection" :schema="schema" :table="table" :shape="shape" />
		<div class="flex h-10 shrink-0 items-center gap-1 border-b border-zinc-200 pr-2 pl-3">
			<Table2 class="mr-1 size-4 shrink-0 text-zinc-400" />
			<p class="flex min-w-0 items-center gap-1.5 text-zinc-500">
				<button type="button" class="truncate hover:text-zinc-900" @click="selectConnection(connection.id)">{{ connection.name }}</button>
				<template v-if="dialectOf(connection.engine) !== 'sqlite' && connection.engine !== 'bullmq'">
					<span class="text-zinc-300">/</span><span class="truncate">{{ schema }}</span>
				</template>
				<span class="text-zinc-300">/</span>
				<span class="truncate font-medium text-zinc-900">{{ table }}</span>
			</p>
			<div class="ml-3 flex h-7 shrink-0 items-center rounded-md bg-zinc-100 p-0.5 text-xs" role="tablist">
				<button v-if="queueTable" type="button" role="tab" class="segment" :class="{ active: view === 'dashboard' }" :aria-selected="view === 'dashboard'" @click="view = 'dashboard'">{{ t('queue.view') }}</button>
				<button v-if="documentTable" type="button" role="tab" class="segment" :class="{ active: view === 'documents' }" :aria-selected="view === 'documents'" @click="view = 'documents'">{{ t('documents.view') }}</button>
				<button v-if="redisTable" type="button" role="tab" class="segment" :class="{ active: view === 'keys' }" :aria-selected="view === 'keys'" @click="view = 'keys'">{{ t('redis.keys') }}</button>
				<button type="button" role="tab" class="segment" :class="{ active: view === 'data' }" :aria-selected="view === 'data'" @click="view = 'data'">{{ t(ownView ? 'data.viewRaw' : 'data.viewData') }}</button>
				<button type="button" role="tab" class="segment" :class="{ active: view === 'text' }" :aria-selected="view === 'text'" @click="view = 'text'">{{ t('data.viewText') }}</button>
				<button type="button" role="tab" class="segment" :class="{ active: view === 'structure' }" :aria-selected="view === 'structure'" @click="view = 'structure'">{{ t('data.viewStructure') }}</button>
				<button v-if="settingsTable" type="button" role="tab" class="segment" :class="{ active: view === 'settings' }" :aria-selected="view === 'settings'" @click="view = 'settings'">{{ t('searchPlatforms.settings.tab') }}</button>
			</div>
			<span class="ml-auto" />

			<template v-if="view === 'text'">
				<UiSelect v-model="textFormat" :options="textFormatOptions" :label="t('data.textFormat')" align="right" />
				<button type="button" class="tool" :title="t('data.copyText')" :disabled="!pageText" @click="copyToClipboard(pageText)"><ClipboardCopy class="size-4" /></button>
			</template>
			<template v-if="queueTable && queueStatus && status === 'connected'">
				<span v-if="queueStatus.paused" class="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800" :title="t('queue.pausedHint')">{{ t('queue.pausedBadge') }}</span>
				<button type="button" class="labeled" :disabled="connection.readOnly" @click="queueAction(queueStatus.paused ? 'resume' : 'pause')">
					<Play v-if="queueStatus.paused" class="size-3.5" /><Pause v-else class="size-3.5" />{{ t(queueStatus.paused ? 'queue.resumeShort' : 'queue.pauseShort') }}
				</button>
				<button type="button" class="labeled" @click="openQueueMenu">{{ t('queue.actions') }}<ChevronDown class="size-3.5 text-zinc-400" /></button>
				<span class="mx-1 h-4 w-px bg-zinc-200" />
			</template>
			<template v-if="view === 'data'">
				<template v-if="status === 'connected' && result">
					<span v-if="readOnlyText" class="flex items-center gap-1.5 px-2 text-xs text-zinc-400"><Lock class="size-3.5" /> {{ readOnlyText }}</span>
					<template v-else-if="edits.editable.value">
						<button type="button" class="tool" :title="t('data.edit.addRow')" @click="addRow"><Plus class="size-4" /></button>
						<button type="button" class="tool" :title="`${t('data.edit.deleteRow')} (${shortcut('Mod-Backspace')})`" :disabled="selectedRow === null" @click="selectedRow !== null && edits.toggleDelete(selectedRow)"
							><Minus class="size-4"
						/></button>
						<span class="mx-1 h-4 w-px bg-zinc-200" />
					</template>
				</template>
				<button type="button" class="tool" :class="{ on: recordShown !== null }" :title="t('data.record.toggle')" :disabled="!result?.rows.length && !edits.rows.value.length" @click="toggleRecord"><PanelRight class="size-4" /></button>
				<button v-if="sqlTable" type="button" class="tool" :title="t('explorer.tree.saveAsVirtual')" @click="saveAsVirtual"><FileCode class="size-4" /></button>
			</template>
			<button
				type="button"
				class="tool"
				:title="t('data.refresh')"
				:disabled="status !== 'connected' || loading"
				@click="
					view === 'settings'
						? settingsView?.refresh()
						: view === 'structure'
							? loadStructure()
							: view === 'dashboard'
								? dashboard?.refresh()
								: view === 'keys'
									? keyBrowser?.refresh()
									: view === 'documents'
										? documentView?.refresh()
										: load()
				"
				><RefreshCw class="size-4" :class="{ 'animate-spin': loading }"
			/></button>

			<template v-if="(view === 'data' || view === 'text') && (edits.canUndo.value || edits.canRedo.value)">
				<span class="mx-1 h-4 w-px bg-zinc-200" />
				<button type="button" class="tool" :title="t('editing.undo')" :disabled="!edits.canUndo.value || submitting" @click="edits.undo()"><Undo2 class="size-4" /></button>
				<button type="button" class="tool" :title="t('editing.redo')" :disabled="!edits.canRedo.value || submitting" @click="edits.redo()"><Redo2 class="size-4" /></button>
			</template>
			<template v-if="edits.count.value > 0">
				<span v-if="!((view === 'data' || view === 'text') && (edits.canUndo.value || edits.canRedo.value))" class="mx-1 h-4 w-px bg-zinc-200" />
				<button type="button" class="h-7 shrink-0 rounded-md px-2.5 text-xs font-medium whitespace-nowrap text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900" :disabled="submitting" @click="discard">{{
					t('data.edit.discard')
				}}</button>
				<button type="button" class="tool" :title="t('data.preview.title')" :disabled="submitting" @click="showPreview"><Eye class="size-4" /></button>
				<button type="button" class="submit" :disabled="submitting || status !== 'connected'" :title="t('data.edit.submitHint')" @click="submit">
					{{ t(submitting ? 'data.edit.submitting' : 'data.edit.submit', { n: edits.count.value }, edits.count.value) }}
					<kbd class="font-sans text-[11px] text-zinc-400">{{ shortcut('Mod-Enter') }}</kbd>
				</button>
			</template>
		</div>

		<div v-if="view === 'keys'" class="min-h-0 flex-1">
			<NotConnected v-if="status !== 'connected'" :status="status" :connection-id="connection.id" />
			<RedisBrowser v-else ref="keyBrowser" :connection="connection" :schema="schema" :table="table" />
		</div>
		<div v-else-if="view === 'settings'" class="flex min-h-0 flex-1">
			<NotConnected v-if="status !== 'connected'" :status="status" :connection-id="connection.id" />
			<SearchSettingsView v-else ref="settingsView" :connection="connection" :schema="schema" :table="table" />
		</div>
		<div v-else-if="view === 'dashboard'" class="min-h-0 flex-1">
			<NotConnected v-if="status !== 'connected'" :status="status" :connection-id="connection.id" />
			<QueueDashboard v-else ref="dashboard" :connection="connection" :schema="schema" :table="table" :queue="queueStatus" @changed="loadQueueStatus" />
		</div>
		<template v-else-if="view !== 'structure'">
			<form class="flex h-9 shrink-0 items-center border-b border-zinc-200 text-xs" @submit.prevent="apply">
				<label class="flex h-full min-w-0 flex-1 items-center gap-2.5 pl-4">
					<span class="shrink-0 font-mono text-[11px] text-zinc-400">{{ filterLabels.where }}</span>
					<SqlFilterInput v-model="where" :engine="engine" :columns="filterColumns" :placeholder="wherePlaceholder" :label="filterLabels.where.toLowerCase()" @submit="apply" />
					<button v-if="applied.where" type="button" class="mr-2 grid size-5 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" :title="t('data.clearFilter')" @click="setFilter('')"
						><X class="size-3.5"
					/></button>
				</label>
				<label v-if="filterLabels.order" class="flex h-full w-72 shrink-0 items-center gap-2.5 border-l border-zinc-200 pl-4">
					<span class="shrink-0 font-mono text-[11px] text-zinc-400">{{ filterLabels.order }}</span>
					<SqlFilterInput
						v-model="orderBy"
						:engine="engine"
						:columns="filterColumns"
						:placeholder="
							t(
								vectorTable
									? 'vector.orderPlaceholder'
									: dialectOf(engine) === 'cosmos'
										? 'docStores.cosmosOrderPlaceholder'
										: firestoreTable
											? 'docStores.firestoreOrderPlaceholder'
											: sqlTable
												? 'data.orderByPlaceholder'
												: cypherTable
													? 'graph.orderPlaceholder'
													: 'data.mongoSortPlaceholder',
							)
						"
						:label="filterLabels.order.toLowerCase()"
						@submit="apply"
					/>
				</label>
				<div v-if="hasQueries(connection.engine)" class="flex h-full shrink-0 items-center border-l border-zinc-200 px-1.5">
					<button type="button" class="grid size-6 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800" :title="t('data.openInConsole')" @click="openQueryConsole">
						<SquareTerminal class="size-3.5" />
					</button>
				</div>
			</form>

			<p v-if="submitError" class="flex shrink-0 items-start gap-3 border-b border-zinc-200 bg-danger-soft px-4 py-2 text-xs text-danger" data-selectable>
				<span class="flex-1">{{ submitError }}</span>
				<button type="button" class="font-medium underline underline-offset-2" @click="submitError = ''">{{ t('data.edit.dismiss') }}</button>
			</p>

			<div class="flex min-h-0 flex-1">
				<div class="min-w-0 flex-1">
					<NotConnected v-if="status !== 'connected'" :status="status" :connection-id="connection.id" />
					<DocumentView v-else-if="view === 'documents'" ref="documentView" :connection="connection" :schema="schema" :table="table" :where="applied.where ?? ''" :order-by="applied.orderBy ?? ''" />
					<p v-else-if="error" class="border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
					<div v-else-if="result && view === 'text'" ref="textRoot" class="flex h-full min-h-0 flex-col">
						<!-- Editable text: a quiet hint, Apply once it differs, then what came of it (inline, no dialog). -->
						<div v-if="edits.editable.value && status === 'connected'" class="flex h-8 shrink-0 items-center gap-1.5 border-b border-zinc-200 pr-2 pl-4 text-xs text-zinc-400">
							<Pencil class="size-3.5 shrink-0" />
							<span class="min-w-0 truncate">{{ isEditableTextFormat(textFormat) ? t('textEdit.hint') : t('textEdit.formats') }}</span>
							<span v-if="isEditableTextFormat(textFormat) && (offset > 0 || result.truncated)" class="min-w-0 truncate">· {{ t('textEdit.loadedOnly', { n: result.rows.length }) }}</span>
							<span class="ml-auto" />
							<template v-if="textChanged">
								<button type="button" class="h-6 shrink-0 rounded px-2 font-medium whitespace-nowrap text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900" :title="t('textEdit.resetHint')" @click="resetText">{{
									t('textEdit.reset')
								}}</button>
								<button type="button" class="submit" :disabled="submitting" @click="applyText">{{ t('textEdit.apply') }}</button>
							</template>
						</div>
						<div v-if="textProblems.length" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 text-xs text-danger" data-selectable>
							<p class="font-medium">{{ t('textEdit.problems') }}</p>
							<ul class="mt-1 space-y-0.5">
								<li v-for="(problem, i) in textProblems.slice(0, 5)" :key="i">
									<span class="mr-1.5 font-mono text-[11px]">{{ t('textEdit.line', { line: problem.line }) }}</span>{{ t(`textEdit.reasons.${problem.reason}`, problem.params ?? {}) }}
								</li>
							</ul>
							<p v-if="textProblems.length > 5" class="mt-0.5">{{ t('textEdit.more', { n: textProblems.length - 5 }) }}</p>
						</div>
						<div v-else-if="missingAsk" class="flex h-9 shrink-0 items-center gap-2 border-b border-zinc-200 bg-amber-50 pr-2 pl-4 text-xs text-amber-900">
							<span class="min-w-0 flex-1 truncate">{{ t('textEdit.missing', { n: missingAsk.missing.length }, missingAsk.missing.length) }}</span>
							<button type="button" class="h-6 shrink-0 rounded px-2 font-medium whitespace-nowrap text-danger transition-colors hover:bg-amber-100" @click="commitText(missingAsk, true)">{{ t('textEdit.markDelete') }}</button>
							<button type="button" class="h-6 shrink-0 rounded px-2 font-medium whitespace-nowrap text-amber-900 transition-colors hover:bg-amber-100" @click="commitText(missingAsk, false)">{{ t('textEdit.keep') }}</button>
						</div>
						<div v-else-if="textNotice" class="flex h-8 shrink-0 items-center gap-1.5 border-b border-zinc-200 pr-2 pl-4 text-xs text-zinc-600">
							<span class="shrink-0">{{ textNotice.applied ? t('textEdit.applied', { n: textNotice.applied }, textNotice.applied) : t('textEdit.nothing') }}</span>
							<span v-if="textNotice.ignored" class="min-w-0 truncate text-amber-700">{{ t('textEdit.ignored', { n: textNotice.ignored }, textNotice.ignored) }}</span>
							<span class="ml-auto" />
							<button v-if="textNotice.applied" type="button" class="h-6 shrink-0 rounded px-2 font-medium whitespace-nowrap text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900" @click="view = 'data'">{{
								t('textEdit.showGrid')
							}}</button>
							<button type="button" class="grid size-6 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" :title="t('textEdit.dismiss')" @click="textNotice = null"><X class="size-3.5" /></button>
						</div>
						<div class="min-h-0 flex-1">
							<UiCodeView :text="shownText" :language="textLanguage" :engine="engine" :editable="textEditable" @update:text="typed" />
						</div>
					</div>
					<ResultGrid
						:row-offset="offset"
						@selection-size="size => (selectionSize = size)"
						v-else-if="result"
						ref="grid"
						:result="result"
						:engine="engine"
						:table="{ schema: props.schema, name: props.table }"
						:rows="edits.rows.value"
						:editable="edits.editable.value"
						:read-only-columns="edits.readOnlyColumns.value"
						:columns="columnMeta"
						:sort="gridSort"
						@edit="(row, col, value) => edits.setCell(row, col, value)"
						@cell-menu="cellMenu"
						@header-menu="headerMenu"
						@sort="sortBy"
						@follow="follow"
						@open-record="row => (recordRow = row)"
						@edit-cells="cells => edits.setCells(cells)"
						@undo="edits.undo()"
						@redo="edits.redo()"
						@delete-rows="rows => edits.toggleDeletes(rows)"
						@submit="submit"
						@select-row="row => (selectedRow = row)"
					/>
				</div>
				<RowPeek v-if="view === 'data' && peek && status === 'connected'" :connection-id="connection.id" :engine="engine" :target="peek" :countable="countable" @close="peek = null" />
				<ColumnProfilePanel
					v-else-if="view === 'data' && profiled && result"
					:column="profiled.column"
					:kind="profiled.kind"
					:type="profiled.type"
					:table="profileTable"
					:values="profileValues"
					:truncated="!!result.truncated"
					@close="profiled = null"
				/>
				<RecordPanel
					v-else-if="view === 'data' && recordShown !== null && result"
					:columns="result.columns"
					:row="edits.rows.value[recordShown]"
					:index="recordShown"
					:total="edits.rows.value.length"
					:meta="columnMeta"
					:editable="edits.editable.value"
					:read-only-columns="edits.readOnlyColumns.value"
					@edit="(col, value) => edits.setCell(recordShown!, col, value)"
					@move="moveRecord"
					@close="recordRow = null"
				>
					<ReferencedBy
						v-if="details && sqlTable"
						:connection-id="connection.id"
						:schema="schema"
						:keys="details.referencedBy"
						:columns="result.columns"
						:cells="edits.rows.value[recordShown].cells"
						:row-key="edits.rows.value[recordShown].key"
						:is-new="edits.isNewRow(recordShown)"
						:countable="countable"
						@open="key => followKey(key, recordShown!)"
					/>
				</RecordPanel>
			</div>

			<ResultFooter v-if="view !== 'documents'" :selection="selectionSize" :result="status === 'connected' && !error ? result : null" :loading="loading && !result" :notice="exporter.notice.value" exportable @export="exportMenu">
				<template #pager>
					<TablePager
						:offset="offset"
						:page-size="pageSize"
						:rows="result?.rows.length ?? 0"
						:has-more="!!result?.truncated"
						:total="total"
						:counting="counting"
						:loading="loading"
						:locked="edits.count.value > 0"
						@go="goToPage"
						@size="setPageSize"
						@count="countRows"
					/>
				</template>
			</ResultFooter>
		</template>
		<div v-else class="min-h-0 flex-1">
			<NotConnected v-if="status !== 'connected'" :status="status" :connection-id="connection.id" />
			<TableStructure
				v-else
				:schema="schema"
				:engine="engine"
				:shape="shape"
				:details="details"
				:error="detailsError"
				:loading="loading"
				:edit="structureEdit"
				@open-table="openStructureTable"
				@open-console="openDdlConsole"
				@edit-structure="editStructure"
			/>
		</div>
		<ChangesPreviewDialog v-if="preview" ref="previewDialog" :statements="preview" :production="production" :busy="submitting" @submit="saveChanges" @close="preview = null" />
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.tool.on {
		@apply bg-zinc-100 text-zinc-900;
	}
	.labeled {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.segment {
		@apply h-6 rounded px-2.5 text-zinc-500 transition-colors hover:text-zinc-900;
	}
	.segment.active {
		@apply bg-white text-zinc-900 shadow-xs;
	}
	.submit {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-zinc-900 px-2.5 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-zinc-800 disabled:opacity-50;
	}
</style>
