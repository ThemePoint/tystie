<script setup lang="ts">
	import { computed, ref, shallowRef, triggerRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChartColumn, ClipboardCopy, Eraser, Eye, Lock, Minus, Pencil, Redo2, Undo2 } from 'lucide-vue-next';
	import type { CellValue, Connection, ForeignKeyRef, QueryResult, TableChanges, TableDetails, TableShape } from '../../../shared/ipc';
	import { inspectable, type ProfileKind } from '../../../shared/inspect';
	import { isSqlPlatform } from '../../../shared/platforms';
	import type { QueryParams } from '../../../shared/sqlParams';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu';
	import { useExplorer } from '../../composables/useExplorer';
	import ResultGrid from '../data/ResultGrid.vue';
	import RowPeek, { type PeekTarget } from '../data/RowPeek.vue';
	import ColumnProfilePanel from '../data/ColumnProfilePanel.vue';
	import { kindOf, type ColumnMeta } from '../data/cellKinds';
	import { profileKindOf } from '../data/columnProfile';
	import { openTableFiltered, reloadTable, tableKey, whereFor } from '../data/tableLinks';
	import { useTableEdits } from '../data/useTableEdits';
	import { useEditSave } from '../data/useEditSave';
	import { pick, useResultExport } from '../data/useResultExport';
	import ChangesPreviewDialog from '../data/ChangesPreviewDialog.vue';
	import { editableColumns, editableSource, keyText, patchRows, type NotEditable, type SavedUpdate } from './consoleEditable';
	import { tableDetailsCached, tableShapeCached, traceSource, type TracedSource } from '../data/rowLinks';
	import QuickChart from './QuickChart.vue';
	import GraphView from './GraphView.vue';
	import LogLinesView from './LogLinesView.vue';
	import UiCodeView from '../ui/UiCodeView.vue';
	import { chartView, viewOf } from './quickChart';
	import { graphJson } from '../../../shared/graph';
	import { cascadeMenu, type CascadeTarget } from '../../composables/useRowCascade';
	import type { RowKey } from '../../../shared/rowCascade';
	import { shortcut } from '../../keys';

	/**
	 * A console's result: the grid with links along foreign keys (when the columns come straight from
	 * one table), column profiles and the quick chart.
	 */
	const props = defineProps<{
		connection: Connection;
		result: QueryResult;
		/** The statement behind the result. */
		sql?: string;
		/** The values its parameters were bound to. */
		params?: QueryParams;
		/** Console or file whose earlier runs are compared with. */
		docId: string;
		schema?: string;
		/** Name of the console or file (a widget's title when the chart is added to a View). */
		name?: string;
		/** The console holds an open transaction: saving edits beside it could wait for its locks. */
		transactionHeld?: boolean;
		/** Id of an element in the page's footer that shows the edit state and actions. */
		toolsTarget?: string;
	}>();
	const emit = defineEmits<{ cellMenu: [event: MouseEvent, row: number, col: number]; selectionSize: [size: { rows: number; cols: number } | null] }>();
	const { t } = useI18n();
	const { showContextMenu } = useContextMenu();
	const { statusOf, schemas } = useExplorer();
	const engine = computed(() => props.connection.engine);
	const connected = computed(() => statusOf(props.connection.id) === 'connected');

	const grid = ref<InstanceType<typeof ResultGrid> | null>(null);
	/** The result drawn as a chart ("Table | Chart" in the footer, per console). */
	const showChart = computed(() => viewOf(props.docId, props.result) === 'chart' && props.result.columns.length > 0);
	/** Loki: log lines with their labels, the default view of a log query's result. */
	const showLogs = computed(() => viewOf(props.docId, props.result) === 'logs');
	/** Cypher results (Neo4j, Memgraph): the graph and the rows as JSON instead of the grid. */
	const showGraph = computed(() => chartView(props.docId) === 'graph' && !!props.result.graph);
	const showJson = computed(() => chartView(props.docId) === 'json' && !!props.result.graph);
	const gridHidden = computed(() => showChart.value || showGraph.value || showJson.value || showLogs.value);
	const resultJson = computed(() => (showJson.value && props.result.graph ? graphJson(props.result.graph.records) : ''));
	// For copying and exporting (useGridActions): the grid's selection, none while the chart is shown.
	defineExpose({
		selection: (): { rows: number[]; cols: number[] } | null => (gridHidden.value ? null : (grid.value?.selection() ?? null)),
		copySelection: (): void => grid.value?.copySelection(),
	});

	// ---- foreign keys of a result read straight from one table ----
	const traced = shallowRef<TracedSource | null>(null);
	const shape = shallowRef<TableShape | null>(null);
	const details = shallowRef<TableDetails | null>(null);
	let traceTicket = 0;
	watch(
		() => [props.result, props.sql, connected.value] as const,
		async () => {
			const mine = ++traceTicket;
			const source = props.sql && connected.value && inspectable(engine.value) && props.result.columns.length ? traceSource(props.sql, engine.value, props.result.columns, schemas.get(props.connection.id) ?? [], props.schema) : null;
			if (!source) {
				traced.value = shape.value = details.value = null;
				return;
			}
			const [s, d] = await Promise.all([tableShapeCached(props.connection.id, source.schema, source.table), tableDetailsCached(props.connection.id, source.schema, source.table)]);
			if (mine !== traceTicket) return;
			traced.value = source;
			shape.value = s;
			details.value = d;
		},
		{ immediate: true },
	);
	/** Result column of a table column (-1: not in the result). */
	const resultIndex = (column: string): number => traced.value?.columns.indexOf(column) ?? -1;
	/** A key whose own columns are all in the result as they are. */
	const keyAt = (col: number): ForeignKeyRef | undefined => {
		const own = traced.value?.columns[col];
		if (!own) return undefined;
		return details.value?.foreignKeys.find(k => k.columns.includes(own) && k.columns.every(c => resultIndex(c) >= 0));
	};
	const columnMeta = computed<(ColumnMeta | undefined)[] | undefined>(() => {
		if (!traced.value || !shape.value) return undefined;
		return props.result.columns.map((_name, i) => {
			const own = traced.value?.columns[i];
			const column = own ? shape.value?.columns.find(c => c.name === own) : undefined;
			return column ? { type: column.type, pk: shape.value?.primaryKey.includes(column.name), fk: !!keyAt(i) } : undefined;
		});
	});

	const peek = shallowRef<PeekTarget | null>(null);
	function follow(row: number, col: number, newTab: boolean): void {
		const key = keyAt(col);
		const cells = props.result.rows[row];
		if (!key || !cells) return;
		const values = key.columns.map(c => cells[resultIndex(c)] ?? null);
		if (newTab) return openTableFiltered(props.connection.id, key.schema, key.table, whereFor(engine.value, key.otherColumns, values));
		peek.value = { schema: key.schema, table: key.table, columns: key.otherColumns, values };
		profiled.value = null;
	}

	// ---- editing a result read from one table with a primary key (see consoleEditable) ----
	/** The rows shown: the runner's result, updated in place after saving. */
	const shown = shallowRef<QueryResult>(props.result);
	const parsed = computed(() => (props.sql && isSqlPlatform(engine.value) && props.result.columns.length ? editableSource(props.sql, engine.value, props.result.columns, schemas.get(props.connection.id) ?? [], props.schema) : null));
	const editSource = computed(() => (parsed.value && 'source' in parsed.value ? parsed.value.source : null));
	const editShape = shallowRef<TableShape | null>(null);
	/** `schema|table` that editShape was loaded for. */
	const shapeOf = ref<string>('');
	watch(
		() => [editSource.value?.schema, editSource.value?.table, connected.value] as const,
		async ([schema, table, live]) => {
			editShape.value = null;
			shapeOf.value = '';
			if (!schema || !table || !live) return;
			const loaded = await tableShapeCached(props.connection.id, schema, table);
			if (editSource.value?.schema !== schema || editSource.value?.table !== table) return;
			editShape.value = loaded;
			shapeOf.value = `${schema}|${table}`;
		},
		{ immediate: true },
	);
	type EditState = { kind: 'editable'; table: string; key: string[]; readOnly: Set<number> } | { kind: 'readOnly'; reason: string } | { kind: 'checking' };
	const reasonText = (reason: NotEditable, table: string = '', columns: string[] = []): string => t(`editing.console.reasons.${reason}`, { table, columns: columns.join(', ') });
	/** Shown above the grid for SELECTs: editable or not, and why. */
	const editState = computed<EditState | null>(() => {
		const p = parsed.value;
		if (!p || !connected.value) return null;
		if ('reason' in p) return p.reason === 'other' ? null : { kind: 'readOnly', reason: reasonText(p.reason) };
		const { schema, table } = p.source;
		if (props.connection.readOnly) return { kind: 'readOnly', reason: reasonText('connection') };
		if (props.transactionHeld) return { kind: 'readOnly', reason: reasonText('transaction') };
		if (shapeOf.value !== `${schema}|${table}`) return { kind: 'checking' };
		const columns = editableColumns(p.source, editShape.value, props.result.columns);
		if ('reason' in columns) return { kind: 'readOnly', reason: reasonText(columns.reason, table, columns.missing) };
		return { kind: 'editable', table, key: editShape.value?.primaryKey ?? [], readOnly: columns.readOnly };
	});
	const editable = computed(() => editState.value?.kind === 'editable');
	// Edits are kept per console and table while the window is open (like a table page's), so a result tab shown again still has them.
	const edits = useTableEdits(
		() => `console:${props.docId}|${editSource.value?.schema ?? ''}|${editSource.value?.table ?? ''}`,
		() => shown.value,
		() => (editable.value ? editShape.value : null),
		{ readOnly: () => (editState.value?.kind === 'editable' ? editState.value.readOnly : undefined) },
	);
	// A new run starts the undo history afresh; more rows of the same run (load more, a cursor) keep it.
	watch(
		() => props.result,
		(next, previous) => {
			shown.value = next;
			const grew = !!previous && next.columns.join('\u001f') === previous.columns.join('\u001f') && next.rows.length > previous.rows.length;
			if (!grew) edits.resetHistory();
		},
	);
	/** Types, keys and value lists of editable columns, for the cell editors. */
	const editMeta = computed<(ColumnMeta | undefined)[] | undefined>(() => {
		const state = editState.value;
		if (state?.kind !== 'editable' || !editShape.value) return columnMeta.value;
		return props.result.columns.map((name, i) => {
			if (state.readOnly.has(i)) return columnMeta.value?.[i];
			const column = editShape.value?.columns.find(c => c.name === name);
			return column ? { type: column.type, pk: state.key.includes(name), fk: !!keyAt(i), ...(column.options ? { options: column.options } : {}) } : undefined;
		});
	});
	const editTarget = (): { schema: string; table: string } | null => (editable.value && editSource.value ? { schema: editSource.value.schema, table: editSource.value.table } : null);
	const { submitting, submitError, production, preview, previewDialog, showPreview, submit, saveChanges, discard } = useEditSave({
		connection: () => props.connection,
		table: editTarget,
		edits,
		saved: changes => afterSave(changes),
	});
	/** Rows looked up again after saving, at most this many per query. */
	const REFRESH_CHUNK = 200;
	/** The saved rows as the table holds them now (defaults, triggers, normalized values), updated in place; no run again. */
	async function afterSave(changes: TableChanges): Promise<void> {
		const target = editSource.value;
		const shape = editShape.value;
		const state = editState.value;
		if (!target || !shape || state?.kind !== 'editable') return;
		const pk = shape.primaryKey;
		const types = pk.map(k => shape.columns.find(c => c.name === k)?.type);
		const updates: SavedUpdate[] = changes.updates.map(u => ({ before: u.key, after: Object.fromEntries(pk.map(k => [k, k in u.values ? u.values[k] : u.key[k]])), values: u.values }));
		const matching = (key: Record<string, CellValue>): string => {
			const values = pk.map(k => key[k]);
			return whereFor(engine.value, pk, values, false, types);
		};
		const fresh = new Map<string, Record<string, CellValue>>();
		for (let i = 0; i < updates.length; i += REFRESH_CHUNK) {
			const chunk = updates.slice(i, i + REFRESH_CHUNK);
			const where = chunk.map(u => `(${matching(u.after)})`).join(' or ');
			try {
				const rows = await window.api.connections.tableRows(props.connection.id, target.schema, target.table, { where, orderBy: '' }, chunk.length, 0);
				for (const row of rows.rows) fresh.set(keyText(pk.map(k => row[rows.columns.indexOf(k)])), Object.fromEntries(rows.columns.map((c, j) => [c, row[j]])));
			} catch {
				// Then the values sent are shown.
			}
		}
		const deleted = changes.deletes.map(d => d.key);
		patchRows(shown.value, pk, updates, deleted, fresh, state.readOnly);
		triggerRef(shown);
		// An open page of the table shows the new values too (unless it has edits of its own).
		reloadTable(tableKey(props.connection.id, target.schema, target.table));
	}

	/** After "delete with dependent rows" or a key update ran: the rows shown follow (no run again). */
	function afterCascade(target: CascadeTarget, values: RowKey): void {
		const pk = editShape.value?.primaryKey ?? [];
		const state = editState.value;
		if (!pk.length || state?.kind !== 'editable') return;
		if (target.kind === 'delete') patchRows(shown.value, pk, [], target.keys, new Map(), state.readOnly);
		else patchRows(shown.value, pk, [{ before: target.key, after: { ...target.key, ...values }, values }], [], new Map(), state.readOnly);
		triggerRef(shown);
	}

	// The grid's cell menu: with editing, the actions of a table page; else the parent's (copy, export).
	const exporter = useResultExport();
	async function cellMenu(event: MouseEvent, row: number, col: number): Promise<void> {
		if (!editable.value) return emit('cellMenu', event, row, col);
		const current = edits.rows.value[row];
		const picked = grid.value?.selection();
		const cellCount = picked ? picked.rows.length * picked.cols.length : 1;
		const rowCount = picked?.rows.length ?? 1;
		const many = cellCount > 1;
		const canWrite = !edits.readOnlyColumns.value.has(col) && current?.state !== 'deleted';
		const nullable = editShape.value?.columns.find(c => c.name === props.result.columns[col])?.nullable !== false;
		// Delete with dependent rows, update key everywhere (see useRowCascade); the rows shown follow afterwards.
		const source = editSource.value;
		const cascade = cascadeMenu({
			connection: props.connection,
			schema: source?.schema ?? '',
			table: source?.table ?? '',
			shape: editShape.value,
			details: source && details.value && traced.value?.schema === source.schema && traced.value.table === source.table ? details.value : null,
			columns: props.result.columns,
			saved: r => (edits.isNewRow(r) ? undefined : shown.value.rows[r]),
			shown: r => edits.rows.value[r]?.cells,
			row,
			col,
			rows: rowCount > 1 ? (picked?.rows ?? []) : [row],
			single: !many,
			revert: (r, c) => edits.setCell(r, c, shown.value.rows[r]?.[c]),
			done: target => values => afterCascade(target, values),
			t: (key, values) => t(key, values ?? {}),
		});
		const items: ContextMenuItem[] = [
			...(many
				? [
						{ id: 'fill', label: t('data.multi.edit', { n: cellCount }), icon: Pencil, detail: shortcut('Alt-Enter') },
						{ id: 'fillNull', label: t('data.multi.null', { n: cellCount }), icon: Eraser },
						...(rowCount > 1 ? [{ id: 'deleteRows', label: t('data.multi.deleteRows', { n: rowCount }), icon: Minus, danger: true }] : []),
					]
				: [
						{ id: 'edit', label: t('data.edit.value'), icon: Pencil, enabled: canWrite },
						{ id: 'null', label: t('data.edit.setNull'), icon: Eraser, enabled: canWrite && nullable },
						...(current?.modified?.has(col) ? [{ id: 'revert', label: t('data.edit.revert'), icon: Undo2 }] : []),
						...(cascade.key ? [cascade.key] : []),
						current?.state === 'deleted' ? { id: 'delete', label: t('data.edit.undelete'), icon: Undo2 } : { id: 'delete', label: t('data.edit.deleteRow'), icon: Minus, danger: true },
					]),
			...(cascade.remove ? [cascade.remove] : []),
			{ type: 'separator' },
			{ id: 'copy', label: t('data.edit.copy'), icon: ClipboardCopy },
			...(many ? [] : exporter.vectorCopyItems(current?.cells[col])),
			...exporter.copyItems(),
		];
		const actions: Record<string, () => void> = {
			fill: () => grid.value?.editSelection(),
			fillNull: () => grid.value?.fillSelection(null),
			deleteRows: () => picked && edits.toggleDeletes(picked.rows),
			edit: () => grid.value?.startEdit(row, col),
			null: () => edits.setCell(row, col, null),
			revert: () => edits.setCell(row, col, shown.value.rows[row]?.[col]),
			delete: () => edits.toggleDelete(row),
			copy: () => grid.value?.copySelection(),
			...cascade.actions,
		};
		const choice = await showContextMenu(event, items);
		if (!choice) return;
		const cells = edits.rows.value.map(r => r.cells);
		const target = editSource.value;
		if (exporter.copyChoice(choice, props.connection, pick(shown.value, cells, grid.value?.selection() ?? null), target ? { schema: target.schema, name: target.table } : undefined, current?.cells[col])) return;
		actions[choice]?.();
	}

	// ---- column profile over the loaded rows ----
	const profiled = ref<{ column: number; kind: ProfileKind; type?: string } | null>(null);
	async function headerMenu(event: MouseEvent, col: number): Promise<void> {
		const name = props.result.columns[col];
		const items: ContextMenuItem[] = [{ id: 'profile', label: t('results.profile.action'), icon: ChartColumn }, { type: 'separator' }, { id: 'copy', label: t('data.copyColumnName'), icon: ClipboardCopy }];
		const choice = await showContextMenu(event, items);
		if (choice === 'copy') void copyToClipboard(name);
		if (choice === 'profile') openProfile(col);
	}
	function openProfile(col: number): void {
		const meta = columnMeta.value?.[col];
		profiled.value = {
			column: col,
			kind: profileKindOf(
				kindOf(
					props.result.rows.map(r => r[col] ?? null),
					meta,
				),
			),
			type: meta?.type,
		};
		peek.value = null;
	}
	const profileValues = (): (string | null)[] => (profiled.value ? props.result.rows.map(r => r[profiled.value!.column] ?? null) : []);
	// A new result: what was looked at belonged to the old one (a profile stays when the column is still there).
	watch(
		() => props.result,
		(next, previous) => {
			peek.value = null;
			if (profiled.value && previous && next.columns[profiled.value.column] !== previous.columns[profiled.value.column]) profiled.value = null;
		},
	);
</script>

<template>
	<div class="flex h-full min-h-0 flex-col">
		<!-- Editable or not (and why), and the edits' undo, discard, preview and save: in the footer of the page (`toolsTarget`). -->
		<Teleport v-if="editState && !gridHidden" defer :to="`#${toolsTarget}`" :disabled="!toolsTarget">
			<div class="flex min-w-0 shrink items-center gap-1 text-xs" data-testid="console-edit-bar">
				<span v-if="editState.kind === 'editable'" class="flex min-w-0 items-center gap-1.5 text-zinc-500" :title="t('editing.console.editableHint', { table: editState.table, key: editState.key.join(', ') })">
					<Pencil class="size-3.5 shrink-0 text-zinc-400" />
					<span class="truncate">{{ t('editing.console.editable', { table: editState.table }) }}</span>
					<span v-if="editState.readOnly.size" class="shrink-0 text-zinc-400">· {{ t('editing.console.readOnlyColumns', { n: editState.readOnly.size }, editState.readOnly.size) }}</span>
				</span>
				<span v-else-if="editState.kind === 'readOnly'" class="flex min-w-0 items-center gap-1.5 text-zinc-400" :title="editState.reason">
					<Lock class="size-3.5 shrink-0" />
					<span class="truncate">{{ t('editing.console.readOnly') }}</span>
				</span>
				<template v-if="editable && (edits.canUndo.value || edits.canRedo.value)">
					<button type="button" class="tool" :title="t('editing.undo')" :disabled="!edits.canUndo.value || submitting" @click="edits.undo()"><Undo2 class="size-3.5" /></button>
					<button type="button" class="tool" :title="t('editing.redo')" :disabled="!edits.canRedo.value || submitting" @click="edits.redo()"><Redo2 class="size-3.5" /></button>
				</template>
				<template v-if="editable && edits.count.value > 0">
					<button type="button" class="h-6 shrink-0 rounded px-2 font-medium whitespace-nowrap text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900" :disabled="submitting" @click="discard">{{
						t('data.edit.discard')
					}}</button>
					<button type="button" class="tool" :title="t('data.preview.title')" :disabled="submitting" @click="showPreview"><Eye class="size-3.5" /></button>
					<button type="button" class="submit" :disabled="submitting" :title="t('data.edit.submitHint')" @click="submit">
						{{ t(submitting ? 'data.edit.submitting' : 'data.edit.submit', { n: edits.count.value }, edits.count.value) }}
						<kbd class="font-sans text-[11px] text-zinc-400">{{ shortcut('Mod-Enter') }}</kbd>
					</button>
				</template>
				<span class="mx-1 h-4 w-px shrink-0 bg-zinc-200" />
			</div>
		</Teleport>
		<p v-if="submitError && editable" class="flex shrink-0 items-start gap-3 border-b border-zinc-200 bg-danger-soft px-3 py-2 text-xs text-danger" data-selectable>
			<span class="flex-1">{{ submitError }}</span>
			<button type="button" class="font-medium underline underline-offset-2" @click="submitError = ''">{{ t('data.edit.dismiss') }}</button>
		</p>
		<div class="flex min-h-0 flex-1">
			<div class="min-w-0 flex-1">
				<QuickChart v-if="showChart" :connection="connection" :result="result" :doc-id="docId" :sql="sql" :params="params" :schema="schema" :name="name ?? ''" />
				<LogLinesView v-else-if="showLogs" :result="result" />
				<GraphView v-else-if="showGraph && result.graph" :connection="connection" :graph="result.graph" :schema="schema" :connected="connected" />
				<div v-else-if="showJson" class="h-full bg-white" role="region" data-testid="result-json" :aria-label="t('graph.json.label')"><UiCodeView :text="resultJson" language="json" /></div>
				<ResultGrid
					v-else
					ref="grid"
					:result="shown"
					:engine="connection.engine"
					:columns="editMeta"
					:table="editSource ? { schema: editSource.schema, name: editSource.table } : undefined"
					:rows="editable ? edits.rows.value : undefined"
					:editable="editable"
					:read-only-columns="editable ? edits.readOnlyColumns.value : undefined"
					@selection-size="size => emit('selectionSize', size)"
					@cell-menu="cellMenu"
					@edit="(row, col, value) => edits.setCell(row, col, value)"
					@edit-cells="cells => edits.setCells(cells)"
					@undo="edits.undo()"
					@redo="edits.redo()"
					@delete-rows="rows => edits.toggleDeletes(rows)"
					@submit="submit"
					@header-menu="headerMenu"
					@follow="follow"
				/>
			</div>
			<RowPeek v-if="peek && !gridHidden" :connection-id="connection.id" :engine="connection.engine" :target="peek" :countable="connected" @close="peek = null" />
			<ColumnProfilePanel
				v-else-if="profiled && !gridHidden && result.columns[profiled.column] !== undefined"
				:column="result.columns[profiled.column]"
				:kind="profiled.kind"
				:type="profiled.type"
				:values="profileValues"
				:truncated="result.truncated"
				@close="profiled = null"
			/>
		</div>
		<ChangesPreviewDialog v-if="preview" ref="previewDialog" :statements="preview" :production="production" :busy="submitting" @submit="saveChanges" @close="preview = null" />
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-6 shrink-0 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800;
	}
	.submit {
		@apply inline-flex h-6 shrink-0 items-center gap-1.5 rounded bg-zinc-900 px-2 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-zinc-800 disabled:opacity-50;
	}
	.segment {
		@apply h-5 rounded px-2 text-zinc-500 transition-colors hover:text-zinc-900 disabled:opacity-40;
	}
	.segment.active {
		@apply bg-white text-zinc-900 shadow-xs;
	}
</style>
