<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Plus, Sparkles, Trash2, X } from 'lucide-vue-next';
	import {
		BOARD_VARIABLES_MAX,
		VARIABLE_CHOICES_MAX,
		VARIABLE_NAME_PATTERN,
		VARIABLE_OPTIONS_MAX,
		VARIABLE_TYPES,
		VARIABLE_VALUE_MAX,
		isValueVariable,
		paramNamesOf,
		resolveConnection,
		suggestOptions,
		plainCopy,
		variableValueProblem,
		variablesUsedBy,
		type Board,
		type BoardVariable,
		type VariableType,
	} from '../../../shared/boards';
	import { getPlatform, isSqlPlatform, isTimeSeries } from '../../../shared/platforms';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { useBoards } from '../../composables/useBoards';
	import { useExplorer } from '../../composables/useExplorer';
	import { environmentById, environmentName, environments } from '../../composables/useEnvironments';

	/**
	 * The variables of a View. A connection variable has options, every option one connection (Prod,
	 * Staging, Dev …), suggested from the environments if wanted: the connections of one platform that
	 * carry an environment, one option each. A value variable (text, number, date, date range, selection)
	 * is an input in the toolbar that widgets use in their SQL as `:name`, bound as a parameter.
	 */
	const props = defineProps<{ board: Board }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const boards = useBoards();
	const explorer = useExplorer();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const draft = ref<BoardVariable[]>(plainCopy(props.board.variables));
	const connectionOptions = computed(() =>
		explorer.connections.value
			.filter(c => isSqlPlatform(c.engine) || isTimeSeries(c.engine))
			.map(c => {
				const env = environmentById(c.environment);
				return { value: c.id, label: c.name, detail: [getPlatform(c.engine).label, env ? environmentName(env) : ''].filter(Boolean).join(' · ') };
			}),
	);
	const usedBy = (id: string): number => props.board.widgets.filter(w => w.source.variableId === id).length;
	/** Widgets whose SQL uses a value variable as it is stored now (`:name`). */
	function usedInSql(id: string): number {
		const variable = props.board.variables.find(v => v.id === id);
		if (!variable || !isValueVariable(variable)) return 0;
		return props.board.widgets.filter(w => {
			const sql = w.source.kind === 'sql' ? (w.source.sql ?? '') : w.source.kind === 'view' ? (explorer.virtualViews.value.find(v => v.id === w.source.viewId)?.sql ?? '') : '';
			const resolved = resolveConnection(props.board, w.source);
			const engine = (resolved.ok ? explorer.connections.value.find(c => c.id === resolved.connectionId)?.engine : undefined) ?? 'postgres';
			return variablesUsedBy({ variables: [variable] }, sql, engine).length > 0;
		}).length;
	}
	const kindOptions = computed(() => VARIABLE_TYPES.map(type => ({ value: type, label: t(`params.variables.kinds.${type}`) })));
	function setKind(variable: BoardVariable, type: VariableType): void {
		variable.type = type;
		if (type !== 'connection') variable.options = [];
		if (type !== 'select') delete variable.choices;
		else variable.choices ??= [];
		if (type === 'connection') delete variable.defaultValue;
		else if (variable.defaultValue && variableValueProblem(variable, variable.defaultValue)) delete variable.defaultValue;
	}
	/** Choices of a select variable, edited as lines. */
	const choicesText = (variable: BoardVariable): string => (variable.choices ?? []).join('\n');
	const setChoices = (variable: BoardVariable, text: string): void =>
		void (variable.choices = [
			...new Set(
				text
					.split('\n')
					.map(c => c.trim().slice(0, VARIABLE_VALUE_MAX))
					.filter(Boolean),
			),
		].slice(0, VARIABLE_CHOICES_MAX));
	const useText = (variable: BoardVariable): string =>
		paramNamesOf(variable)
			.map(n => `:${n}`)
			.join(', ');

	function addVariable(): void {
		const taken = new Set(draft.value.map(v => v.name.toLowerCase()));
		let name = 'env';
		for (let n = 2; taken.has(name.toLowerCase()); n++) name = `env${n}`;
		draft.value.push({ id: crypto.randomUUID(), name, type: 'connection', options: [] });
	}
	const addOption = (variable: BoardVariable): void => void variable.options.push({ id: crypto.randomUUID(), label: '', connectionId: connectionOptions.value[0]?.value ?? '' });
	/** Reference connection per variable for the suggestion. */
	const suggestFrom = ref<Record<string, string>>({});
	function suggest(variable: BoardVariable): void {
		const reference = explorer.connections.value.find(c => c.id === (suggestFrom.value[variable.id] || variable.options[0]?.connectionId));
		if (!reference) return;
		const kept = new Map(variable.options.map(o => [o.connectionId, o.id]));
		variable.options = suggestOptions(reference, explorer.connections.value, environments.value, environmentName)
			.slice(0, VARIABLE_OPTIONS_MAX)
			.map(o => ({ id: kept.get(o.connectionId) ?? crypto.randomUUID(), ...o }));
	}

	const problems = computed(() =>
		draft.value.map(v => {
			if (!VARIABLE_NAME_PATTERN.test(v.name)) return t('boards.variables.nameInvalid');
			if (draft.value.some(o => o !== v && o.name.toLowerCase() === v.name.toLowerCase())) return t('boards.variables.nameTaken');
			if (v.type === 'dateRange') {
				const taken = paramNamesOf(v).filter(n => draft.value.some(o => o !== v && o.name.toLowerCase() === n.toLowerCase()));
				if (taken.length) return t('params.variables.rangeTaken', { names: paramNamesOf(v).join(', ') });
			}
			if (v.type === 'connection') {
				if (!v.options.length || v.options.some(o => !o.label.trim() || !o.connectionId)) return t('boards.variables.needsOption');
				return '';
			}
			if (v.type === 'select' && !(v.choices ?? []).length) return t('params.variables.needsChoices');
			if (v.defaultValue && variableValueProblem(v, v.defaultValue)) return t('params.variables.badDefault');
			return '';
		}),
	);
	const removedInUse = computed(() => props.board.variables.some(v => (usedBy(v.id) || usedInSql(v.id)) && !draft.value.some(d => d.id === v.id)));
	const error = ref<string>('');
	const saving = ref<boolean>(false);
	async function save(): Promise<void> {
		if (problems.value.some(Boolean) || removedInUse.value) return;
		saving.value = true;
		error.value = '';
		try {
			await boards.update(props.board.id, d => {
				d.variables = draft.value.map(v => ({
					...v,
					name: v.name.trim(),
					...(v.label?.trim() ? { label: v.label.trim() } : { label: undefined }),
					options: v.type === 'connection' ? v.options.map(o => ({ ...o, label: o.label.trim() })) : [],
				}));
				for (const v of d.variables) {
					if (!v.label) delete v.label;
					if (!v.defaultValue?.trim()) delete v.defaultValue;
					else v.defaultValue = v.defaultValue.trim();
					if (v.type !== 'select') delete v.choices;
				}
				// A value entered in the toolbar stays while its variable keeps its kind (and, for a selection, is still a choice).
				const before = new Map(props.board.variables.map(v => [v.id, v.type]));
				d.values = Object.fromEntries(Object.entries(d.values ?? {}).filter(([id, value]) => d.variables.some(v => v.id === id && v.type !== 'connection' && before.get(id) === v.type && !variableValueProblem(v, value))));
				// A picked option that is gone falls back to the first.
				d.selection = Object.fromEntries(Object.entries(d.selection).filter(([id, option]) => d.variables.some(v => v.id === id && v.options.some(o => o.id === option))));
			});
			dialog.value?.close();
		} catch (err) {
			error.value = boards.errorText(err);
		} finally {
			saving.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t('boards.variables.title')" :close-label="t('boards.cancel')" width="max-w-2xl" @close="emit('close')">
		<p class="mb-1 text-xs leading-relaxed text-zinc-500">{{ t('boards.variables.hint') }}</p>
		<p class="mb-4 text-xs leading-relaxed text-zinc-500">{{ t('params.variables.hint') }}</p>
		<div class="flex flex-col gap-4">
			<section v-for="(variable, i) in draft" :key="variable.id" class="rounded-xl border border-zinc-200 p-3">
				<div class="flex items-end gap-2">
					<label class="block w-40">
						<span class="sub-label">{{ t('boards.variables.name') }}</span>
						<input v-model="variable.name" class="field-input h-8 font-mono text-xs" spellcheck="false" maxlength="40" :aria-invalid="!!problems[i] && !VARIABLE_NAME_PATTERN.test(variable.name)" />
					</label>
					<label class="block flex-1">
						<span class="sub-label">{{ t('boards.variables.label') }}</span>
						<input v-model="variable.label" class="field-input h-8 text-xs" maxlength="60" :placeholder="variable.name" />
					</label>
					<div class="w-32">
						<span class="sub-label">{{ t('params.variables.kind') }}</span>
						<span :title="usedBy(variable.id) || usedInSql(variable.id) ? t('boards.variables.inUseBlock') : undefined">
							<UiSelect
								:model-value="variable.type"
								:options="kindOptions"
								:label="t('params.variables.kind')"
								block
								:class="{ 'pointer-events-none opacity-50': usedBy(variable.id) > 0 || usedInSql(variable.id) > 0 }"
								@update:model-value="type => setKind(variable, type)"
							/>
						</span>
					</div>
					<button type="button" class="tool" :title="t('boards.variables.remove')" :disabled="usedBy(variable.id) > 0 || usedInSql(variable.id) > 0" @click="draft.splice(i, 1)"><Trash2 class="size-4" /></button>
				</div>
				<p v-if="usedBy(variable.id)" class="mt-1 text-[11px] text-zinc-400">{{ t('boards.variables.inUse', { n: usedBy(variable.id) }, usedBy(variable.id)) }}</p>
				<p v-if="usedInSql(variable.id)" class="mt-1 text-[11px] text-zinc-400">{{ t('params.variables.usedInSql', { n: usedInSql(variable.id) }, usedInSql(variable.id)) }}</p>

				<!-- Value variable: what the SQL writes, the starting value and, for a selection, its choices. -->
				<template v-if="variable.type !== 'connection'">
					<p class="mt-2 font-mono text-[11px] text-zinc-500" data-selectable>{{ t('params.variables.use', { params: useText(variable) }) }}</p>
					<div class="mt-2 flex items-start gap-2">
						<label v-if="variable.type === 'select'" class="block flex-1">
							<span class="sub-label">{{ t('params.variables.choices') }}</span>
							<textarea
								:value="choicesText(variable)"
								class="field-input h-24 resize-none py-1.5 font-mono text-xs"
								spellcheck="false"
								:placeholder="t('params.variables.choicesHint')"
								@change="setChoices(variable, ($event.target as HTMLTextAreaElement).value)"
							/>
						</label>
						<label class="block w-56">
							<span class="sub-label">{{ t('params.variables.defaultValue') }}</span>
							<UiSelect
								v-if="variable.type === 'select'"
								:model-value="variable.defaultValue ?? variable.choices?.[0] ?? ''"
								:options="(variable.choices ?? []).map(c => ({ value: c, label: c }))"
								:label="t('params.variables.defaultValue')"
								block
								@update:model-value="value => (variable.defaultValue = value)"
							/>
							<input
								v-else
								v-model="variable.defaultValue"
								class="field-input h-8 font-mono text-xs"
								spellcheck="false"
								:maxlength="VARIABLE_VALUE_MAX"
								:placeholder="variable.type === 'date' ? 'YYYY-MM-DD' : variable.type === 'dateRange' ? 'YYYY-MM-DD/YYYY-MM-DD' : t('params.variables.empty')"
								:aria-invalid="!!variable.defaultValue && !!variableValueProblem(variable, variable.defaultValue)"
							/>
						</label>
					</div>
					<p v-if="problems[i]" class="field-error">{{ problems[i] }}</p>
				</template>

				<template v-else>
					<span class="sub-label mt-3">{{ t('boards.variables.options') }}</span>
					<div class="flex flex-col gap-1.5">
						<div v-for="(option, j) in variable.options" :key="option.id" class="flex items-center gap-2">
							<input v-model="option.label" class="field-input w-36" maxlength="60" :placeholder="t('boards.variables.optionLabel')" />
							<div class="min-w-0 flex-1"><UiSelect v-model="option.connectionId" :options="connectionOptions" :label="t('boards.editor.connection')" block searchable /></div>
							<button type="button" class="tool" :title="t('boards.variables.removeOption')" @click="variable.options.splice(j, 1)"><X class="size-4" /></button>
						</div>
					</div>
					<div class="mt-2 flex flex-wrap items-center gap-2">
						<button type="button" class="quiet" :disabled="variable.options.length >= VARIABLE_OPTIONS_MAX" @click="addOption(variable)"><Plus class="size-3.5" />{{ t('boards.variables.addOption') }}</button>
						<span class="ml-auto text-[11px] text-zinc-400">{{ t('boards.variables.suggestFrom') }}</span>
						<div class="w-48">
							<UiSelect
								:model-value="suggestFrom[variable.id] || variable.options[0]?.connectionId || ''"
								:options="connectionOptions"
								:label="t('boards.variables.suggestFrom')"
								block
								searchable
								@update:model-value="value => (suggestFrom[variable.id] = value)"
							/>
						</div>
						<button type="button" class="quiet" :title="t('boards.variables.suggestHint')" @click="suggest(variable)"><Sparkles class="size-3.5" />{{ t('boards.variables.suggest') }}</button>
					</div>
					<p v-if="problems[i]" class="field-error">{{ problems[i] }}</p>
				</template>
			</section>
			<button type="button" class="quiet self-start" :disabled="draft.length >= BOARD_VARIABLES_MAX" @click="addVariable"><Plus class="size-3.5" />{{ t('boards.variables.add') }}</button>
			<p v-if="removedInUse" class="field-error">{{ t('boards.variables.inUseBlock') }}</p>
			<p v-if="error" class="field-error">{{ error }}</p>
		</div>
		<template #footer>
			<span class="ml-auto" />
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('boards.cancel') }}</button>
			<button type="button" class="btn-primary" :disabled="saving || problems.some(Boolean) || removedInUse" @click="save">{{ t('boards.variables.save') }}</button>
		</template>
	</UiDialog>
</template>

<style scoped>
	@reference '../../style.css';

	.sub-label {
		@apply mb-1 block text-[11px] text-zinc-500;
	}
	.tool {
		@apply grid size-8 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-30;
	}
	.quiet {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
</style>
