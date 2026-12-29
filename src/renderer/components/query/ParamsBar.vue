<script setup lang="ts">
	import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Gauge, Play, Plus, X } from 'lucide-vue-next';
	import { PARAM_TYPES, bindValue, paramLabel, type ParamType, type ParamValue, type QueryParams } from '../../../shared/sqlParams';
	import { isIdentKind, type ParamSpec } from '../../../shared/paramSpecs';
	import type { SchemaInfo } from '../../../shared/ipc';
	import type { PendingRun } from './useStatementRunner';
	import UiSelect from '../ui/UiSelect.vue';
	import UiDateTimeInput from '../ui/UiDateTimeInput.vue';
	import { shortcut } from '../../keys';

	/**
	 * The values of a statement's parameters, asked for under the editor when it runs: one row per
	 * `:name` with its type and value. Enter runs, Escape closes. The values are bound by the driver.
	 * With one parameter, "Weiterer Wert" adds a value (a pasted list adds one per entry): the query then
	 * runs once per value, ready to compare. The values then sit side by side as small fields that wrap.
	 * Typed parameters (a console opened from a snippet) keep their type and get their own control: a date
	 * field, a list of choices, or a searchable list of the connection's schemas, tables or columns.
	 */
	const props = defineProps<{ pending: PendingRun; connectionId?: string; schemas?: SchemaInfo[]; columns?: Record<string, Record<string, string[]>> }>();
	const emit = defineEmits<{ cancel: [] }>();
	const { t } = useI18n();

	const values = reactive<QueryParams>(JSON.parse(JSON.stringify(props.pending.values)) as QueryParams);
	/** Further sets of values (runs 2, 3, …); the type of each name is the one of the first set. */
	const extra = reactive<Record<string, string>[]>([]);
	// Several values only for a query with exactly one parameter: each value is one run.
	// Names (schema, table, column) are one per run: the multi-value run is for values only.
	const multi = computed(() => props.pending.kind === 'run' && !!props.pending.resumeMany && props.pending.names.length === 1 && !identSpec(props.pending.names[0]));
	const MAX_SETS = 20;
	const only = (): string => props.pending.names[0];
	/** Several values make sense for typed-in values, not for NULL or true/false. */
	const multiType = computed(() => multi.value && !['null', 'boolean'].includes(values[only()]?.type ?? ''));
	/** Adds an empty value and puts the cursor in it. */
	function addSet(): void {
		if (extra.length >= MAX_SETS - 1) return;
		extra.push({ [only()]: '' });
		void nextTick(() => [...(root.value?.querySelectorAll<HTMLInputElement>('[data-value] input, input[data-value]') ?? [])].at(-1)?.focus());
	}
	/** Removes value `set` (0: the first); the next one moves up. */
	function removeSet(set: number): void {
		if (set === 0) {
			if (!extra.length) return;
			values[only()].value = extra[0][only()] ?? '';
			extra.splice(0, 1);
		} else extra.splice(set - 1, 1);
	}
	/** A pasted list (`5, 7, 12` or one per line) becomes one value each, from the field pasted into. */
	function onPaste(event: ClipboardEvent, set: number): void {
		if (!multiType.value || specOf(only())?.kind === 'choice') return;
		const parts = (event.clipboardData?.getData('text') ?? '')
			.split(/[\n,;\t]+/)
			.map(v => v.trim())
			.filter(Boolean);
		if (parts.length < 2) return;
		event.preventDefault();
		setValue(set, only(), parts[0]);
		const room = MAX_SETS - 1 - extra.length;
		extra.splice(set, 0, ...parts.slice(1, 1 + room).map(v => ({ [only()]: v })));
	}
	/** Value of `name` in set `set` (0: the first set). */
	const valueAt = (set: number, name: string): { type: ParamValue['type']; value: string } => (set === 0 ? values[name] : { type: values[name].type, value: extra[set - 1]?.[name] ?? '' });
	function setValue(set: number, name: string, value: string): void {
		if (set === 0) values[name].value = value;
		else extra[set - 1][name] = value;
	}
	const sets = (): QueryParams[] => [values, ...extra.map(e => Object.fromEntries(props.pending.names.map(n => [n, valueAt(extra.indexOf(e) + 1, n)])))].map(v => JSON.parse(JSON.stringify(v)) as QueryParams);
	// A new run (other statement) brings its own names: keep what was typed for names that stay.
	watch(
		() => props.pending,
		next => {
			for (const name of Object.keys(values)) if (!next.names.includes(name)) delete values[name];
			for (const name of next.names) values[name] ??= { ...next.values[name] };
			if (next.names.length !== 1 || next.kind !== 'run') extra.splice(0);
		},
	);

	// ---- typed parameters: their own control, names from the connection's catalog ----
	const specOf = (name: string): ParamSpec | undefined => props.pending.specs?.[name];
	const identSpec = (name: string): boolean => {
		const spec = specOf(name);
		return !!spec && isIdentKind(spec.kind);
	};
	/** Columns read on demand for tables the completion catalog does not have (yet). */
	const loadedColumns = reactive<Record<string, string[]>>({});
	const SEP = '\u0001';
	/** Schema a table parameter's tables come from: its schema parameter's value; null: every schema. */
	const parentSchema = (spec: ParamSpec): string | null => (spec.parent ? (values[spec.parent]?.value ?? '') : null);
	/** Where a table parameter's table is: schema and name. */
	function tableOf(name: string): { schema: string; table: string } | null {
		const spec = specOf(name);
		const value = values[name];
		if (!spec || spec.kind !== 'table' || !value?.value) return null;
		const parent = parentSchema(spec);
		return { schema: parent ?? value.schema ?? '', table: value.value };
	}
	function columnsOf(schema: string, table: string): string[] | undefined {
		return props.columns?.[schema]?.[table] ?? loadedColumns[`${schema}${SEP}${table}`];
	}
	/** The options of a name parameter; the value of a table without schema parameter is `schema` + SEP + `table`. */
	function identOptions(name: string): { value: string; label: string; detail?: string }[] {
		const spec = specOf(name);
		const schemas = props.schemas ?? [];
		if (!spec) return [];
		if (spec.kind === 'schema') return schemas.map(s => ({ value: s.name, label: s.name }));
		if (spec.kind === 'table') {
			const parent = parentSchema(spec);
			if (parent !== null) return (schemas.find(s => s.name === parent)?.tables ?? []).map(tb => ({ value: tb.name, label: tb.name }));
			const many = schemas.length > 1;
			return schemas.flatMap(s => s.tables.map(tb => ({ value: `${s.name}${SEP}${tb.name}`, label: tb.name, ...(many ? { detail: s.name } : {}) })));
		}
		const table = spec.parent ? tableOf(spec.parent) : null;
		if (!table) return [];
		return (columnsOf(table.schema, table.table) ?? []).map(c => ({ value: c, label: c }));
	}
	/** The select's value for a name parameter. */
	function identModel(name: string): string {
		const spec = specOf(name);
		const value = values[name];
		if (!spec || !value) return '';
		return spec.kind === 'table' && !spec.parent ? (value.value ? `${value.schema ?? ''}${SEP}${value.value}` : '') : value.value;
	}
	function setIdent(name: string, picked: string): void {
		const spec = specOf(name);
		if (!spec) return;
		if (spec.kind === 'table' && !spec.parent) {
			const [schema, table] = picked.split(SEP);
			values[name] = { type: 'table', value: table ?? '', schema: schema ?? '', qualified: true };
		} else values[name] = { type: spec.kind as ParamValue['type'], value: picked };
	}
	const choiceOptions = (name: string): { value: string; label: string }[] => (specOf(name)?.choices ?? []).map(c => ({ value: c, label: c }));
	function specProblem(name: string, spec: ParamSpec, set: number): string {
		const value = valueAt(set, name).value;
		if (!value) return t('params.typed.pick');
		if (spec.kind === 'choice') return spec.choices?.includes(value) ? '' : t('params.typed.notChoice');
		if (spec.kind === 'column' && !identOptions(name).length) return t('params.typed.noColumns');
		return identOptions(name).some(o => o.value === identModel(name)) ? '' : t('params.typed.notInCatalog');
	}
	// A table given by name only (a default): placed in the schema that has it.
	watch(
		() => props.schemas,
		schemas => {
			for (const name of props.pending.names) {
				const spec = specOf(name);
				const value = values[name];
				if (spec?.kind !== 'table' || spec.parent || !value?.value || value.schema) continue;
				const [schema, table] =
					value.value.includes('.') && !schemas?.some(s => s.tables.some(tb => tb.name === value.value)) ? [value.value.slice(0, value.value.indexOf('.')), value.value.slice(value.value.indexOf('.') + 1)] : [undefined, value.value];
				const found = schemas?.find(s => (schema === undefined || s.name === schema) && s.tables.some(tb => tb.name === table));
				if (found) values[name] = { type: 'table', value: table, schema: found.name, qualified: true };
			}
		},
		{ immediate: true },
	);
	// Columns of a table the catalog does not list yet are read when the table is picked.
	watch(
		() => props.pending.names.map(n => (specOf(n)?.kind === 'column' && specOf(n)?.parent ? tableOf(specOf(n)!.parent!) : null)),
		async tables => {
			for (const table of tables) {
				if (!table || !props.connectionId || columnsOf(table.schema, table.table)) continue;
				const key = `${table.schema}${SEP}${table.table}`;
				loadedColumns[key] = [];
				try {
					loadedColumns[key] = (await window.api.connections.tableInfo(props.connectionId, table.schema, table.table)).columns.map(c => c.name);
				} catch {
					delete loadedColumns[key];
				}
			}
		},
		{ immediate: true, deep: true },
	);
	const kindLabel = (name: string): string => t(`params.typed.kinds.${specOf(name)!.kind}`);

	const typeOptions = computed(() => PARAM_TYPES.map(type => ({ value: type, label: t(`params.types.${type}`) })));
	const boolOptions = [
		{ value: 'true', label: 'true' },
		{ value: 'false', label: 'false' },
	];
	function setType(name: string, type: ParamType): void {
		const current = values[name];
		values[name] = { type, value: type === 'boolean' && !['true', 'false'].includes(current.value) ? 'true' : current.value };
	}
	/** Why a value does not fit its type (shown on the field); empty when it fits. */
	const problems = computed<Record<string, string>>(() =>
		Object.fromEntries(
			props.pending.names.flatMap(name =>
				[0, ...extra.map((_e, i) => i + 1)].map(set => {
					const key = set === 0 ? name : `${name}#${set}`;
					const value = valueAt(set, name);
					const spec = specOf(name);
					if (spec && value && (spec.kind === 'choice' || isIdentKind(spec.kind))) return [key, specProblem(name, spec, set)];
					if (!value || value.type === 'null' || value.type === 'text' || value.type === 'list') return [key, ''];
					try {
						bindValue(name, value);
						return [key, ''];
					} catch {
						return [key, t(`params.invalid.${value.type}`)];
					}
				}),
			),
		),
	);
	const tried = ref<boolean>(false);
	const firstProblem = computed(() => Object.keys(problems.value).find(k => problems.value[k]));
	const ready = computed(() => !firstProblem.value);

	const root = ref<HTMLElement | null>(null);
	function focusFirst(): void {
		const fields = [...(root.value?.querySelectorAll<HTMLInputElement>('input:not(:disabled)') ?? [])];
		(fields.find(f => !f.value) ?? fields[0])?.focus();
	}
	onMounted(() => void nextTick(focusFirst));

	function submit(): void {
		tried.value = true;
		if (!ready.value) return;
		if (extra.length && multi.value && props.pending.resumeMany) void props.pending.resumeMany(sets());
		else void props.pending.resume(JSON.parse(JSON.stringify(values)) as QueryParams);
	}
	function onKeydown(event: KeyboardEvent): void {
		if (event.key === 'Escape') {
			event.preventDefault();
			emit('cancel');
		} else if (event.key === 'Enter' && !event.isComposing && (event.target as HTMLElement).tagName === 'INPUT') {
			event.preventDefault();
			submit();
		}
	}

	defineExpose({ submit, values: (): QueryParams => JSON.parse(JSON.stringify(values)) as QueryParams, sets, focus: focusFirst });
	const problemKey = (set: number, name: string): string => (set === 0 ? name : `${name}#${set}`);
	const firstLabel = computed(() => (firstProblem.value ? paramLabel(firstProblem.value.split('#')[0]) : ''));
</script>

<template>
	<div ref="root" class="shrink-0 border-t border-zinc-200 bg-zinc-50 px-3 py-2" @keydown="onKeydown">
		<div class="flex items-center gap-2 pb-1.5">
			<span class="text-xs font-medium text-zinc-700">{{ t('params.title') }}</span>
			<span v-if="tried && firstProblem" class="truncate text-[11px] text-danger">{{ firstLabel }}: {{ problems[firstProblem] }}</span>
			<span v-else class="truncate text-[11px] text-zinc-400">{{ extra.length ? t('params.sets.hint', { n: extra.length + 1 }) : t('params.hint') }}</span>
			<span class="ml-auto" />
			<button v-if="multiType && !extra.length" type="button" class="quiet" :title="t('params.sets.addHint')" @click="addSet"><Plus class="size-3.5" />{{ t('params.sets.add') }}</button>
			<button type="button" class="quiet" @click="emit('cancel')"><X class="size-3.5" />{{ t('params.cancel') }}</button>
			<button type="button" class="run" :disabled="tried && !ready" @click="submit">
				<component :is="pending.kind === 'explain' ? Gauge : Play" class="size-3.5" />{{ pending.kind === 'explain' ? t('params.explain') : t('params.run') }}
				<kbd class="font-sans text-[11px] text-zinc-400">{{ shortcut('Enter') }}</kbd>
			</button>
		</div>
		<div class="grid max-h-44 gap-x-4 gap-y-1.5 overflow-y-auto" :style="{ gridTemplateColumns: extra.length ? 'minmax(0, 1fr)' : 'repeat(auto-fill, minmax(min(100%, 22rem), 1fr))' }">
			<!-- Several values of the one parameter: small fields side by side that wrap, each with ✕. -->
			<div v-if="extra.length" class="flex min-w-0 items-start gap-1.5">
				<code class="flex h-8 w-28 shrink-0 items-center truncate font-mono text-xs text-zinc-700" :title="paramLabel(only())">{{ paramLabel(only()) }}</code>
				<span v-if="specOf(only())" class="flex h-8 w-24 shrink-0 items-center truncate px-2 text-xs text-zinc-500">{{ kindLabel(only()) }}</span>
				<span v-else class="w-24 shrink-0">
					<UiSelect :model-value="values[only()].type as ParamType" :options="typeOptions" :label="t('params.type', { name: paramLabel(only()) })" variant="quiet" @update:model-value="type => setType(only(), type)" />
				</span>
				<div class="flex min-w-0 flex-1 flex-wrap gap-1.5">
					<div v-for="set in [0, ...extra.map((_e, i) => i + 1)]" :key="set" data-value class="group relative" :class="values[only()].type === 'datetime' ? 'mr-6 w-52' : 'w-36'">
						<UiSelect
							v-if="specOf(only())?.kind === 'choice'"
							:model-value="valueAt(set, only()).value"
							:options="choiceOptions(only())"
							:label="t('params.sets.value', { name: paramLabel(only()), n: set + 1 })"
							block
							@update:model-value="v => setValue(set, only(), v)"
						/>
						<UiDateTimeInput
							v-else-if="values[only()].type === 'datetime'"
							:model-value="valueAt(set, only()).value"
							:mode="specOf(only())?.kind === 'date' ? 'date' : 'datetime'"
							:invalid="tried && !!problems[problemKey(set, only())]"
							:placeholder="t('params.placeholders.datetime')"
							@update:model-value="v => setValue(set, only(), v)"
						/>
						<input
							v-else
							:value="valueAt(set, only()).value"
							spellcheck="false"
							class="h-8 w-full rounded-md border bg-white pr-7 pl-2.5 font-mono text-xs text-zinc-900 outline-none placeholder:text-zinc-300 focus:border-zinc-500"
							:class="tried && problems[problemKey(set, only())] ? 'border-rose-400' : 'border-zinc-200'"
							:inputmode="values[only()].type === 'number' ? 'decimal' : undefined"
							:placeholder="t('params.sets.placeholder', { n: set + 1 })"
							:aria-label="t('params.sets.value', { name: paramLabel(only()), n: set + 1 })"
							:title="problems[problemKey(set, only())] || undefined"
							@input="setValue(set, only(), ($event.target as HTMLInputElement).value)"
							@paste="onPaste($event, set)"
						/>
						<button
							type="button"
							tabindex="-1"
							class="absolute top-1.5 grid size-5 place-items-center rounded text-zinc-300 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:bg-zinc-100 hover:text-zinc-700"
							:class="values[only()].type === 'datetime' ? '-right-6' : 'right-1.5'"
							:title="t('params.sets.remove')"
							@click="removeSet(set)"
						>
							<X class="size-3" />
						</button>
					</div>
					<button
						v-if="extra.length < MAX_SETS - 1"
						type="button"
						class="grid size-8 place-items-center rounded-md border border-dashed border-zinc-300 text-zinc-400 hover:border-zinc-400 hover:text-zinc-700"
						:title="t('params.sets.add')"
						@click="addSet"
						><Plus class="size-3.5"
					/></button>
				</div>
			</div>
			<div v-for="name in extra.length ? [] : pending.names" :key="name" class="flex min-w-0 items-center gap-1.5">
				<code class="w-28 shrink-0 truncate font-mono text-xs text-zinc-700" :title="paramLabel(name)">{{ paramLabel(name) }}</code>
				<span v-if="specOf(name)" class="flex h-8 w-24 shrink-0 items-center truncate px-2 text-xs text-zinc-500">{{ kindLabel(name) }}</span>
				<span v-else class="w-24 shrink-0">
					<UiSelect :model-value="values[name].type as ParamType" :options="typeOptions" :label="t('params.type', { name: paramLabel(name) })" variant="quiet" @update:model-value="type => setType(name, type)" />
				</span>
				<div
					class="min-w-0 flex-1"
					:class="tried && problems[name] && (identSpec(name) || specOf(name)?.kind === 'choice') ? 'rounded-md ring-1 ring-rose-400' : ''"
					:title="identSpec(name) || specOf(name)?.kind === 'choice' ? problems[name] || undefined : undefined"
				>
					<UiSelect v-if="identSpec(name)" :model-value="identModel(name)" :options="identOptions(name)" :label="paramLabel(name)" :placeholder="t('params.typed.choose')" searchable block @update:model-value="v => setIdent(name, v)" />
					<UiSelect
						v-else-if="specOf(name)?.kind === 'choice'"
						:model-value="valueAt(0, name).value"
						:options="choiceOptions(name)"
						:label="paramLabel(name)"
						:placeholder="t('params.typed.choose')"
						block
						@update:model-value="v => setValue(0, name, v)"
					/>
					<input v-else-if="values[name].type === 'null'" class="h-8 w-full rounded-md border border-zinc-200 bg-zinc-100 px-2.5 font-mono text-xs text-zinc-400" :value="t('params.nullValue')" disabled />
					<UiSelect v-else-if="values[name].type === 'boolean'" :model-value="valueAt(0, name).value" :options="boolOptions" :label="paramLabel(name)" block @update:model-value="v => setValue(0, name, v)" />
					<UiDateTimeInput
						v-else-if="values[name].type === 'datetime'"
						:model-value="valueAt(0, name).value"
						:mode="specOf(name)?.kind === 'date' ? 'date' : 'datetime'"
						:invalid="tried && !!problems[name]"
						:placeholder="specOf(name)?.kind === 'date' ? 'YYYY-MM-DD' : t('params.placeholders.datetime')"
						@update:model-value="v => setValue(0, name, v)"
					/>
					<input
						v-else
						:value="valueAt(0, name).value"
						spellcheck="false"
						class="h-8 w-full rounded-md border bg-white px-2.5 font-mono text-xs text-zinc-900 outline-none placeholder:text-zinc-300 focus:border-zinc-500"
						:class="tried && problems[name] ? 'border-rose-400' : 'border-zinc-200'"
						:inputmode="values[name].type === 'number' ? 'decimal' : undefined"
						:placeholder="t(`params.placeholders.${values[name].type}`)"
						:aria-invalid="tried && !!problems[name]"
						:aria-label="paramLabel(name)"
						:title="problems[name] || undefined"
						@input="setValue(0, name, ($event.target as HTMLInputElement).value)"
						@paste="onPaste($event, 0)"
					/>
				</div>
			</div>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.quiet {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-200/60 hover:text-zinc-900;
	}
	.run {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-zinc-900 px-2.5 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-zinc-800 disabled:opacity-50;
	}
</style>
