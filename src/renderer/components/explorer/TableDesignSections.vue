<script setup lang="ts">
	import { computed, inject, onMounted, ref, shallowRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowRight, Info, Pencil, Plus, Trash2, Undo2, X } from 'lucide-vue-next';
	import { fkActions, TRIGGER_EVENTS, type FkDeferrable, type TriggerEvent, type TriggerSupport } from '../../../shared/tableDesign';
	import type { ColumnCatalog } from '../../../shared/ipc';
	import { cleanError } from '../query/useStatementRunner';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiCodeView from '../ui/UiCodeView.vue';
	import UiSelect, { type SelectOption } from '../ui/UiSelect.vue';
	import UiSqlField from '../ui/UiSqlField.vue';
	import { bodyTemplate, designContextKey, fkDesign, freeName, FUNCTION_TEMPLATE, triggerDesign, type CheckRow, type ColumnRef, type FkRow, type TriggerRow, type UniqueRow } from './tableDesignForm';

	/**
	 * The structure editor's sections after columns and indexes: relations (foreign keys), check and
	 * unique constraints, triggers, comments and table options. The state lives in TableDesignDialog
	 * (provided as designContextKey); every change here flows into its preview.
	 */
	const ctx = inject(designContextKey)!;
	const { t } = useI18n();
	const ex = ctx.extras;
	const support = computed(() => ctx.support.value);
	const ro = computed(() => ctx.readOnly.value);
	/** `alter` everywhere, `create` only while the table is new. */
	const can = (what: 'alter' | 'create' | false | undefined): boolean => !ro.value && (what === 'alter' || (what === 'create' && ctx.creating));
	const fkEditable = computed(() => can(support.value?.foreignKeys));
	const checksEditable = computed(() => can(support.value?.checks));
	const ts = computed<TriggerSupport | null>(() => (support.value?.triggers ? support.value.triggers : null));
	const actions = computed(() => fkActions(ctx.engine.value));
	const taken = (): string[] => [...ex.foreignKeys, ...ex.checks, ...ex.uniques, ...ex.triggers].map(r => r.name);
	const table = (): string => ctx.tableName.value.trim();

	// ---- marks: the left edge says what happens to a row ----
	const edge: Record<'new' | 'changed' | 'dropped', string> = {
		new: 'shadow-[inset_2px_0_0_var(--color-emerald-500)]',
		changed: 'shadow-[inset_2px_0_0_var(--color-amber-500)]',
		dropped: 'shadow-[inset_2px_0_0_var(--color-rose-500)]',
	};
	const mark = (row: { from?: string; dropped: boolean }, changed: boolean): string => (ctx.creating ? '' : row.dropped ? edge.dropped : !row.from ? edge.new : changed ? edge.changed : '');
	const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
	const fkChanged = (k: FkRow): boolean => {
		const now = ctx.structure.value?.foreignKeys?.find(o => o.name === k.from);
		if (!now) return false;
		// JSON leaves `from` out once it is undefined.
		const wanted = { ...fkDesign(k, ctx.nameOf, true), from: undefined };
		return !same(wanted, { name: now.name, columns: now.columns.map(ctx.renamed), refSchema: now.refSchema, refTable: now.refTable, refColumns: now.refColumns, onDelete: now.onDelete, onUpdate: now.onUpdate, deferrable: now.deferrable ?? '' });
	};
	const checkChanged = (c: CheckRow): boolean => {
		const now = ctx.structure.value?.checks?.find(o => o.name === c.from);
		return !!now && !same({ name: now.name, expression: now.expression.trim() }, { name: c.name, expression: c.expression.trim() });
	};
	const triggerChanged = (tr: TriggerRow): boolean => {
		const now = ctx.structure.value?.triggers?.find(o => o.name === tr.from);
		if (!now) return false;
		const wanted = { ...triggerDesign(tr, ctx.nameOf, !!ts.value?.functions), from: undefined };
		return !same(wanted, {
			name: now.name,
			timing: now.timing,
			events: now.events,
			updateOf: now.events.includes('UPDATE') ? now.updateOf.map(ctx.renamed) : [],
			forEachRow: now.forEachRow,
			when: now.when,
			body: ts.value?.functions ? '' : now.body,
			...(ts.value?.functions ? { function: { schema: now.function?.schema ?? '', name: now.function?.name ?? '' } } : {}),
			enabled: now.enabled,
		});
	};
	function drop(list: { key: number; from?: string; dropped: boolean }[], row: { key: number; from?: string; dropped: boolean }): void {
		if (row.from !== undefined) row.dropped = true;
		else list.splice(list.indexOf(row), 1);
	}

	// ---- columns as options and chips ----
	const named = computed(() => ctx.live.value.filter(c => c.name.trim()));
	const localOptions = computed<SelectOption<string>[]>(() => named.value.map(c => ({ value: String(c.key), label: c.name })));
	const refValue = (ref: ColumnRef | null): string => (ref === null ? '' : String(ref));
	const toRef = (value: string): ColumnRef => (/^\d+$/.test(value) && ctx.columns.some(c => c.key === Number(value)) ? Number(value) : value);
	function toggle(list: ColumnRef[], key: number): ColumnRef[] {
		return list.includes(key) ? list.filter(k => k !== key) : [...list, key];
	}

	// ---- relations ----
	const SEP = String.fromCharCode(31);
	const catalog = shallowRef<ColumnCatalog>({});
	const catalogError = ref<string>('');
	onMounted(async () => {
		if (!fkEditable.value) return;
		try {
			catalog.value = await window.api.connections.columnCatalog(ctx.connectionId);
		} catch (err) {
			catalogError.value = cleanError(err);
		}
	});
	const showSchemas = computed(() => ctx.dialect.value !== 'sqlite');
	const isSelf = (k: FkRow): boolean => (k.refSchema || ctx.schema) === ctx.schema && k.refTable === table();
	const targetOptions = computed<SelectOption<string>[]>(() => {
		const schemas = Object.keys(catalog.value).sort((a, b) => (a === ctx.schema ? -1 : b === ctx.schema ? 1 : a.localeCompare(b)));
		const options: SelectOption<string>[] = [];
		if (ctx.creating && table()) options.push({ value: `${ctx.schema}${SEP}${table()}`, label: table(), detail: t('tableDesignMore.thisTable'), ...(showSchemas.value ? { group: ctx.schema } : {}) });
		for (const schema of schemas)
			for (const name of Object.keys(catalog.value[schema]).sort((a, b) => a.localeCompare(b)))
				if (!(ctx.creating && schema === ctx.schema && name === table())) options.push({ value: `${schema}${SEP}${name}`, label: name, ...(showSchemas.value ? { group: schema } : {}) });
		return options;
	});
	const targetOf = (k: FkRow): string => (k.refTable ? `${k.refSchema || ctx.schema}${SEP}${k.refTable}` : '');
	function refColumnsOf(k: FkRow): string[] {
		if (isSelf(k)) return named.value.map(c => c.name);
		return (catalog.value[k.refSchema || ctx.schema]?.[k.refTable] ?? []).map(c => c[0]);
	}
	const refOptions = (k: FkRow, current: string): SelectOption<string>[] => {
		const names = refColumnsOf(k);
		return [...(current && !names.includes(current) ? [current] : []), ...names].map(n => ({ value: n, label: n }));
	};
	function setTarget(k: FkRow, value: string): void {
		const [schema, name] = value.split(SEP);
		k.refSchema = schema ?? '';
		k.refTable = name ?? '';
		const names = refColumnsOf(k);
		for (const p of k.pairs) if (p.ref && !names.includes(p.ref)) p.ref = '';
		// One column to a table with an id: the usual case is filled in.
		if (k.pairs.length === 1 && !k.pairs[0].ref && names.includes('id')) k.pairs[0].ref = 'id';
	}
	function addRelation(): void {
		ex.foreignKeys.push({
			key: ctx.nextKey(),
			name: freeName('fk', table(), taken()),
			pairs: [{ local: null, ref: '' }],
			refSchema: ctx.schema,
			refTable: '',
			onDelete: 'NO ACTION',
			onUpdate: 'NO ACTION',
			deferrable: '',
			dropped: false,
			open: true,
		});
	}
	const actionOptions = (list: string[]): SelectOption<string>[] => list.map(a => ({ value: a, label: a }));
	const deferrableOptions = computed<SelectOption<FkDeferrable>[]>(() => [
		{ value: '', label: t('tableDesignMore.deferrableOptions.none') },
		{ value: 'immediate', label: t('tableDesignMore.deferrableOptions.immediate') },
		{ value: 'deferred', label: t('tableDesignMore.deferrableOptions.deferred') },
	]);
	const fkSummary = (k: FkRow): string => {
		const local = k.pairs.map(p => (p.local === null ? '?' : ctx.nameOf(p.local))).join(', ');
		const target = `${showSchemas.value && k.refSchema && k.refSchema !== ctx.schema ? `${k.refSchema}.` : ''}${k.refTable}`;
		return `(${local}) → ${target} (${k.pairs.map(p => p.ref).join(', ')})`;
	};
	const fkActionsText = (k: FkRow): string =>
		[k.onDelete !== 'NO ACTION' ? `ON DELETE ${k.onDelete}` : '', k.onUpdate !== 'NO ACTION' ? `ON UPDATE ${k.onUpdate}` : '', k.deferrable ? t(`tableDesignMore.deferrableOptions.${k.deferrable}`) : ''].filter(Boolean).join(' · ');

	// ---- constraints ----
	function addCheck(): void {
		ex.checks.push({ key: ctx.nextKey(), name: freeName('ck', table(), taken()), expression: '', dropped: false });
	}
	function addUnique(): void {
		ex.uniques.push({ key: ctx.nextKey(), name: freeName('uq', table(), taken()), columns: [], dropped: false });
	}
	const uniqueColumns = (u: UniqueRow): string => u.columns.map(ctx.nameOf).join(', ');

	// ---- triggers ----
	function addTrigger(): void {
		const s = ts.value;
		if (!s) return;
		const name = freeName(
			'trg',
			table(),
			ex.triggers.map(r => r.name),
		);
		ex.triggers.push({
			key: ctx.nextKey(),
			name,
			timing: s.timings[0],
			events: ['INSERT'],
			updateOf: [],
			forEachRow: s.rowLevel,
			when: '',
			body: s.functions ? '' : bodyTemplate(ctx.dialect.value),
			fnMode: 'new',
			fnSchema: ctx.schema,
			fnName: `${name}_fn`,
			functionBody: FUNCTION_TEMPLATE,
			enabled: true,
			dropped: false,
			open: true,
			editable: true,
			definition: '',
			functionSource: '',
		});
	}
	function toggleEvent(tr: TriggerRow, e: TriggerEvent): void {
		if (!ts.value?.multipleEvents) tr.events = [e];
		else tr.events = tr.events.includes(e) ? tr.events.filter(x => x !== e) : TRIGGER_EVENTS.filter(x => x === e || tr.events.includes(x));
	}
	const triggerSummary = (tr: TriggerRow): string => {
		const events = TRIGGER_EVENTS.filter(e => tr.events.includes(e)).join(ctx.dialect.value === 'sqlserver' ? ', ' : ' OR ');
		const level = ctx.dialect.value === 'sqlserver' ? '' : ` · ${t(tr.forEachRow ? 'tableDesignMore.forEachRow' : 'tableDesignMore.forEachStatement')}`;
		return `${tr.timing} ${events}${level}${tr.fnName && ts.value?.functions ? ` → ${tr.fnName}()` : ''}`;
	};
	const functionOptions = computed<SelectOption<string>[]>(() => (ctx.structure.value?.triggerFunctions ?? []).map(f => ({ value: `${f.schema}${SEP}${f.name}`, label: f.name, ...(showSchemas.value ? { detail: f.schema } : {}) })));
	function setFunction(tr: TriggerRow, value: string): void {
		const [schema, name] = value.split(SEP);
		tr.fnSchema = schema ?? '';
		tr.fnName = name ?? '';
	}
	function setFnMode(tr: TriggerRow, mode: 'existing' | 'new'): void {
		tr.fnMode = mode;
		if (mode === 'new') {
			tr.fnSchema = ctx.schema;
			if (!tr.fnName || functionOptions.value.some(o => o.label === tr.fnName)) tr.fnName = `${tr.name}_fn`;
			if (!tr.functionBody.trim()) tr.functionBody = FUNCTION_TEMPLATE;
		} else {
			const original = ctx.structure.value?.triggers?.find(o => o.name === tr.from)?.function;
			if (original) {
				tr.fnSchema = original.schema;
				tr.fnName = original.name;
			} else tr.fnName = '';
		}
	}
	/** The source of the function an existing trigger runs (as it is now). */
	const sourceOf = (tr: TriggerRow): string => {
		const now = ctx.structure.value?.triggers?.find(o => o.name === tr.from);
		return now && now.function?.name === tr.fnName && now.function.schema === tr.fnSchema ? (now.functionSource ?? '').replace(/^\n+|\s+$/g, '') : '';
	};

	// ---- options ----
	const ENGINES = ['InnoDB', 'MyISAM', 'MEMORY', 'ARCHIVE', 'Aria'];
	const CHARSETS = ['utf8mb4', 'utf8mb3', 'latin1', 'ascii', 'binary'];
	const collations = computed(() => {
		const cs = ex.options.charset || 'utf8mb4';
		const known: Record<string, string[]> = {
			utf8mb4: ['utf8mb4_0900_ai_ci', 'utf8mb4_unicode_ci', 'utf8mb4_general_ci', 'utf8mb4_bin', 'utf8mb4_uca1400_ai_ci', 'utf8mb4_de_pb_0900_ai_ci'],
			utf8mb3: ['utf8mb3_general_ci', 'utf8mb3_unicode_ci', 'utf8mb3_bin'],
			latin1: ['latin1_swedish_ci', 'latin1_german1_ci', 'latin1_bin'],
			ascii: ['ascii_general_ci', 'ascii_bin'],
		};
		return known[cs] ?? [];
	});
	function setCharset(value: string): void {
		ex.options.charset = value;
		// A collation of another character set would be refused.
		if (ex.options.collation && value && !ex.options.collation.startsWith(`${value}_`)) ex.options.collation = '';
	}
	const columnComment = computed(() => !!support.value?.comments);
	/** MySQL restates a column to change its comment, which a computed column can not do here. */
	const commentLocked = (row: { from?: string; generated?: boolean; computed?: unknown }): boolean => ctx.dialect.value === 'mysql' && !!row.generated && !row.computed && row.from !== undefined;

	// ---- which sections there are (the dialog's navigation reads data-section) ----
	const hasRelations = computed(() => !!support.value?.foreignKeys);
	const hasConstraints = computed(() => !!support.value?.checks || !!support.value?.uniques);
	const hasOptions = computed(() => !!support.value?.comments || !!support.value?.tableOptions);
	const listId = `td-${Math.random().toString(36).slice(2, 8)}`;
</script>

<template>
	<!-- ---- relations ---- -->
	<section v-if="hasRelations" class="mt-6 scroll-mt-12" data-section="relations">
		<div class="section-head">
			<h3 :title="t('tableDesignMore.relationsHint')">{{ t('tableDesignMore.relations') }}</h3>
			<span class="font-mono text-zinc-400 tabular-nums">{{ ex.foreignKeys.filter(k => !k.dropped).length }}</span>
			<button v-if="fkEditable" type="button" class="add-button" @click="addRelation"><Plus class="size-3.5" /> {{ t('tableDesignMore.addRelation') }}</button>
		</div>
		<p v-if="!ctx.creating && support?.foreignKeys === 'create'" class="hint"><Info class="mt-0.5 size-3.5 shrink-0" /> {{ t('tableDesignMore.createOnly') }}</p>
		<p v-if="catalogError" class="hint text-danger" data-selectable>{{ t('tableDesignMore.catalogError') }}: {{ catalogError }}</p>
		<ul class="overflow-hidden rounded-lg border border-zinc-200">
			<li v-if="!ex.foreignKeys.length" class="flex h-8 items-center px-3 text-xs text-zinc-400">{{ t('tableDesignMore.noRelations') }}</li>
			<li v-for="k in ex.foreignKeys" :key="k.key" class="group border-b border-zinc-100 last:border-b-0" :class="mark(k, fkChanged(k))">
				<!-- summary -->
				<div v-if="!k.open || k.dropped" class="flex h-8 items-center gap-3 pr-1 pl-3 text-xs" :class="k.dropped ? 'bg-zinc-50/60' : 'hover:bg-zinc-50/60'">
					<span class="w-56 shrink-0 truncate font-mono" :class="k.dropped ? 'text-zinc-400 line-through' : 'text-zinc-900'" data-selectable>{{ k.name }}</span>
					<span class="min-w-0 flex-1 truncate font-mono" :class="k.dropped ? 'text-zinc-400 line-through' : 'text-zinc-500'" :title="fkSummary(k)" data-selectable>{{ fkSummary(k) }}</span>
					<span v-if="fkActionsText(k)" class="meta shrink-0">{{ fkActionsText(k) }}</span>
					<button v-if="k.dropped" type="button" class="row-action text-zinc-600" :title="t('tableDesignMore.restore')" @click="k.dropped = false"
						><Undo2 class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.restore') }}</span></button
					>
					<template v-else-if="fkEditable">
						<button type="button" class="row-action reveal" :title="t('tableDesignMore.edit')" @click="k.open = true"
							><Pencil class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.edit') }}</span></button
						>
						<button type="button" class="row-action reveal hover:text-danger" :title="t('tableDesignMore.drop')" @click="drop(ex.foreignKeys, k)"
							><Trash2 class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.drop') }}</span></button
						>
					</template>
				</div>
				<!-- form -->
				<div v-else class="flex flex-col gap-2 py-2 pr-1 pl-3 text-xs">
					<div class="flex h-8 items-center gap-2">
						<input v-model="k.name" class="field w-56 shrink-0" spellcheck="false" maxlength="128" :aria-label="t('tableDesignMore.relationName')" :aria-invalid="!k.name.trim()" />
						<ArrowRight class="size-3.5 shrink-0 text-zinc-400" />
						<span class="sr-only">{{ t('tableDesignMore.target') }}</span>
						<div class="min-w-0 flex-1">
							<UiSelect
								:model-value="targetOf(k)"
								:options="targetOptions"
								:label="t('tableDesignMore.target')"
								:placeholder="t('tableDesignMore.targetPlaceholder')"
								variant="field"
								searchable
								@update:model-value="setTarget(k, $event)"
							/>
						</div>
						<button v-if="k.from" type="button" class="row-action" :title="t('tableDesignMore.restore')" @click="k.open = false"
							><X class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.restore') }}</span></button
						>
						<button type="button" class="row-action hover:text-danger" :title="k.from ? t('tableDesignMore.drop') : t('tableDesignMore.remove')" @click="drop(ex.foreignKeys, k)"
							><Trash2 class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.remove') }}</span></button
						>
					</div>
					<div class="flex flex-col gap-1.5">
						<div v-for="(p, i) in k.pairs" :key="i" class="flex items-center gap-2">
							<span class="mr-2 w-28 shrink-0 text-zinc-500">{{ i === 0 ? t('tableDesignMore.pairs') : '' }}</span>
							<div class="w-48 shrink-0">
								<UiSelect
									:model-value="refValue(p.local)"
									:options="localOptions"
									:label="t('tableDesignMore.localColumn')"
									:placeholder="t('tableDesignMore.localColumn')"
									variant="field"
									@update:model-value="p.local = toRef($event)"
								/>
							</div>
							<ArrowRight class="size-3.5 shrink-0 text-zinc-400" />
							<div class="w-48 shrink-0">
								<UiSelect :model-value="p.ref" :options="refOptions(k, p.ref)" :label="t('tableDesignMore.refColumn')" :placeholder="t('tableDesignMore.refColumn')" variant="field" searchable @update:model-value="p.ref = $event" />
							</div>
							<button v-if="k.pairs.length > 1" type="button" class="row-action" :title="t('tableDesignMore.removePair')" @click="k.pairs.splice(i, 1)"
								><X class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.removePair') }}</span></button
							>
						</div>
						<button type="button" class="add-button ml-32! self-start" @click="k.pairs.push({ local: null, ref: '' })"><Plus class="size-3.5" /> {{ t('tableDesignMore.addPair') }}</button>
					</div>
					<div v-if="actions.onDelete.length > 1 || actions.onUpdate.length > 1 || actions.deferrable" class="flex flex-col gap-1.5">
						<label v-if="actions.onDelete.length > 1" class="flex items-center gap-2"
							><span class="mr-2 w-28 shrink-0 text-zinc-500">{{ t('tableDesignMore.onDelete') }}</span>
							<span class="w-48"><UiSelect v-model="k.onDelete" :options="actionOptions(actions.onDelete)" :label="t('tableDesignMore.onDelete')" variant="field" /></span>
						</label>
						<label v-if="actions.onUpdate.length > 1" class="flex items-center gap-2"
							><span class="mr-2 w-28 shrink-0 text-zinc-500">{{ t('tableDesignMore.onUpdate') }}</span>
							<span class="w-48"><UiSelect v-model="k.onUpdate" :options="actionOptions(actions.onUpdate)" :label="t('tableDesignMore.onUpdate')" variant="field" /></span>
						</label>
						<label v-if="actions.deferrable" class="flex items-center gap-2"
							><span class="mr-2 w-28 shrink-0 text-zinc-500">{{ t('tableDesignMore.deferrable') }}</span>
							<span class="w-48"><UiSelect v-model="k.deferrable" :options="deferrableOptions" :label="t('tableDesignMore.deferrable')" variant="field" /></span>
						</label>
					</div>
				</div>
			</li>
		</ul>
	</section>

	<!-- ---- constraints: checks and unique constraints ---- -->
	<section v-if="hasConstraints" class="mt-6 scroll-mt-12" data-section="constraints">
		<template v-if="support?.checks">
			<div class="section-head">
				<h3 :title="t('tableDesignMore.checksHint')">{{ t('tableDesignMore.checks') }}</h3>
				<span class="font-mono text-zinc-400 tabular-nums">{{ ex.checks.filter(c => !c.dropped).length }}</span>
				<button v-if="checksEditable" type="button" class="add-button" @click="addCheck"><Plus class="size-3.5" /> {{ t('tableDesignMore.addCheck') }}</button>
			</div>
			<p v-if="!ctx.creating && support.checks === 'create'" class="hint"><Info class="mt-0.5 size-3.5 shrink-0" /> {{ t('tableDesignMore.createOnly') }}</p>
			<ul class="overflow-hidden rounded-lg border border-zinc-200">
				<li v-if="!ex.checks.length" class="flex h-8 items-center px-3 text-xs text-zinc-400">{{ t('tableDesignMore.noChecks') }}</li>
				<li v-for="c in ex.checks" :key="c.key" class="group flex h-9 items-center gap-2 border-b border-zinc-100 pr-1 pl-3 text-xs last:border-b-0" :class="[mark(c, checkChanged(c)), c.dropped ? 'bg-zinc-50/60' : '']">
					<template v-if="c.dropped">
						<span class="w-56 shrink-0 truncate font-mono text-zinc-400 line-through" data-selectable>{{ c.name }}</span>
						<span class="min-w-0 flex-1 truncate font-mono text-zinc-400 line-through" data-selectable>{{ c.expression }}</span>
						<button type="button" class="row-action text-zinc-600" :title="t('tableDesignMore.restore')" @click="c.dropped = false"
							><Undo2 class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.restore') }}</span></button
						>
					</template>
					<template v-else>
						<input v-model="c.name" class="field w-56 shrink-0" spellcheck="false" maxlength="128" :disabled="!checksEditable" :aria-label="t('tableDesignMore.checkName')" :aria-invalid="!c.name.trim()" />
						<span class="shrink-0 font-mono text-zinc-400">CHECK (</span>
						<input
							v-model="c.expression"
							class="field min-w-0 flex-1"
							spellcheck="false"
							maxlength="10000"
							:disabled="!checksEditable"
							:placeholder="t('tableDesignMore.expressionPlaceholder')"
							:aria-label="t('tableDesignMore.expression')"
							:aria-invalid="!c.expression.trim()"
						/>
						<span class="shrink-0 font-mono text-zinc-400">)</span>
						<button v-if="checksEditable" type="button" class="row-action reveal hover:text-danger" :title="c.from ? t('tableDesignMore.drop') : t('tableDesignMore.remove')" @click="drop(ex.checks, c)"
							><Trash2 class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.drop') }}</span></button
						>
					</template>
				</li>
			</ul>
		</template>

		<template v-if="support?.uniques">
			<div class="section-head" :class="support.checks ? 'mt-4' : ''">
				<h3 :title="t('tableDesignMore.uniquesHint')">{{ t('tableDesignMore.uniques') }}</h3>
				<span class="font-mono text-zinc-400 tabular-nums">{{ ex.uniques.filter(u => !u.dropped).length }}</span>
				<button v-if="!ro" type="button" class="add-button" @click="addUnique"><Plus class="size-3.5" /> {{ t('tableDesignMore.addUnique') }}</button>
			</div>
			<ul class="overflow-hidden rounded-lg border border-zinc-200">
				<li v-if="!ex.uniques.length" class="flex h-8 items-center px-3 text-xs text-zinc-400" :title="t('tableDesignMore.uniquesHint')">{{ t('tableDesignMore.noUniques') }}</li>
				<li v-for="u in ex.uniques" :key="u.key" class="group border-b border-zinc-100 last:border-b-0" :class="mark(u, false)">
					<div v-if="u.from" class="flex h-8 items-center gap-3 pr-1 pl-3 text-xs" :class="u.dropped ? 'bg-zinc-50/60' : 'hover:bg-zinc-50/60'">
						<span class="w-56 shrink-0 truncate font-mono" :class="u.dropped ? 'text-zinc-400 line-through' : 'text-zinc-900'" data-selectable>{{ u.name }}</span>
						<span class="min-w-0 flex-1 truncate font-mono" :class="u.dropped ? 'text-zinc-400 line-through' : 'text-zinc-500'" data-selectable>{{ uniqueColumns(u) }}</span>
						<button v-if="u.dropped" type="button" class="row-action text-zinc-600" :title="t('tableDesignMore.restore')" @click="u.dropped = false"
							><Undo2 class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.restore') }}</span></button
						>
						<button v-else-if="!ro" type="button" class="row-action reveal hover:text-danger" :title="t('tableDesignMore.drop')" @click="drop(ex.uniques, u)"
							><Trash2 class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.drop') }}</span></button
						>
					</div>
					<div v-else class="flex flex-col gap-2 py-2 pr-1 pl-3 text-xs">
						<div class="flex h-7 items-center gap-3">
							<input v-model="u.name" class="field w-56 shrink-0" spellcheck="false" maxlength="128" :aria-label="t('tableDesignMore.uniqueName')" :aria-invalid="!u.name.trim()" />
							<button type="button" class="row-action ml-auto hover:text-danger" :title="t('tableDesignMore.remove')" @click="drop(ex.uniques, u)"
								><Trash2 class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.remove') }}</span></button
							>
						</div>
						<div class="flex flex-wrap items-center gap-1">
							<span class="mr-1 text-zinc-500">{{ t('tableDesignMore.pairs') }}</span>
							<button v-for="row in named" :key="row.key" type="button" class="chip" :class="u.columns.includes(row.key) ? 'chip-on' : ''" :aria-pressed="u.columns.includes(row.key)" @click="u.columns = toggle(u.columns, row.key)">
								<span v-if="u.columns.includes(row.key)" class="text-[10px] text-zinc-500 tabular-nums">{{ u.columns.indexOf(row.key) + 1 }}</span>{{ row.name }}
							</button>
						</div>
					</div>
				</li>
			</ul>
		</template>
	</section>

	<!-- ---- triggers ---- -->
	<section v-if="ts" class="mt-6 scroll-mt-12" data-section="triggers">
		<div class="section-head">
			<h3>{{ t('tableDesignMore.triggers') }}</h3>
			<span class="font-mono text-zinc-400 tabular-nums">{{ ex.triggers.filter(r => !r.dropped).length }}</span>
			<button v-if="!ro" type="button" class="add-button" @click="addTrigger"><Plus class="size-3.5" /> {{ t('tableDesignMore.addTrigger') }}</button>
		</div>
		<ul class="overflow-hidden rounded-lg border border-zinc-200">
			<li v-if="!ex.triggers.length" class="flex h-8 items-center px-3 text-xs text-zinc-400">{{ t('tableDesignMore.noTriggers') }}</li>
			<li v-for="tr in ex.triggers" :key="tr.key" class="group border-b border-zinc-100 last:border-b-0" :class="mark(tr, triggerChanged(tr))">
				<div class="flex h-8 items-center gap-3 pr-1 pl-3 text-xs" :class="tr.dropped ? 'bg-zinc-50/60' : 'hover:bg-zinc-50/60'">
					<template v-if="tr.open && !tr.dropped && tr.editable">
						<input v-model="tr.name" class="field w-56 shrink-0" spellcheck="false" maxlength="128" :aria-label="t('tableDesignMore.triggerName')" :aria-invalid="!tr.name.trim()" />
						<span class="min-w-0 flex-1"></span>
					</template>
					<template v-else>
						<span class="w-56 shrink-0 truncate font-mono" :class="tr.dropped ? 'text-zinc-400 line-through' : 'text-zinc-900'" data-selectable>{{ tr.name }}</span>
						<button
							type="button"
							class="min-w-0 flex-1 truncate text-left font-mono"
							:class="tr.dropped ? 'text-zinc-400 line-through' : 'text-zinc-500 hover:text-zinc-800'"
							:title="tr.definition || triggerSummary(tr)"
							:disabled="tr.dropped"
							@click="tr.open = !tr.open"
						>
							{{ triggerSummary(tr) }}
						</button>
					</template>
					<span v-if="!tr.enabled && !tr.dropped" class="meta shrink-0">{{ t('tableDesignMore.disabled') }}</span>
					<label v-if="ts.toggle && !tr.dropped && !ro" class="flex shrink-0 items-center gap-1.5 text-zinc-600"><UiCheckbox v-model="tr.enabled" :label="t('tableDesignMore.enabled')" />{{ t('tableDesignMore.enabled') }}</label>
					<button v-if="tr.dropped" type="button" class="row-action text-zinc-600" :title="t('tableDesignMore.restore')" @click="tr.dropped = false"
						><Undo2 class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.restore') }}</span></button
					>
					<template v-else-if="!ro">
						<button v-if="tr.from && !tr.open" type="button" class="row-action reveal" :title="t('tableDesignMore.edit')" @click="tr.open = true"
							><Pencil class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.edit') }}</span></button
						>
						<button v-else-if="tr.from" type="button" class="row-action" :title="t('tableDesignMore.restore')" @click="tr.open = false"
							><X class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.restore') }}</span></button
						>
						<button type="button" class="row-action reveal hover:text-danger" :title="tr.from ? t('tableDesignMore.drop') : t('tableDesignMore.remove')" @click="drop(ex.triggers, tr)"
							><Trash2 class="size-3.5" /><span class="sr-only">{{ t('tableDesignMore.drop') }}</span></button
						>
					</template>
				</div>
				<!-- an existing trigger the form can not restate: its definition -->
				<div v-if="tr.open && !tr.dropped && !tr.editable" class="flex flex-col gap-2 px-3 pb-3 text-xs">
					<p class="hint mb-0"><Info class="mt-0.5 size-3.5 shrink-0" /> {{ t('tableDesignMore.notEditable') }}</p>
					<div class="overflow-hidden rounded-md border border-zinc-200"><UiCodeView :text="tr.definition" language="sql" :engine="ctx.engine.value" fit :max-height="240" /></div>
				</div>
				<!-- the form: one label column, controls beside it -->
				<div v-else-if="tr.open && !tr.dropped" class="form-grid px-3 pt-1 pb-3 text-xs">
					<span class="label">{{ t('tableDesignMore.timing') }}</span>
					<div class="flex flex-wrap items-center gap-x-6 gap-y-2">
						<div class="segmented" role="group" :aria-label="t('tableDesignMore.timing')">
							<button v-for="tm in ts.timings" :key="tm" type="button" class="kw" :class="tr.timing === tm ? 'on' : ''" :aria-pressed="tr.timing === tm" @click="tr.timing = tm">{{ tm }}</button>
						</div>
						<div class="flex items-center gap-3">
							<span class="text-zinc-500">{{ t('tableDesignMore.events') }}</span>
							<div class="segmented" role="group" :aria-label="t('tableDesignMore.events')">
								<button v-for="e in TRIGGER_EVENTS" :key="e" type="button" class="kw" :class="tr.events.includes(e) ? 'on' : ''" :aria-pressed="tr.events.includes(e)" @click="toggleEvent(tr, e)">{{ e }}</button>
							</div>
						</div>
					</div>
					<template v-if="ts.rowLevel && ts.statementLevel">
						<span class="label">{{ t('tableDesignMore.level') }}</span>
						<div>
							<div class="segmented" role="group" :aria-label="t('tableDesignMore.level')">
								<button type="button" :class="tr.forEachRow ? 'on' : ''" :aria-pressed="tr.forEachRow" @click="tr.forEachRow = true">{{ t('tableDesignMore.forEachRow') }}</button>
								<button type="button" :class="!tr.forEachRow ? 'on' : ''" :aria-pressed="!tr.forEachRow" @click="tr.forEachRow = false">{{ t('tableDesignMore.forEachStatement') }}</button>
							</div>
						</div>
					</template>
					<template v-if="ts.updateOf && tr.events.includes('UPDATE')">
						<span class="label self-start pt-1">{{ t('tableDesignMore.updateOf') }}</span>
						<div class="flex flex-wrap items-center gap-1">
							<button
								v-for="row in named"
								:key="row.key"
								type="button"
								class="chip"
								:class="tr.updateOf.includes(row.key) ? 'chip-on' : ''"
								:aria-pressed="tr.updateOf.includes(row.key)"
								@click="tr.updateOf = toggle(tr.updateOf, row.key)"
							>
								{{ row.name }}
							</button>
							<span v-if="!tr.updateOf.length" class="ml-2 text-zinc-400">{{ t('tableDesignMore.updateOfAny') }}</span>
						</div>
					</template>
					<template v-if="ts.when">
						<label class="label" :for="`when-${tr.key}`">{{ t('tableDesignMore.when') }}</label>
						<input :id="`when-${tr.key}`" v-model="tr.when" class="field w-full" spellcheck="false" maxlength="10000" :placeholder="t('tableDesignMore.whenPlaceholder')" />
					</template>
					<!-- PostgreSQL: the function -->
					<template v-if="ts.functions">
						<span class="label">{{ t('tableDesignMore.function') }}</span>
						<div class="flex min-w-0 items-center gap-2">
							<div class="segmented shrink-0" role="group" :aria-label="t('tableDesignMore.function')">
								<button type="button" :class="tr.fnMode === 'existing' ? 'on' : ''" :aria-pressed="tr.fnMode === 'existing'" @click="setFnMode(tr, 'existing')">{{ t('tableDesignMore.existingFunction') }}</button>
								<button type="button" :class="tr.fnMode === 'new' ? 'on' : ''" :aria-pressed="tr.fnMode === 'new'" @click="setFnMode(tr, 'new')">{{ t('tableDesignMore.newFunction') }}</button>
							</div>
							<div v-if="tr.fnMode === 'existing' && functionOptions.length" class="w-72 min-w-0">
								<UiSelect
									:model-value="tr.fnName ? `${tr.fnSchema}${SEP}${tr.fnName}` : ''"
									:options="functionOptions"
									:label="t('tableDesignMore.functionPick')"
									:placeholder="t('tableDesignMore.functionPick')"
									variant="field"
									searchable
									@update:model-value="setFunction(tr, $event)"
								/>
							</div>
							<input
								v-else
								v-model="tr.fnName"
								class="field w-72 min-w-0"
								spellcheck="false"
								maxlength="128"
								:placeholder="t('tableDesignMore.functionName')"
								:aria-label="t('tableDesignMore.functionName')"
								:aria-invalid="!tr.fnName.trim()"
							/>
						</div>
						<template v-if="tr.fnMode === 'new'">
							<span class="label self-start pt-1.5">{{ t('tableDesignMore.functionBody') }}</span>
							<UiSqlField v-model="tr.functionBody" :engine="ctx.engine.value" :label="t('tableDesignMore.functionBody')" />
						</template>
						<template v-else-if="sourceOf(tr)">
							<span class="label self-start pt-1.5">{{ t('tableDesignMore.functionSource') }}</span>
							<div class="min-w-0 overflow-hidden rounded-md border border-zinc-200"><UiCodeView :text="sourceOf(tr)" language="sql" :engine="ctx.engine.value" fit :max-height="200" /></div>
						</template>
					</template>
					<template v-else>
						<span class="label self-start pt-1.5">{{ t('tableDesignMore.body') }}</span>
						<UiSqlField v-model="tr.body" :engine="ctx.engine.value" :label="t('tableDesignMore.body')" />
					</template>
				</div>
			</li>
		</ul>
	</section>

	<!-- ---- options: comments, MySQL table options ---- -->
	<section v-if="hasOptions" class="mt-6 scroll-mt-12" data-section="options">
		<div class="section-head">
			<h3>{{ t('tableDesignMore.options') }}</h3>
		</div>
		<div class="flex flex-col gap-4 rounded-lg border border-zinc-200 p-3 text-xs">
			<div v-if="support?.tableOptions" class="flex flex-col gap-2">
				<div class="grid grid-cols-3 gap-3">
					<label class="flex flex-col gap-1">
						<span class="text-zinc-500">{{ t('tableDesignMore.engine') }}</span>
						<input v-model="ex.options.engine" class="field" spellcheck="false" maxlength="64" :list="`${listId}-engine`" :placeholder="t('tableDesignMore.serverDefault')" :disabled="ro" />
					</label>
					<label class="flex flex-col gap-1">
						<span class="text-zinc-500">{{ t('tableDesignMore.charset') }}</span>
						<input
							:value="ex.options.charset"
							class="field"
							spellcheck="false"
							maxlength="64"
							:list="`${listId}-charset`"
							:placeholder="t('tableDesignMore.serverDefault')"
							:disabled="ro"
							@input="setCharset(($event.target as HTMLInputElement).value)"
						/>
					</label>
					<label class="flex flex-col gap-1">
						<span class="text-zinc-500">{{ t('tableDesignMore.collation') }}</span>
						<input v-model="ex.options.collation" class="field" spellcheck="false" maxlength="64" :list="`${listId}-collation`" :placeholder="t('tableDesignMore.serverDefault')" :disabled="ro" />
					</label>
				</div>
				<p v-if="!ctx.creating" class="hint mb-0"><Info class="mt-0.5 size-3.5 shrink-0" /> {{ t('tableDesignMore.charsetHint') }}</p>
				<datalist :id="`${listId}-engine`"><option v-for="e in ENGINES" :key="e" :value="e"></option></datalist>
				<datalist :id="`${listId}-charset`"><option v-for="c in CHARSETS" :key="c" :value="c"></option></datalist>
				<datalist :id="`${listId}-collation`"><option v-for="c in collations" :key="c" :value="c"></option></datalist>
			</div>
			<template v-if="columnComment">
				<label class="flex flex-col gap-1">
					<span class="text-zinc-500">{{ t('tableDesignMore.tableComment') }}</span>
					<input v-model="ex.comment" class="field" maxlength="4000" :placeholder="t('tableDesignMore.commentPlaceholder')" :disabled="ro" />
				</label>
				<div class="flex flex-col gap-1">
					<span class="text-zinc-500">{{ t('tableDesignMore.columnComments') }}</span>
					<div class="overflow-hidden rounded-md border border-zinc-100">
						<label v-for="row in named" :key="row.key" class="flex h-8 items-center gap-2 border-b border-zinc-100 pr-1 pl-3 last:border-b-0">
							<span class="w-48 shrink-0 truncate font-mono text-zinc-700">{{ row.name }}</span>
							<input v-model="row.comment" class="cell min-w-0 flex-1" maxlength="4000" :placeholder="t('tableDesignMore.commentPlaceholder')" :disabled="ro || commentLocked(row)" />
						</label>
					</div>
				</div>
			</template>
		</div>
	</section>
</template>

<style scoped>
	@reference '../../style.css';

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
	.reveal {
		@apply opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100;
	}
	.meta {
		@apply truncate text-[11px] text-zinc-400;
	}
	.hint {
		@apply mb-2 flex gap-2 text-xs leading-relaxed text-zinc-500;
	}
	.field {
		@apply h-7 rounded-md border border-zinc-200 bg-white px-2 font-mono text-xs text-zinc-900 transition-colors outline-none placeholder:text-zinc-300 hover:border-zinc-300 focus:border-zinc-500 disabled:bg-zinc-50 disabled:text-zinc-500;
	}
	.field[aria-invalid='true'] {
		@apply border-rose-300;
	}
	.cell {
		@apply h-7 rounded-md border border-transparent bg-transparent px-2 text-xs text-zinc-900 transition-colors outline-none placeholder:text-zinc-300 hover:border-zinc-200 focus:border-zinc-400 focus:bg-white disabled:text-zinc-500;
	}
	/* Toggles for column names: quiet until chosen, chosen ones as a small surface step (like a pressed tool). */
	.chip {
		@apply inline-flex h-6 items-center rounded-md px-2 font-mono text-[11px] text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800;
	}
	.chip-on {
		@apply bg-zinc-100 text-zinc-900 shadow-[inset_0_0_0_1px_var(--color-zinc-300)];
	}
	/* The app's segmented control (as in the table view's Data · Text · Structure). */
	.segmented {
		@apply inline-flex h-7 items-center rounded-md bg-zinc-100 p-0.5;
	}
	.segmented button {
		@apply h-6 rounded px-2.5 text-xs whitespace-nowrap text-zinc-500 transition-colors hover:text-zinc-900;
	}
	.segmented button.kw {
		@apply font-mono text-[11px];
	}
	.segmented button.on {
		@apply bg-white text-zinc-900 shadow-xs;
	}
	/* Forms inside a row: labels in one column, controls beside them. */
	.form-grid {
		@apply grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-x-4 gap-y-3;
	}
	.label {
		@apply text-zinc-500;
	}
</style>
