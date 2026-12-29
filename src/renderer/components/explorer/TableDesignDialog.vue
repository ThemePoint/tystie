<script setup lang="ts">
	import { computed, nextTick, provide, reactive, ref, shallowRef, watch, type CSSProperties } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check, ChevronDown, ClipboardCopy, Info, KeyRound, Lock, Plus, TriangleAlert, Trash2, Undo2, X } from 'lucide-vue-next';
	import { commonTypes, designSupport, fkActions, type DesignColumn, type DesignPlan, type DesignStep, type TableDesign, type TableStructure } from '../../../shared/tableDesign';
	import { dialectOf, type SqlDialect } from '../../../shared/platforms';
	import { isProtected } from '../../composables/useEnvironments';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { useExplorer } from '../../composables/useExplorer';
	import { showToast } from '../../composables/useToast';
	import { useColumnCache } from '../query/columnCache';
	import { cleanError } from '../query/useStatementRunner';
	import { reloadTable, tableKey } from '../data/tableLinks';
	import EngineBadge from '../ui/EngineBadge.vue';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiCodeView from '../ui/UiCodeView.vue';
	import UiDialog from '../ui/UiDialog.vue';
	import TableDesignSections from './TableDesignSections.vue';
	import { designContextKey, emptyExtras, extrasDesign, extrasIncomplete, loadExtras, type ColumnRef, type ColumnRow } from './tableDesignForm';

	/**
	 * Creates a table (`table` null) or changes one's structure: columns, primary key, indexes. Main writes
	 * the statements for the database (shared/tableDesign); they are shown as they will run, and run only
	 * after a look at them, risky ones (dropping, changing types) after an extra confirmation.
	 */
	/**
	 * `inline`: shown as a tab's page (closing closes the tab) instead of a dialog. `preset`: a new table's
	 * name and columns to start from (the data import's "table from file"); `created` then reports the
	 * new table instead of opening it.
	 */
	const props = defineProps<{ connectionId: string; schema: string; table: string | null; inline?: boolean; preset?: { table: string; columns: DesignColumn[]; primaryKey: string[] } }>();
	const emit = defineEmits<{ close: []; created: [name: string] }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const close = (): void => (props.inline ? emit('close') : dialog.value?.close());

	const connection = computed(() => explorer.connections.value.find(c => c.id === props.connectionId));
	const engine = computed(() => connection.value?.engine ?? 'postgres');
	const dialect = computed(() => dialectOf(engine.value));
	const creating = props.table === null;
	const support = computed(() => (connection.value ? designSupport(connection.value.engine) : undefined));
	const readOnly = computed(() => !!connection.value?.readOnly);
	const production = computed(() => isProtected(connection.value));
	const types = computed(() => commonTypes(engine.value));
	/** Primary keys of an existing table can change only where the database allows it. */
	const keyEditable = computed(() => creating || !!support.value?.changePrimaryKey);
	const showSchema = computed(() => dialect.value !== 'sqlite');

	// ---- the form ----
	interface IndexRow {
		key: number;
		from?: string;
		name: string;
		/** Keys of ColumnRow (new indexes) or the database's column names (existing ones). */
		columns: (number | string)[];
		unique: boolean;
		dropped: boolean;
		definition?: string;
	}
	let nextKey = 1;
	const tableName = ref<string>(creating ? '' : (props.table ?? ''));
	const columns = reactive<ColumnRow[]>([]);
	const indexes = reactive<IndexRow[]>([]);
	/** Primary key columns (ColumnRow keys) in key order. */
	const keyColumns = ref<number[]>([]);
	const structure = ref<TableStructure | null>(null);
	const loadError = ref<string>('');
	const loading = ref<boolean>(!creating);
	/** Foreign keys, constraints, triggers, comments and options (TableDesignSections). */
	const extras = reactive(emptyExtras());

	function addColumn(): void {
		const first = creating && columns.length === 0;
		const row: ColumnRow = { key: nextKey++, name: first ? 'id' : '', type: first ? (types.value[0] ?? '') : '', nullable: !first, default: '', dropped: false, comment: '' };
		columns.push(row);
		if (first) keyColumns.value.push(row.key);
	}
	/** From the button: the new row's name gets the focus. */
	async function addColumnAndFocus(): Promise<void> {
		addColumn();
		await nextTick();
		focusCell(columns.length - 1, 'name');
	}

	async function load(): Promise<void> {
		if (creating && props.preset) {
			tableName.value = props.preset.table;
			for (const c of props.preset.columns) columns.push({ key: nextKey++, name: c.name, type: c.type, nullable: c.nullable, default: c.default, dropped: false, comment: c.comment ?? '' });
			keyColumns.value = props.preset.primaryKey.map(name => columns.find(c => c.name === name)?.key ?? -1).filter(k => k > 0);
			for (const row of columns) if (keyColumns.value.includes(row.key)) row.nullable = false;
			return;
		}
		if (creating) {
			addColumn();
			return;
		}
		try {
			const response = await window.api.connections.tableDesign(props.connectionId, { op: 'read', schema: props.schema, table: props.table ?? '' });
			if (response.op !== 'read') return;
			structure.value = response.structure;
			for (const c of response.structure.columns)
				columns.push({
					key: nextKey++,
					from: c.name,
					name: c.name,
					type: c.type,
					nullable: c.nullable,
					default: c.default ?? '',
					dropped: false,
					identity: c.identity,
					identityByDefault: c.identityByDefault,
					generated: c.generated,
					...(c.generated && c.expression !== undefined ? { computed: { expression: c.expression, stored: !!c.stored } } : {}),
					comment: c.comment ?? '',
				});
			keyColumns.value = response.structure.primaryKey.map(name => columns.find(c => c.from === name)?.key ?? -1).filter(k => k > 0);
			for (const i of response.structure.indexes) indexes.push({ key: nextKey++, from: i.name, name: i.name, columns: [...i.columns], unique: i.unique, dropped: false, definition: i.definition });
			loadExtras(
				extras,
				response.structure,
				name => columns.find(c => c.from === name)?.key ?? name,
				() => nextKey++,
			);
		} catch (err) {
			loadError.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	void load();

	const live = computed(() => columns.filter(c => !c.dropped));
	const isKey = (row: ColumnRow): boolean => keyColumns.value.includes(row.key);
	function toggleKey(row: ColumnRow): void {
		if (isKey(row)) keyColumns.value = keyColumns.value.filter(k => k !== row.key);
		else {
			keyColumns.value = [...keyColumns.value, row.key];
			// Key columns are never NULL; where nullability can not change, the database decides.
			if (!row.from || support.value?.changeNullable) row.nullable = false;
		}
	}
	function dropColumn(row: ColumnRow): void {
		if (!row.from) columns.splice(columns.indexOf(row), 1);
		else row.dropped = true;
		keyColumns.value = keyColumns.value.filter(k => k !== row.key);
		for (const i of indexes) if (!i.from) i.columns = i.columns.filter(k => k !== row.key);
		// Existing foreign keys and unique constraints on the column go with it; new ones lose the column.
		for (const k of extras.foreignKeys)
			if (k.pairs.some(p => p.local === row.key)) {
				if (k.from !== undefined) k.dropped = true;
				else k.pairs = k.pairs.map(p => (p.local === row.key ? { ...p, local: null } : p));
			}
		for (const u of extras.uniques)
			if (u.columns.includes(row.key)) {
				if (u.from !== undefined) u.dropped = true;
				else u.columns = u.columns.filter(k => k !== row.key);
			}
		for (const tr of extras.triggers) tr.updateOf = tr.updateOf.filter(k => k !== row.key);
	}
	function restoreColumn(row: ColumnRow): void {
		row.dropped = false;
		if (structure.value?.primaryKey.includes(row.from ?? '')) keyColumns.value = structure.value.primaryKey.map(name => columns.find(c => c.from === name && !c.dropped)?.key ?? -1).filter(k => k > 0);
	}

	/** What may change in an existing column (new columns: everything). */
	const can = (row: ColumnRow, what: 'name' | 'type' | 'nullable' | 'default' | 'drop' | 'expression'): boolean => {
		// Computed and identity columns get their values elsewhere.
		if (what === 'default' && (row.computed || row.newIdentity)) return false;
		if (!row.from) return what !== 'nullable' || !row.newIdentity;
		const s = support.value;
		if (!s) return false;
		if (what === 'name') return s.renameColumn;
		if (what === 'drop') return s.dropColumn;
		// An existing computed column: its expression where the database told it (SQLite can only drop it).
		if (what === 'expression') return !!row.computed && !!s.generatedColumns && dialect.value !== 'sqlite';
		if (row.generated) return false;
		if (row.identity) return what === 'type' && s.changeType && ['postgres', 'mysql'].includes(dialect.value);
		return what === 'type' ? s.changeType : what === 'nullable' ? s.changeNullable : s.changeDefault;
	};
	const changed = (row: ColumnRow): boolean => {
		const old = structure.value?.columns.find(c => c.name === row.from);
		const exprChanged = !!row.computed && (row.computed.expression !== (old?.expression ?? '') || row.computed.stored !== !!old?.stored);
		return !!old && (old.name !== row.name || old.type !== row.type || old.nullable !== row.nullable || (old.default ?? '') !== row.default || (old.comment ?? '') !== row.comment || exprChanged);
	};
	/** Marks of an edit: the left edge of a row says what happens to it. New tables have nothing to compare with. */
	const stateOf = (row: { from?: string; dropped: boolean }, isChanged = false): 'new' | 'changed' | 'dropped' | null => (creating ? null : row.dropped ? 'dropped' : !row.from ? 'new' : isChanged ? 'changed' : null);

	/** Fields left empty after a visit get the invalid mark; a row just added does not. */
	const touched = reactive(new Set<string>());
	const invalid = (row: ColumnRow, field: 'name' | 'type'): boolean => touched.has(`${row.key}:${field}`) && !row[field].trim();

	function addIndex(): void {
		const base = tableName.value.trim() || 'table';
		let n = indexes.length + 1;
		while (indexes.some(i => i.name === `${base}_idx${n}`)) n++;
		indexes.push({ key: nextKey++, name: `${base}_idx${n}`, columns: [], unique: false, dropped: false });
	}
	function toggleIndexColumn(index: IndexRow, row: ColumnRow): void {
		index.columns = index.columns.includes(row.key) ? index.columns.filter(k => k !== row.key) : [...index.columns, row.key];
	}
	function removeIndex(index: IndexRow): void {
		if (index.from) index.dropped = true;
		else indexes.splice(indexes.indexOf(index), 1);
	}
	/** A column key → its name now; a dropped column has none (a name string stays as it is). */
	const nameOf = (key: ColumnRef): string => (typeof key === 'string' ? key : (columns.find(c => c.key === key && !c.dropped)?.name ?? ''));
	const comments = computed(() => !!support.value?.comments);

	const design = computed<TableDesign>(() => ({
		schema: props.schema,
		table: tableName.value,
		columns: live.value.map(c => ({
			...(c.from !== undefined ? { from: c.from } : {}),
			name: c.name,
			type: c.type,
			nullable: c.newIdentity ? false : c.nullable,
			default: c.computed || c.newIdentity ? '' : c.default,
			...(comments.value ? { comment: c.comment } : {}),
			...(c.computed ? { generated: { expression: c.computed.expression, stored: c.computed.stored } } : {}),
			...(c.newIdentity && !c.from ? { identity: c.newIdentity } : {}),
		})),
		primaryKey: keyColumns.value.map(k => live.value.find(c => c.key === k)?.name).filter((n): n is string => n !== undefined),
		indexes: indexes.filter(i => !i.dropped).map(i => ({ ...(i.from !== undefined ? { from: i.from } : {}), name: i.name, columns: i.columns.map(nameOf).filter(Boolean), unique: i.unique })),
		...extrasDesign(extras, support.value, nameOf, fkActions(engine.value).deferrable),
	}));

	provide(designContextKey, {
		connectionId: props.connectionId,
		schema: props.schema,
		creating,
		engine,
		dialect,
		support,
		readOnly,
		tableName,
		columns,
		live,
		structure,
		extras,
		nextKey: () => nextKey++,
		nameOf,
		renamed: name => columns.find(c => c.from === name)?.name ?? name,
	});

	// ---- section navigation ----
	const pane = ref<HTMLElement | null>(null);
	const sections = computed<{ id: string; count: number | null }[]>(() => {
		const s = support.value;
		const n = <T extends { dropped: boolean }>(rows: T[]): number => rows.filter(r => !r.dropped).length;
		return [
			{ id: 'columns', count: live.value.length },
			...(s?.indexes ? [{ id: 'indexes', count: n(indexes) }] : []),
			...(s?.foreignKeys ? [{ id: 'relations', count: n(extras.foreignKeys) }] : []),
			...(s?.checks || s?.uniques ? [{ id: 'constraints', count: n(extras.checks) + n(extras.uniques) }] : []),
			...(s?.triggers ? [{ id: 'triggers', count: n(extras.triggers) }] : []),
			...(s?.comments || s?.tableOptions ? [{ id: 'options', count: null }] : []),
		];
	});
	/** Sticky at the very top of the pane (the pane then has no top padding, so nothing shows above it). */
	const hasNav = computed(() => !loading.value && !loadError.value && sections.value.length > 2);
	const activeSection = ref<string>('columns');
	const sectionEl = (id: string): HTMLElement | null => pane.value?.querySelector<HTMLElement>(`[data-section="${id}"]`) ?? null;
	function goTo(id: string): void {
		sectionEl(id)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
		activeSection.value = id;
	}
	/** The section whose head has passed the navigation; at the end of the page the last one. */
	function onPaneScroll(): void {
		closeSuggest();
		const p = pane.value;
		if (!p) return;
		const ids = sections.value.map(s => s.id);
		if (p.scrollTop + p.clientHeight >= p.scrollHeight - 4) {
			activeSection.value = ids[ids.length - 1];
			return;
		}
		const line = p.getBoundingClientRect().top + 56;
		let current = ids[0];
		for (const id of ids) if ((sectionEl(id)?.getBoundingClientRect().top ?? Infinity) <= line) current = id;
		activeSection.value = current;
	}

	// ---- type and default suggestions: one list, under the cell being edited ----
	/** Defaults people reach for, per dialect and kind of type; anything else can be typed. */
	function defaultExamples(d: SqlDialect, type: string): string[] {
		const ty = type.toLowerCase();
		const kind = /bool|^bit\b|tinyint\(1\)/.test(ty)
			? 'bool'
			: /uuid|uniqueidentifier|raw\(16\)/.test(ty)
				? 'uuid'
				: /json/.test(ty)
					? 'json'
					: /date|time/.test(ty)
						? 'time'
						: /int|num|dec|real|double|float|serial|money/.test(ty)
							? 'number'
							: /char|text|clob|string|enum/.test(ty)
								? 'text'
								: ty
									? 'other'
									: 'any';
		const time: Partial<Record<SqlDialect, string[]>> = {
			postgres: ['now()', 'CURRENT_TIMESTAMP', 'CURRENT_DATE'],
			mysql: ['CURRENT_TIMESTAMP', 'CURRENT_TIMESTAMP(3)'],
			sqlserver: ['SYSDATETIME()', 'GETDATE()', 'SYSUTCDATETIME()'],
			oracle: ['SYSTIMESTAMP', 'SYSDATE', 'CURRENT_TIMESTAMP'],
			duckdb: ['current_timestamp', 'now()', 'current_date'],
			sqlite: ['CURRENT_TIMESTAMP', 'CURRENT_DATE'],
		};
		const uuid: Partial<Record<SqlDialect, string[]>> = { postgres: ['gen_random_uuid()'], mysql: ['(UUID())'], sqlserver: ['NEWID()', 'NEWSEQUENTIALID()'], oracle: ['SYS_GUID()'], duckdb: ['uuid()'] };
		const bool = d === 'postgres' || d === 'duckdb' ? ['false', 'true'] : d === 'oracle' ? ['FALSE', 'TRUE'] : ['0', '1'];
		const text = d === 'oracle' ? ["'open'"] : ["'open'", "''"];
		switch (kind) {
			case 'bool':
				return bool;
			case 'uuid':
				return uuid[d] ?? [];
			case 'json':
				return d === 'mysql' ? ['(JSON_OBJECT())', '(JSON_ARRAY())'] : ["'{}'", "'[]'"];
			case 'time':
				return time[d] ?? [];
			case 'number':
				return ['0', '1'];
			case 'text':
				return text;
			case 'any':
				return ['0', "'open'", ...(time[d] ?? []).slice(0, 1)];
			default:
				return [];
		}
	}

	type SuggestField = 'type' | 'default';
	/** `all`: opened by a click or Alt+↓, so the whole list shows; typing filters it. */
	const suggest = shallowRef<{ row: ColumnRow; field: SuggestField; el: HTMLInputElement; all: boolean } | null>(null);
	const suggestActive = ref<number>(-1);
	const suggestStyle = ref<CSSProperties>({});
	const suggestions = computed<string[]>(() => {
		const s = suggest.value;
		if (!s) return [];
		const all = s.field === 'type' ? types.value : s.row.computed || s.row.newIdentity ? [] : defaultExamples(dialect.value, s.row.type);
		const needle = s.row[s.field].trim().toLowerCase();
		if (s.all || !needle || all.some(x => x.toLowerCase() === needle)) return all;
		const hits = all.filter(x => x.toLowerCase().includes(needle));
		// varchar(32) is no suggestion, but varchar(255) is the same type with another length.
		const base = needle.split('(')[0].trim();
		return hits.length || !base ? hits : all.filter(x => x.toLowerCase().startsWith(base));
	});
	/** The default list explains the syntax at its top, as long as nothing typed has filtered it away. */
	const showDefaultHint = computed(() => suggest.value?.field === 'default' && !suggest.value.row.computed && !suggest.value.row.newIdentity && (suggestions.value.length > 0 || !suggest.value.row.default.trim()));

	// ---- what fills a new column: a default, an expression (computed) or an identity; chosen at the top of the default list ----
	type ColumnKind = 'plain' | 'computed' | 'identityAlways' | 'identityDefault';
	const kindOf = (row: ColumnRow): ColumnKind => (row.computed ? 'computed' : row.newIdentity === 'always' ? 'identityAlways' : row.newIdentity === 'default' ? 'identityDefault' : 'plain');
	const kindOptions = computed<ColumnKind[]>(() => {
		const s = suggest.value;
		const sup = support.value;
		if (!s || s.field !== 'default' || s.row.from !== undefined || !sup || readOnly.value) return [];
		const all: ColumnKind[] = ['plain'];
		if (sup.generatedColumns) all.push('computed');
		if (sup.identityColumns) all.push('identityAlways');
		if (sup.identityColumns === 'both') all.push('identityDefault');
		return all.length > 1 ? all.filter(k => k !== kindOf(s.row)) : [];
	});
	/** Stored where the database has it; SQLite adds virtual ones to an existing table only. */
	const storedByDefault = (): boolean => {
		const g = support.value?.generatedColumns;
		return !!g && g.stored && !(dialect.value === 'sqlite' && !creating);
	};
	const canToggleStored = (row: ColumnRow): boolean => {
		const g = support.value?.generatedColumns;
		return !readOnly.value && !!row.computed && !!g && g.stored && g.virtual && (!row.from || can(row, 'expression')) && !(dialect.value === 'sqlite' && !creating);
	};
	async function setKind(row: ColumnRow, kind: ColumnKind): Promise<void> {
		closeSuggest();
		row.computed = kind === 'computed' ? { expression: '', stored: storedByDefault() } : undefined;
		row.newIdentity = kind === 'identityAlways' ? 'always' : kind === 'identityDefault' ? 'default' : undefined;
		if (row.computed || row.newIdentity) row.default = '';
		if (row.newIdentity) row.nullable = false;
		await nextTick();
		if (row.computed) focusCell(columns.indexOf(row), 'default');
	}
	watch(suggestions, () => (suggestActive.value = -1));

	function openSuggest(row: ColumnRow, field: SuggestField, event: Event, all: boolean = false): void {
		const el = event.target as HTMLInputElement;
		if (el.disabled || el.readOnly) return;
		const box = el.getBoundingClientRect();
		const width = Math.max(box.width, field === 'default' ? 280 : 200);
		const below = window.innerHeight - box.bottom - 8;
		suggestStyle.value = {
			left: `${Math.min(box.left, window.innerWidth - width - 8)}px`,
			width: `${width}px`,
			...(below >= 220 || below >= box.top ? { top: `${box.bottom + 4}px`, maxHeight: `${Math.min(264, below)}px` } : { bottom: `${window.innerHeight - box.top + 4}px`, maxHeight: `${Math.min(264, box.top - 8)}px` }),
		};
		if (suggest.value?.el !== el) suggestActive.value = -1;
		suggest.value = { row, field, el, all };
	}
	const closeSuggest = (): void => void (suggest.value = null);
	async function pick(value: string): Promise<void> {
		const s = suggest.value;
		if (!s) return;
		s.row[s.field] = value;
		closeSuggest();
		await nextTick();
		// Length and precision are selected, ready to be typed over: varchar(|255|), numeric(|10,2|).
		const open = value.indexOf('(');
		const close = value.lastIndexOf(')');
		if (s.field === 'type' && open > 0 && close > open + 1 && /^[\d\s,]+$|^\d+ CHAR$/.test(value.slice(open + 1, close))) s.el.setSelectionRange(open + 1, close);
	}

	// ---- keyboard: the grid moves like a spreadsheet; Enter never runs anything ----
	type Cell = 'name' | 'type' | 'default';
	const grid = ref<HTMLElement | null>(null);
	function focusCell(row: number, cell: Cell): boolean {
		const el = grid.value?.querySelector<HTMLInputElement>(`input[data-cell="${cell}"][data-row="${row}"]`);
		if (!el || el.disabled) return false;
		el.focus();
		el.select();
		return true;
	}
	function onCellKeydown(event: KeyboardEvent, row: ColumnRow, index: number, cell: Cell): void {
		const open = suggest.value?.el === event.target && (suggestions.value.length > 0 || showDefaultHint.value || kindOptions.value.length > 0);
		if (open) {
			// The kinds come first in the list, then the suggestions.
			const kinds = kindOptions.value.length;
			const n = kinds + suggestions.value.length;
			if (event.key === 'ArrowDown' && n) {
				event.preventDefault();
				suggestActive.value = (suggestActive.value + 1) % n;
				return;
			}
			if (event.key === 'ArrowUp' && n) {
				event.preventDefault();
				suggestActive.value = suggestActive.value <= 0 ? n - 1 : suggestActive.value - 1;
				return;
			}
			if (event.key === 'Enter' && suggestActive.value >= 0) {
				event.preventDefault();
				if (suggestActive.value < kinds) void setKind(row, kindOptions.value[suggestActive.value]);
				else void pick(suggestions.value[suggestActive.value - kinds]);
				return;
			}
			if (event.key === 'Escape') {
				// Only the list closes, not the dialog.
				event.preventDefault();
				event.stopPropagation();
				closeSuggest();
				return;
			}
		}
		if (event.key === 'ArrowDown' && event.altKey && cell !== 'name') {
			event.preventDefault();
			openSuggest(row, cell, event, true);
			return;
		}
		const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' || event.key === 'Enter' ? 1 : 0;
		if (!step) return;
		event.preventDefault();
		closeSuggest();
		for (let i = index + step; i >= 0 && i < columns.length; i += step) if (focusCell(i, cell)) return;
	}
	function onCellBlur(row: ColumnRow, cell: Cell): void {
		if (cell !== 'default') touched.add(`${row.key}:${cell}`);
		closeSuggest();
	}

	// ---- preview: main writes the statements, the same way it runs them ----
	const plan = ref<DesignPlan | null>(null);
	const previewError = ref<string>('');
	let previewTimer: ReturnType<typeof setTimeout> | undefined;
	let previewRun = 0;
	/** A preview is on its way: what is shown may be for an older state of the form, so nothing runs. */
	const pending = ref<boolean>(false);
	/** Names and types still missing: no statements yet, and no error for what is simply not typed yet. */
	const incomplete = computed(
		() =>
			!tableName.value.trim() ||
			live.value.some(c => !c.name.trim() || (!c.type.trim() && !(c.computed && dialect.value === 'sqlserver')) || (c.computed && !c.computed.expression.trim())) ||
			indexes.some(i => !i.from && (!i.name.trim() || i.columns.length === 0)) ||
			extrasIncomplete(extras, !!(support.value?.triggers && support.value.triggers.functions)),
	);
	watch(
		[design, loading],
		() => {
			clearTimeout(previewTimer);
			if (loading.value || loadError.value || readOnly.value) return;
			const run = ++previewRun;
			if (incomplete.value) {
				pending.value = false;
				plan.value = null;
				previewError.value = '';
				return;
			}
			pending.value = true;
			previewTimer = setTimeout(async () => {
				try {
					const response = await window.api.connections.tableDesign(props.connectionId, { op: 'preview', create: creating, design: JSON.parse(JSON.stringify(design.value)) as TableDesign });
					if (run !== previewRun || response.op === 'read') return;
					plan.value = response.plan;
					previewError.value = '';
				} catch (err) {
					if (run !== previewRun) return;
					plan.value = null;
					previewError.value = cleanError(err);
				} finally {
					if (run === previewRun) pending.value = false;
				}
			}, 200);
		},
		{ deep: true, immediate: true },
	);
	const statements = computed(() => plan.value?.steps ?? []);
	const sqlText = computed(() => statements.value.map(s => `${s.sql};`).join('\n\n'));
	// ---- the SQL panel under the form: open by default, its height dragged and kept for next time ----
	const SQL_HEIGHT_KEY = 'tystie.designSqlHeight';
	const sqlOpen = ref<boolean>(true);
	const sqlHeight = ref<number>(Math.min(600, Math.max(120, Number(localStorage.getItem(SQL_HEIGHT_KEY)) || 240)));
	/** Something to show: statements, an error of the preview, or notes and risks. */
	const hasSqlContent = computed(() => !!sqlText.value || !!previewError.value || risks.value.length > 0 || notes.value.length > 0 || !!error.value);
	function startSqlResize(event: PointerEvent): void {
		const startY = event.clientY;
		const start = sqlHeight.value;
		const move = (e: PointerEvent): void => void (sqlHeight.value = Math.min(Math.max(120, start + startY - e.clientY), Math.round(window.innerHeight * 0.7)));
		const up = (): void => {
			window.removeEventListener('pointermove', move);
			window.removeEventListener('pointerup', up);
			localStorage.setItem(SQL_HEIGHT_KEY, String(sqlHeight.value));
		};
		window.addEventListener('pointermove', move);
		window.addEventListener('pointerup', up);
	}
	const risks = computed(() => statements.value.filter((s): s is DesignStep & { risk: NonNullable<DesignStep['risk']> } => !!s.risk));
	const destructive = computed(() => risks.value.some(r => r.risk !== 'changeType'));
	/** Risks of the columns and indexes have their texts under tableDesign, the newer ones under tableDesignMore. */
	const OLD_RISKS = ['dropColumn', 'dropIndex', 'dropPrimaryKey', 'changeType'];
	const riskText = (r: DesignStep & { risk: NonNullable<DesignStep['risk']> }): string =>
		r.risk === 'dropColumn' && r.replace
			? t('tableDesignMore.risk.recreateColumn', { name: r.subject ?? '' })
			: OLD_RISKS.includes(r.risk)
				? t(`tableDesign.risk.${r.risk}`, { name: r.subject ?? '' })
				: t(`tableDesignMore.risk.${r.risk}${r.replace ? 'Replace' : ''}`, { name: r.subject ?? '' });
	/** Shown, not confirmed: what may fail on the rows already there. */
	const notes = computed(() => [...new Set(statements.value.filter(s => s.note).map(s => t(`tableDesignMore.note.${s.note}`, { name: s.subject ?? '' })))]);

	// ---- run ----
	const accepted = ref<boolean>(false);
	const typed = ref<string>('');
	// A new risk needs a new confirmation; typing elsewhere does not take it back.
	watch(
		() => risks.value.map(r => `${r.risk}:${r.subject ?? ''}`).join('|'),
		() => (accepted.value = false),
	);
	const confirmed = computed(() => (!risks.value.length || accepted.value) && (!production.value || typed.value.trim() === tableName.value.trim()));
	const busy = ref<boolean>(false);
	const error = ref<string>('');
	const runnable = computed(() => !readOnly.value && !busy.value && !pending.value && !incomplete.value && !!plan.value && statements.value.length > 0 && confirmed.value);

	async function submit(): Promise<void> {
		if (!runnable.value || !plan.value) return;
		busy.value = true;
		error.value = '';
		const name = tableName.value.trim();
		try {
			await window.api.connections.tableDesign(props.connectionId, { op: 'apply', create: creating, design: JSON.parse(JSON.stringify(design.value)) as TableDesign, expected: plan.value.steps.map(s => s.sql) });
		} catch (err) {
			error.value = cleanError(err);
			busy.value = false;
			// Without a transaction part of it may have run: the form starts again from what the table is now.
			if (!creating && !plan.value.transactional) {
				reloadTable(tableKey(props.connectionId, props.schema, name));
				columns.splice(0);
				indexes.splice(0);
				Object.assign(extras, emptyExtras());
				keyColumns.value = [];
				loading.value = true;
				await load();
			}
			void explorer.refresh(props.connectionId);
			return;
		}
		useColumnCache().delete(props.connectionId);
		await explorer.refresh(props.connectionId);
		showToast(t(creating ? 'tableDesign.created' : 'tableDesign.saved', { name }), 'success', 2500);
		if (!creating) reloadTable(tableKey(props.connectionId, props.schema, name));
		// The new table opens. A tab goes back to its table, where the structure shows the change.
		if (creating && props.preset) emit('created', name);
		else if (creating || props.inline) explorer.selectTable({ connectionId: props.connectionId, schema: props.schema, table: name });
		close();
	}
	const copy = (): Promise<boolean> => copyToClipboard(sqlText.value);
	const edge: Record<'new' | 'changed' | 'dropped', string> = {
		new: 'shadow-[inset_2px_0_0_var(--color-emerald-500)]',
		changed: 'shadow-[inset_2px_0_0_var(--color-amber-500)]',
		dropped: 'shadow-[inset_2px_0_0_var(--color-rose-500)]',
	};
	/** `varchar(255)` → `varchar` and `(255)`: the parameters read quieter in the list. */
	const typeParts = (type: string): [string, string] => {
		const i = type.indexOf('(');
		return i > 0 ? [type.slice(0, i), type.slice(i)] : [type, ''];
	};
</script>

<template>
	<component
		:is="inline ? 'div' : UiDialog"
		ref="dialog"
		v-bind="
			inline
				? { class: 'flex h-full min-h-0 flex-col' }
				: {
						bare: true,
						title: creating ? t('tableDesign.createTitle', { schema: showSchema ? schema : '' }) : t('tableDesign.editTitle', { name: table ?? '' }),
						closeLabel: t('tableDesign.cancel'),
						width: 'max-w-[1240px] h-[min(820px,calc(100vh-48px))]',
						onClose: () => emit('close'),
					}
		"
	>
		<!-- Enter in a field does not run anything: only the button does. -->
		<form class="flex min-h-0 flex-1 flex-col" @submit.prevent>
			<!-- ---- header: what is being edited ---- -->
			<header class="flex h-14 shrink-0 items-center gap-3 border-b border-zinc-100 pr-3 pl-5">
				<template v-if="creating">
					<h2 class="shrink-0 text-sm font-medium">{{ t('tableDesign.newTable') }}</h2>
					<label class="name-field">
						<span class="sr-only">{{ t('tableDesign.tableName') }}</span>
						<span v-if="showSchema" class="shrink-0 pl-2.5 text-zinc-400" aria-hidden="true">{{ schema }}.</span>
						<input
							v-model="tableName"
							class="h-full min-w-0 flex-1 bg-transparent pr-2.5 outline-none placeholder:text-zinc-400"
							:class="showSchema ? 'pl-px' : 'pl-2.5'"
							spellcheck="false"
							maxlength="128"
							:placeholder="dialect === 'oracle' ? 'ORDERS' : 'orders'"
							:aria-label="t('tableDesign.tableName')"
							autofocus
						/>
					</label>
				</template>
				<h2 v-else class="flex min-w-0 items-baseline gap-2 text-sm font-medium">
					<span class="shrink-0">{{ t('tableDesign.structure') }}</span>
					<span class="truncate font-mono text-[13px] font-normal" data-selectable
						><span v-if="showSchema" class="text-zinc-400">{{ schema }}.</span>{{ table }}</span
					>
				</h2>
				<span v-if="connection" class="ml-auto flex min-w-0 items-center gap-2 text-xs text-zinc-500">
					<EngineBadge :engine="connection.engine" />
					<span class="truncate">{{ connection.name }}</span>
				</span>
				<button
					type="button"
					:class="connection ? 'ml-2' : 'ml-auto'"
					class="grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800"
					:title="t('tableDesign.cancel')"
					@click="close()"
				>
					<X class="size-4" />
				</button>
			</header>

			<div class="flex min-h-0 flex-1 flex-col">
				<!-- ---- top: the form, full width ---- -->
				<div ref="pane" class="min-h-0 flex-1 overflow-y-auto px-5 pb-6" :class="hasNav ? 'pt-0' : 'pt-4'" @scroll.passive="onPaneScroll">
					<!-- sections of a long page: a jump to each, the one in view marked -->
					<nav v-if="hasNav" class="sticky top-0 z-20 -mx-5 mb-4 flex h-10 shrink-0 items-stretch gap-4 border-b border-zinc-200 bg-white px-5 text-xs" :aria-label="t('tableDesignMore.nav.label')">
						<button
							v-for="sec in sections"
							:key="sec.id"
							type="button"
							class="-mb-px inline-flex items-center gap-1.5 border-b-2 outline-none transition-colors focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-zinc-400"
							:class="activeSection === sec.id ? 'border-zinc-900 text-zinc-900' : 'border-transparent text-zinc-500 hover:text-zinc-800'"
							:aria-current="activeSection === sec.id ? 'true' : undefined"
							@click="goTo(sec.id)"
						>
							{{ t(`tableDesignMore.nav.${sec.id}`) }}<span v-if="sec.count !== null" class="font-mono text-[11px] text-zinc-400 tabular-nums">{{ sec.count }}</span>
						</button>
					</nav>
					<ul v-if="readOnly || support?.limits.length" class="mb-4 flex flex-col gap-1.5 text-xs leading-relaxed text-zinc-500">
						<li v-if="readOnly" class="flex gap-2"><Lock class="mt-0.5 size-3.5 shrink-0" /> {{ t('tableDesign.readOnly') }}</li>
						<li v-for="limit in support?.limits ?? []" :key="limit" class="flex gap-2"><Info class="mt-0.5 size-3.5 shrink-0" /> {{ t(`tableDesign.limits.${limit}`) }}</li>
					</ul>

					<p v-if="loading" class="py-10 text-center text-xs text-zinc-400">{{ t('tableDesign.loading') }}</p>
					<p v-else-if="loadError" class="field-error" data-selectable>{{ loadError }}</p>
					<template v-else>
						<!-- columns -->
						<section class="scroll-mt-12" data-section="columns">
							<div class="section-head">
								<h3>{{ t('tableDesign.columns') }}</h3>
								<span class="font-mono text-zinc-400 tabular-nums">{{ live.length }}</span>
								<button v-if="!readOnly" type="button" class="add-button" @click="addColumnAndFocus"><Plus class="size-3.5" /> {{ t('tableDesign.addColumn') }}</button>
							</div>
							<div ref="grid" class="overflow-hidden rounded-lg border border-zinc-200" role="table" :aria-label="t('tableDesign.columns')">
								<div class="column-grid h-7 border-b border-zinc-200 bg-zinc-50 text-[11px] text-zinc-500" role="row">
									<span class="grid place-items-center" role="columnheader" :title="t('tableDesign.primaryKey')"
										><KeyRound class="size-3.5" /><span class="sr-only">{{ t('tableDesign.primaryKey') }}</span></span
									>
									<span class="px-3" role="columnheader">{{ t('tableDesign.name') }}</span>
									<span class="px-3" role="columnheader">{{ t('tableDesign.type') }}</span>
									<span class="text-center" role="columnheader">{{ t('tableDesign.nullable') }}</span>
									<span class="px-3" role="columnheader">{{ t('tableDesign.default') }}</span>
									<span role="columnheader"></span>
								</div>
								<div
									v-for="(row, i) in columns"
									:key="row.key"
									class="group column-grid h-8 border-b border-zinc-100 last:border-b-0"
									:class="[stateOf(row, changed(row)) ? edge[stateOf(row, changed(row))!] : '', row.dropped ? 'bg-zinc-50/60' : 'hover:bg-zinc-50/60']"
									role="row"
								>
									<template v-if="row.dropped">
										<span></span>
										<span class="truncate px-3 font-mono text-xs text-zinc-400 line-through" data-selectable>{{ row.from }}</span>
										<span class="truncate px-3 font-mono text-xs text-zinc-400 line-through">{{ row.type }}</span>
										<span></span>
										<span class="truncate px-3 text-[11px] text-zinc-400">{{ t('tableDesign.dropped') }}</span>
										<span class="flex justify-end pr-1">
											<button type="button" class="row-action text-zinc-600" :title="t('tableDesign.restore')" @click="restoreColumn(row)"
												><Undo2 class="size-3.5" /><span class="sr-only">{{ t('tableDesign.restore') }}</span></button
											>
										</span>
									</template>
									<template v-else>
										<span class="grid place-items-center">
											<button
												type="button"
												class="relative grid size-6 place-items-center rounded-md transition-[color,background-color,opacity] hover:bg-zinc-100 disabled:hover:bg-transparent"
												:class="isKey(row) ? 'text-zinc-900' : keyEditable ? 'text-zinc-400 opacity-0 group-hover:opacity-100 focus-visible:opacity-100' : 'invisible'"
												:aria-pressed="isKey(row)"
												:title="t('tableDesign.primaryKey')"
												:disabled="!keyEditable"
												@click="toggleKey(row)"
											>
												<KeyRound class="size-3.5" :stroke-width="isKey(row) ? 2.25 : 1.75" />
												<span v-if="isKey(row) && keyColumns.length > 1" class="absolute -right-0.5 bottom-0 font-mono text-[9px] leading-none text-zinc-500 tabular-nums">{{ keyColumns.indexOf(row.key) + 1 }}</span>
											</button>
										</span>
										<span class="px-1">
											<input
												v-model="row.name"
												class="cell-input"
												spellcheck="false"
												maxlength="128"
												data-cell="name"
												:data-row="i"
												:placeholder="t('tableDesign.namePlaceholder')"
												:disabled="readOnly || !can(row, 'name')"
												:aria-label="t('tableDesign.name')"
												:aria-invalid="invalid(row, 'name')"
												@keydown="onCellKeydown($event, row, i, 'name')"
												@blur="onCellBlur(row, 'name')"
											/>
										</span>
										<span class="relative px-1">
											<input
												v-model="row.type"
												class="cell-input truncate pr-6"
												spellcheck="false"
												maxlength="200"
												autocomplete="off"
												data-cell="type"
												:data-row="i"
												:title="row.type"
												:placeholder="row.computed && dialect === 'sqlserver' ? t('tableDesignMore.columnKind.typeFromExpression') : t('tableDesign.typePlaceholder')"
												:disabled="readOnly || !can(row, 'type')"
												:aria-label="t('tableDesign.type')"
												:aria-invalid="invalid(row, 'type')"
												role="combobox"
												:aria-expanded="suggest?.row === row && suggest.field === 'type'"
												@click="openSuggest(row, 'type', $event, true)"
												@input="openSuggest(row, 'type', $event)"
												@keydown="onCellKeydown($event, row, i, 'type')"
												@blur="onCellBlur(row, 'type')"
											/>
											<ChevronDown v-if="!readOnly && can(row, 'type')" class="pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-zinc-400 opacity-0 transition-opacity group-hover:opacity-100" />
										</span>
										<span class="grid place-items-center">
											<UiCheckbox v-model="row.nullable" :label="t('tableDesign.nullable')" :disabled="readOnly || !can(row, 'nullable') || (isKey(row) && !row.from)" />
										</span>
										<span class="px-1">
											<!-- computed: the expression takes the default's place -->
											<input
												v-if="row.computed"
												v-model="row.computed.expression"
												class="cell-input"
												spellcheck="false"
												maxlength="10000"
												autocomplete="off"
												data-cell="default"
												:data-row="i"
												:title="row.computed.expression"
												:placeholder="t('tableDesignMore.columnKind.expressionPlaceholder')"
												:disabled="readOnly || (!!row.from && !can(row, 'expression'))"
												:aria-label="t('tableDesignMore.columnKind.expression')"
												@click="openSuggest(row, 'default', $event, true)"
												@keydown="onCellKeydown($event, row, i, 'default')"
												@blur="onCellBlur(row, 'default')"
											/>
											<!-- a new identity: nothing to type, the list switches the kind back -->
											<button
												v-else-if="row.newIdentity"
												type="button"
												class="cell-input text-left text-zinc-400"
												:disabled="readOnly"
												:aria-label="t('tableDesignMore.columnKind.kinds')"
												@click="openSuggest(row, 'default', $event, true)"
												@keydown="onCellKeydown($event, row, i, 'default')"
												@blur="closeSuggest"
											>
												{{ t('tableDesignMore.columnKind.auto') }}
											</button>
											<input
												v-else
												v-model="row.default"
												class="cell-input"
												spellcheck="false"
												maxlength="2000"
												autocomplete="off"
												data-cell="default"
												:data-row="i"
												:placeholder="row.identity ? t('tableDesignMore.columnKind.auto') : ''"
												:disabled="readOnly || !can(row, 'default')"
												:aria-label="t('tableDesign.default')"
												role="combobox"
												:aria-expanded="suggest?.row === row && suggest.field === 'default'"
												@click="openSuggest(row, 'default', $event, true)"
												@input="openSuggest(row, 'default', $event)"
												@keydown="onCellKeydown($event, row, i, 'default')"
												@blur="onCellBlur(row, 'default')"
											/>
										</span>
										<span class="flex items-center justify-end gap-1 pr-1">
											<button
												v-if="row.computed && canToggleStored(row)"
												type="button"
												class="meta rounded-sm outline-none hover:text-zinc-700 focus-visible:ring-2 focus-visible:ring-zinc-400"
												:title="t(row.computed.stored ? 'tableDesignMore.columnKind.storedHint' : 'tableDesignMore.columnKind.virtualHint')"
												@click="row.computed.stored = !row.computed.stored"
											>
												{{ t('tableDesign.generated') }} · {{ t(row.computed.stored ? 'tableDesignMore.columnKind.stored' : 'tableDesignMore.columnKind.virtual') }}
											</button>
											<span v-else-if="row.computed" class="meta" :title="t('tableDesignMore.columnKind.computedHint')">
												{{ t('tableDesign.generated') }} · {{ t(row.computed.stored ? 'tableDesignMore.columnKind.stored' : 'tableDesignMore.columnKind.virtual') }}
											</span>
											<span v-else-if="row.generated" class="meta" :title="t('tableDesign.generatedHint')">{{ t('tableDesign.generated') }}</span>
											<span v-else-if="row.identity || row.newIdentity" class="meta" :title="t('tableDesign.identityHint')">
												{{ row.identityByDefault || row.newIdentity === 'default' ? t('tableDesignMore.columnKind.identityByDefault') : t('tableDesign.identity') }}
											</span>
											<span v-else-if="stateOf(row, changed(row)) === 'new'" class="meta">{{ t('tableDesign.new') }}</span>
											<span v-else-if="stateOf(row, changed(row)) === 'changed'" class="meta">{{ t('tableDesign.changed') }}</span>
											<button
												v-if="!readOnly && can(row, 'drop') && live.length > 1"
												type="button"
												class="row-action opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:text-danger focus-visible:opacity-100"
												:title="t('tableDesign.dropColumn')"
												@click="dropColumn(row)"
											>
												<Trash2 class="size-3.5" /><span class="sr-only">{{ t('tableDesign.dropColumn') }}</span>
											</button>
											<span v-else class="size-6 shrink-0"></span>
										</span>
									</template>
								</div>
							</div>
						</section>

						<!-- indexes -->
						<section v-if="support?.indexes" class="mt-6 scroll-mt-12" data-section="indexes">
							<div class="section-head">
								<h3 :title="t('tableDesign.indexesHint')">{{ t('tableDesign.indexes') }}</h3>
								<span class="font-mono text-zinc-400 tabular-nums">{{ indexes.filter(i => !i.dropped).length }}</span>
								<button v-if="!readOnly" type="button" class="add-button" @click="addIndex"><Plus class="size-3.5" /> {{ t('tableDesign.addIndex') }}</button>
							</div>
							<ul class="overflow-hidden rounded-lg border border-zinc-200">
								<li v-if="!indexes.length" class="flex h-8 items-center px-3 text-xs text-zinc-400" :title="t('tableDesign.indexesHint')">{{ t('tableDesign.noIndexes') }}</li>
								<li v-for="index in indexes" :key="index.key" class="group border-b border-zinc-100 last:border-b-0" :class="stateOf(index) ? edge[stateOf(index)!] : ''">
									<div v-if="index.from" class="flex h-8 items-center gap-3 pr-1 pl-3 text-xs" :class="index.dropped ? 'bg-zinc-50/60' : 'hover:bg-zinc-50/60'">
										<span class="w-56 shrink-0 truncate font-mono" :class="index.dropped ? 'text-zinc-400 line-through' : 'text-zinc-900'" data-selectable>{{ index.name }}</span>
										<span class="min-w-0 flex-1 truncate font-mono" :class="index.dropped ? 'text-zinc-400 line-through' : 'text-zinc-500'" :title="index.definition" data-selectable>{{
											index.columns.length ? index.columns.join(', ') : index.definition
										}}</span>
										<span v-if="index.unique" class="meta">{{ t('tableDesign.unique') }}</span>
										<button v-if="index.dropped" type="button" class="row-action text-zinc-600" :title="t('tableDesign.restore')" @click="index.dropped = false"
											><Undo2 class="size-3.5" /><span class="sr-only">{{ t('tableDesign.restore') }}</span></button
										>
										<button
											v-else-if="!readOnly"
											type="button"
											class="row-action opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:text-danger focus-visible:opacity-100"
											:title="t('tableDesign.dropIndex')"
											@click="removeIndex(index)"
										>
											<Trash2 class="size-3.5" /><span class="sr-only">{{ t('tableDesign.dropIndex') }}</span>
										</button>
									</div>
									<!-- a new index: name, columns in order, unique -->
									<div v-else class="flex flex-col gap-2 py-2 pr-1 pl-3 text-xs">
										<div class="flex h-7 items-center gap-3">
											<input v-model="index.name" class="cell-input w-56! shrink-0 border-zinc-200!" spellcheck="false" maxlength="128" :aria-label="t('tableDesign.indexName')" :aria-invalid="!index.name.trim()" />
											<label class="flex items-center gap-2 text-zinc-600"><UiCheckbox v-model="index.unique" :label="t('tableDesign.unique')" />{{ t('tableDesign.unique') }}</label>
											<button type="button" class="row-action ml-auto hover:text-danger" :title="t('tableDesign.removeIndex')" @click="removeIndex(index)"
												><Trash2 class="size-3.5" /><span class="sr-only">{{ t('tableDesign.removeIndex') }}</span></button
											>
										</div>
										<div class="flex flex-wrap items-center gap-1">
											<span class="mr-1 text-zinc-500">{{ t('tableDesign.indexColumns') }}</span>
											<button
												v-for="row in live.filter(c => c.name.trim())"
												:key="row.key"
												type="button"
												class="inline-flex h-6 items-center gap-1 rounded-md border px-2 font-mono transition-colors"
												:class="index.columns.includes(row.key) ? 'border-zinc-400 bg-zinc-100 text-zinc-900' : 'border-zinc-200 text-zinc-500 hover:border-zinc-300 hover:text-zinc-800'"
												:aria-pressed="index.columns.includes(row.key)"
												@click="toggleIndexColumn(index, row)"
											>
												<span v-if="index.columns.includes(row.key)" class="text-[10px] text-zinc-500 tabular-nums">{{ index.columns.indexOf(row.key) + 1 }}</span>{{ row.name }}
											</button>
										</div>
									</div>
								</li>
							</ul>
						</section>

						<!-- relations, constraints, triggers, options -->
						<TableDesignSections />
					</template>
				</div>

				<!-- ---- bottom: the statements that will run; a slim bar until something changed, resizable, can be folded ---- -->
				<aside v-if="!readOnly" class="relative flex shrink-0 flex-col border-t border-zinc-200" :style="sqlOpen && hasSqlContent ? { height: `${sqlHeight}px` } : undefined">
					<div v-if="sqlOpen && hasSqlContent" class="absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize" @pointerdown.prevent="startSqlResize" />
					<div class="flex h-9 shrink-0 items-center gap-2 pr-2 pl-4" :class="sqlOpen && hasSqlContent ? 'border-b border-zinc-100' : ''">
						<button type="button" class="flex items-center gap-1.5 text-xs font-medium text-zinc-700 disabled:cursor-default" :disabled="!hasSqlContent" :aria-expanded="sqlOpen && hasSqlContent" @click="sqlOpen = !sqlOpen">
							<ChevronDown v-if="hasSqlContent" class="size-3.5 text-zinc-400 transition-transform" :class="sqlOpen ? '' : '-rotate-90'" />SQL
						</button>
						<span v-if="!hasSqlContent && !loading && !loadError" class="truncate text-xs text-zinc-400">{{ incomplete ? t('tableDesignMore.incomplete') : t('tableDesign.nothing') }}</span>
						<span v-if="plan && statements.length" class="truncate text-xs text-zinc-500" :title="t(plan.transactional ? 'tableDesign.transactional' : 'tableDesign.notTransactional')">
							{{ t('tableDesign.statementCount', { n: statements.length }, statements.length) }} · {{ t(plan.transactional ? 'tableDesign.inTransaction' : 'tableDesign.oneByOne') }}
						</span>
						<button type="button" class="row-action ml-auto" :title="t('tableDesign.copy')" :disabled="!sqlText" @click="copy"
							><ClipboardCopy class="size-3.5" /><span class="sr-only">{{ t('tableDesign.copy') }}</span></button
						>
					</div>
					<div v-show="sqlOpen && hasSqlContent" class="flex min-h-0 flex-1">
						<div class="relative min-h-0 min-w-0 flex-1" :aria-label="t('tableDesign.statements')">
							<p v-if="previewError" class="m-4 flex gap-2 text-xs leading-relaxed text-danger" data-selectable><TriangleAlert class="mt-0.5 size-3.5 shrink-0" /> {{ previewError }}</p>
							<UiCodeView v-else-if="sqlText" :text="sqlText" language="sql" :engine="engine" class="transition-opacity" :class="pending ? 'opacity-50' : ''" />
						</div>

						<!-- notes, risks and the production check beside the statements -->
						<div v-if="risks.length || notes.length || production || error" class="flex w-96 shrink-0 flex-col gap-3 overflow-y-auto border-l border-zinc-100 p-4 text-xs">
							<div v-if="notes.length" class="flex flex-col gap-1.5">
								<p class="flex gap-2 font-medium text-zinc-700"><Info class="mt-px size-3.5 shrink-0 text-zinc-500" /> {{ t('tableDesignMore.notesTitle') }}</p>
								<ul class="flex flex-col gap-1 pl-5.5 text-zinc-600">
									<li v-for="n in notes" :key="n">{{ n }}</li>
								</ul>
							</div>
							<div v-if="risks.length" class="flex flex-col gap-2">
								<p class="flex gap-2 font-medium text-danger"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('tableDesign.risksTitle') }}</p>
								<ul class="flex flex-col gap-1 pl-5.5 text-zinc-600">
									<li v-for="(r, i) in risks" :key="i">{{ riskText(r) }}</li>
								</ul>
								<label class="mt-1 flex items-start gap-2 pl-5.5 text-zinc-800">
									<UiCheckbox v-model="accepted" class="mt-px" :label="t(destructive ? 'tableDesign.acceptLoss' : 'tableDesign.acceptChange')" />
									<span>{{ t(destructive ? 'tableDesign.acceptLoss' : 'tableDesign.acceptChange') }}</span>
								</label>
							</div>
							<label v-if="production" class="flex flex-col gap-1.5">
								<span class="flex gap-2 text-zinc-600"
									><TriangleAlert class="mt-px size-3.5 shrink-0 text-danger" /> {{ t('ddl.production', { name: connection?.name ?? '' }) }} {{ t('ddl.typeName', { name: tableName.trim() }) }}</span
								>
								<input v-model="typed" class="field-input ml-5.5 h-8 w-auto px-2.5 font-mono text-xs" spellcheck="false" :placeholder="tableName.trim()" />
							</label>
							<p v-if="error" class="flex gap-2 leading-relaxed text-danger" data-selectable><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ error }}</p>
						</div>
					</div>
				</aside>
			</div>

			<footer class="flex h-14 shrink-0 items-center justify-end gap-2 border-t border-zinc-100 bg-zinc-50/60 px-4">
				<button type="button" class="btn-secondary h-8 px-3" @click="close()">{{ t('tableDesign.cancel') }}</button>
				<button v-if="!readOnly" type="button" class="h-8 px-3" :class="destructive || production ? 'btn-danger' : 'btn-primary'" :disabled="!runnable" @click="submit">
					{{ busy ? t('tableDesign.running') : creating ? t('tableDesign.create') : t('tableDesign.apply', { n: statements.length }, statements.length) }}
				</button>
			</footer>
		</form>

		<!-- the list under a type or default cell; outside the panel, so the scrolling pane does not clip it -->
		<Teleport to="body">
			<div
				v-if="suggest && (suggestions.length || showDefaultHint || kindOptions.length)"
				class="fixed z-[60] overflow-y-auto rounded-lg border border-zinc-200 bg-white p-1 font-sans text-xs text-zinc-900 shadow-lg"
				:style="suggestStyle"
				role="listbox"
				data-popover-layer
				@pointerdown.prevent
			>
				<template v-if="kindOptions.length">
					<button
						v-for="(k, i) in kindOptions"
						:key="k"
						type="button"
						tabindex="-1"
						role="option"
						:aria-selected="i === suggestActive"
						class="flex h-7 w-full items-center truncate rounded-md px-2 text-left whitespace-nowrap"
						:class="i === suggestActive ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-700 hover:bg-zinc-50'"
						@click="setKind(suggest.row, k)"
					>
						{{ t(`tableDesignMore.columnKind.${k}`) }}
					</button>
					<div v-if="suggestions.length" class="my-1 border-t border-zinc-100"></div>
				</template>
				<button
					v-for="(s, i) in suggestions"
					:key="s"
					type="button"
					tabindex="-1"
					role="option"
					:aria-selected="i + kindOptions.length === suggestActive"
					class="flex h-7 w-full items-center rounded-md px-2 text-left font-mono whitespace-nowrap"
					:class="i + kindOptions.length === suggestActive ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-700 hover:bg-zinc-50'"
					:title="s"
					@click="pick(s)"
				>
					<template v-if="suggest.field === 'type'"
						>{{ typeParts(s)[0] }}<span class="text-zinc-400">{{ typeParts(s)[1] }}</span></template
					>
					<template v-else>{{ s }}</template>
					<Check v-if="s === suggest.row[suggest.field]" class="ml-auto size-3.5 shrink-0 text-zinc-500" />
				</button>
				<!-- How a default is written: a quiet note under the choices, like a field hint -->
				<p v-if="showDefaultHint" class="mt-1 border-t border-zinc-100 px-2 pt-1.5 pb-1 font-sans text-[11px] leading-4 text-zinc-400">{{ t('tableDesign.defaultHint') }}</p>
			</div>
		</Teleport>
	</component>
</template>

<style scoped>
	@reference '../../style.css';

	/* PK · name · type · nullable · default · state and actions */
	.column-grid {
		@apply grid items-center;
		grid-template-columns: 36px minmax(0, 1.15fr) minmax(0, 1fr) 72px minmax(0, 1fr) 136px;
	}
	.cell-input {
		@apply h-7 w-full rounded-md border border-transparent bg-transparent px-2 font-mono text-xs text-zinc-900 transition-colors outline-none placeholder:text-zinc-300 hover:border-zinc-200 focus:border-zinc-400 focus:bg-white disabled:text-zinc-500 disabled:hover:border-transparent;
	}
	.cell-input[aria-invalid='true'] {
		@apply border-rose-300;
	}
	.name-field {
		@apply flex h-8 w-80 min-w-0 items-center rounded-md border border-zinc-200 bg-white font-mono text-[13px] transition-colors focus-within:border-zinc-500 hover:border-zinc-300;
	}
	.section-head {
		@apply mb-2 flex h-6 items-center gap-2 text-xs;
	}
	.section-head h3 {
		@apply font-medium text-zinc-700;
	}
	.add-button {
		@apply ml-auto inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900;
	}
	.row-action {
		@apply grid size-6 shrink-0 place-items-center rounded-md text-zinc-500 transition-[color,background-color,opacity] hover:bg-zinc-100 disabled:opacity-40;
	}
	.meta {
		@apply truncate text-[11px] text-zinc-400;
	}
</style>
