<script setup lang="ts">
	import { computed, reactive, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { BookMarked, ClipboardCopy, Layers, PanelRight, Play, SquareTerminal, WandSparkles } from 'lucide-vue-next';
	import EngineBadge from '../ui/EngineBadge.vue';
	import CategoryDot from '../ui/CategoryDot.vue';
	import { getPlatform, hasQueries, PLATFORMS, type PlatformId } from '../../../shared/platforms';
	import { entryFits, QUERY_BOOK_PREFIX_PATTERN, QUERY_BOOK_DESCRIPTION_MAX, QUERY_BOOK_FOLDER_MAX, QUERY_BOOK_NAME_MAX } from '../../../shared/queryBook';
	import { bindValue, findParams } from '../../../shared/sqlParams';
	import { PARAM_SPEC_CHOICE_MAX, PARAM_SPEC_CHOICES_MAX, PARAM_SPEC_DEFAULT_MAX, PARAM_SPEC_KINDS, PARAM_SPEC_NAME_PATTERN, PARAM_SPECS_MAX, pruneSpecs, type ParamSpec, type ParamSpecKind } from '../../../shared/paramSpecs';
	import { splitStatements } from '../../../shared/sqlStatements';
	import { useQueryBook } from '../../composables/useQueryBook';
	import { useExplorer } from '../../composables/useExplorer';
	import { copyToClipboard } from '../../composables/useClipboard';
	import UiSelect from '../ui/UiSelect.vue';
	import UiDateTimeInput from '../ui/UiDateTimeInput.vue';
	import SqlEditor from './SqlEditor.vue';
	import { shortcut } from '../../keys';

	/**
	 * A snippet in its own tab: name and tools in one bar, the text, and a side panel like the View editor's
	 * with its details (platform, category, folder, shortcut, description) and its typed parameters. Every
	 * change is a draft until "Save" (⌘S). Opens or runs the text in a new console of a connection.
	 */
	const props = defineProps<{ entryId: string }>();
	const { t } = useI18n();
	const book = useQueryBook();
	const { connections, schemas, statusOf, categories } = useExplorer();
	/** The entry with the unsaved changes of this tab on top. */
	const entry = computed(() => book.view(props.entryId));
	const dirty = computed(() => book.isDirty(props.entryId));

	// ---- fields: typed into drafts, kept as unsaved changes until "Save" (⌘S) ----
	const name = ref<string>('');
	const folder = ref<string>('');
	const prefix = ref<string>('');
	const description = ref<string>('');
	/** Choices of each choice parameter as typed (comma separated), so typing a comma is not undone. */
	const choicesText = reactive<Record<string, string>>({});
	function fill(): void {
		name.value = entry.value?.name ?? '';
		folder.value = entry.value?.folder ?? '';
		prefix.value = entry.value?.prefix ?? '';
		description.value = entry.value?.description ?? '';
		for (const key of Object.keys(choicesText)) delete choicesText[key];
		for (const spec of entry.value?.params ?? []) if (spec.kind === 'choice') choicesText[spec.name] = (spec.choices ?? []).join(', ');
	}
	watch(() => entry.value?.id, fill, { immediate: true });
	// A rename from the explorer shows here too, unless the name was changed in this tab.
	watch(
		() => book.savedValue(props.entryId, 'name'),
		(value, old) => {
			if (value !== undefined && name.value.trim() === old) name.value = value;
		},
	);
	const change = (patch: Parameters<typeof book.draft>[1]): void => book.draft(props.entryId, patch);
	const nameValid = computed(() => !!name.value.trim());
	watch(name, value => change({ name: value.trim() || (book.savedValue(props.entryId, 'name') ?? '') }));
	const prefixValid = computed(() => !prefix.value.trim() || QUERY_BOOK_PREFIX_PATTERN.test(prefix.value.trim()));
	watch(prefix, value => change({ prefix: value.trim() || undefined }));
	watch(folder, value => change({ folder: value.trim() || undefined }));
	watch(description, value => change({ description: value.trim() || undefined }));

	const sql = computed<string>({
		get: () => entry.value?.sql ?? '',
		set: value => change({ sql: value }),
	});

	// ---- category: one of the connections' categories, or none ----
	const categoryOptions = computed(() => [{ value: '', label: t('explorer.uncategorized') }, ...categories.value.map(c => ({ value: c.id, label: c.name }))]);
	const categoryModel = computed<string>({
		get: () => (categories.value.some(c => c.id === entry.value?.categoryId) ? entry.value!.categoryId! : ''),
		set: value => change({ categoryId: value || undefined }),
	});
	const categoryColor = (id: string) => categories.value.find(c => c.id === id)?.color;

	// ---- platform: the entry's, or any ----
	const engineOptions = computed(() => [{ value: '', label: t('queryBook.anyEngine') }, ...PLATFORMS.filter(p => hasQueries(p.id)).map(p => ({ value: p.id as string, label: p.label }))]);
	const engineModel = computed<string>({
		get: () => entry.value?.engine ?? '',
		set: value => change({ engine: (value || undefined) as PlatformId | undefined }),
	});

	// ---- the connection it opens and runs in: the exact platform first, then the same SQL dialect ----
	const fitting = computed(() => connections.value.filter(c => hasQueries(c.engine) && (!entry.value || entryFits(entry.value, c.engine))));
	const ownEngine = computed(() => {
		const engine = entry.value?.engine;
		return engine ? fitting.value.filter(c => c.engine === engine) : fitting.value;
	});
	const sameDialect = computed(() => {
		const engine = entry.value?.engine;
		return engine ? fitting.value.filter(c => c.engine !== engine) : [];
	});
	const picked = ref<string>('');
	const connectionId = computed<string>({
		get: () => {
			if (fitting.value.some(c => c.id === picked.value)) return picked.value;
			// The one last worked in, else a connected one, else the first: of the exact platform before the others.
			for (const list of [ownEngine.value, sameDialect.value]) {
				const found = list.find(c => c.id === book.lastConnectionId.value) ?? list.find(c => statusOf(c.id) === 'connected');
				if (found) return found.id;
			}
			return (ownEngine.value[0] ?? sameDialect.value[0])?.id ?? '';
		},
		set: value => void (picked.value = value),
	});
	const connectionOptions = computed(() => [
		...ownEngine.value.map(c => ({ value: c.id, label: c.name, detail: getPlatform(c.engine).label })),
		...sameDialect.value.map(c => ({ value: c.id, label: c.name, detail: getPlatform(c.engine).label, group: t('queryBook.sameDialect') })),
	]);
	const engineOf = (id: string): PlatformId => fitting.value.find(c => c.id === id)?.engine ?? 'postgres';
	const connection = computed(() => connections.value.find(c => c.id === connectionId.value));
	/** The editor speaks the entry's platform, else the connection's. */
	const editorEngine = computed<PlatformId>(() => entry.value?.engine ?? connection.value?.engine ?? 'postgres');
	const editorSchemas = computed(() => (connection.value && (!entry.value?.engine || entryFits(entry.value, connection.value.engine)) ? (schemas.get(connection.value.id) ?? []) : []));

	// ---- parameters: each `:name` of the text, with an optional type ----
	/** `:name` parameters of the text, asked for when it runs. */
	const params = computed(() => {
		const text = sql.value;
		if (text.length > 200_000) return [];
		return [...new Set(splitStatements(text, editorEngine.value).flatMap(s => findParams(s.text, editorEngine.value).map(p => p.name)))];
	});
	/** Native `$1` can not be typed: only `:name` parameters can. */
	const typeable = (param: string): boolean => PARAM_SPEC_NAME_PATTERN.test(param);
	const specs = computed<ParamSpec[]>(() => entry.value?.params ?? []);
	const specOf = (param: string): ParamSpec | undefined => specs.value.find(s => s.name === param);
	/** Replaces the spec of `param` (null: no type); kept in the draft like every other field. */
	function setSpec(param: string, next: ParamSpec | null): void {
		const others = specs.value.filter(s => s.name !== param);
		const list = next ? [...others, next] : others;
		change({ params: list.length ? (JSON.parse(JSON.stringify(list)) as ParamSpec[]) : undefined });
	}
	const patchSpec = (param: string, patch: Partial<ParamSpec>): void => {
		const current = specOf(param);
		if (!current) return;
		const next: ParamSpec = { ...current, ...patch };
		for (const key of ['default', 'choices', 'parent'] as const) if (next[key] === undefined || next[key] === '' || (Array.isArray(next[key]) && !next[key].length)) delete next[key];
		setSpec(param, next);
	};
	const kindOptions = computed(() => [{ value: '', label: t('queryBook.paramSpec.untyped') }, ...PARAM_SPEC_KINDS.map(kind => ({ value: kind as string, label: t(`params.typed.kinds.${kind}`) }))]);
	const atMax = computed(() => specs.value.length >= PARAM_SPECS_MAX);
	function setKind(param: string, kind: string): void {
		if (!kind) return setSpec(param, null);
		const current = specOf(param);
		if (!current && atMax.value) return;
		const spec: ParamSpec = { name: param, kind: kind as ParamSpecKind };
		// A default stays where it still means something (text to choice, date to date and time, …).
		const keepDefault = current?.default && !['schema', 'table', 'column'].includes(kind) === !['schema', 'table', 'column'].includes(current.kind);
		if (keepDefault) spec.default = current!.default;
		if (kind === 'choice') {
			spec.choices = parseChoices(choicesText[param] ?? '');
			if (spec.default && !spec.choices.includes(spec.default)) delete spec.default;
		}
		if (kind === 'column') {
			const table = specs.value.find(s => s.kind === 'table' && s.name !== param);
			if (table) spec.parent = table.name;
		}
		if (kind === 'table') {
			const schema = specs.value.find(s => s.kind === 'schema' && s.name !== param);
			if (schema) spec.parent = schema.name;
		}
		setSpec(param, spec);
	}
	const parseChoices = (text: string): string[] =>
		[
			...new Set(
				text
					.split(',')
					.map(c => c.trim().slice(0, PARAM_SPEC_CHOICE_MAX))
					.filter(Boolean),
			),
		].slice(0, PARAM_SPEC_CHOICES_MAX);
	function setChoices(param: string, text: string): void {
		choicesText[param] = text;
		const choices = parseChoices(text);
		const spec = specOf(param);
		patchSpec(param, { choices, ...(spec?.default && !choices.includes(spec.default) ? { default: undefined } : {}) });
	}
	const choiceDefaultOptions = (param: string) => [{ value: '', label: t('queryBook.paramSpec.untyped') }, ...(specOf(param)?.choices ?? []).map(c => ({ value: c, label: c }))];
	/** Parameters a table (schema parameters) or a column (table parameters) can take its place from. */
	const parentOptions = (param: string) => {
		const spec = specOf(param);
		const want = spec?.kind === 'table' ? 'schema' : 'table';
		const own = specs.value.filter(s => s.kind === want && s.name !== param && params.value.includes(s.name)).map(s => ({ value: s.name, label: `:${s.name}` }));
		return spec?.kind === 'table' ? [{ value: '', label: t('queryBook.paramSpec.allSchemas') }, ...own] : own;
	};
	/** What keeps a spec from being saved; empty when it is fine. */
	function specProblem(spec: ParamSpec): string {
		if (spec.kind === 'choice' && !spec.choices?.length) return t('queryBook.paramSpec.needsChoices');
		if (spec.kind === 'column' && !parentOptions(spec.name).length) return t('queryBook.paramSpec.needsTable');
		if (spec.kind === 'column' && !spec.parent) return t('queryBook.paramSpec.pickTable');
		if (spec.default && ['number', 'date', 'datetime'].includes(spec.kind)) {
			try {
				bindValue(spec.name, { type: spec.kind === 'number' ? 'number' : 'datetime', value: spec.default });
			} catch {
				return t(`params.invalid.${spec.kind === 'number' ? 'number' : 'datetime'}`);
			}
		}
		return '';
	}
	const specsValid = computed(() => specs.value.filter(s => params.value.includes(s.name)).every(s => !specProblem(s)));

	const canSave = computed(() => dirty.value && nameValid.value && prefixValid.value && specsValid.value);
	async function save(): Promise<void> {
		if (!canSave.value) return;
		// Types of parameters no longer in the text are left out.
		const kept = pruneSpecs(specs.value, sql.value, editorEngine.value);
		if (kept.length !== specs.value.length || JSON.stringify(kept) !== JSON.stringify(specs.value)) change({ params: kept.length ? kept : undefined });
		await book.commit(props.entryId);
	}
	function discard(): void {
		book.discard(props.entryId);
		fill();
	}

	const open = (run: boolean): void => {
		if (connectionId.value) void book.openInConsole(props.entryId, connectionId.value, run);
	};
	const editor = ref<InstanceType<typeof SqlEditor> | null>(null);

	// ---- side panel: shown unless hidden (kept for the next time) ----
	const ASIDE_KEY = 'tystie.queryBook.aside';
	const asideShown = ref<boolean>(localStorage.getItem(ASIDE_KEY) !== '0');
	watch(asideShown, value => localStorage.setItem(ASIDE_KEY, value ? '1' : '0'));

	const copy = (): Promise<boolean> => copyToClipboard(sql.value, t('queryBook.copied'));
</script>

<template>
	<div v-if="entry" class="flex h-full flex-col" @keydown.meta.s.prevent="save" @keydown.ctrl.s.prevent="save">
		<!-- One bar like the console's: the name, then the tools -->
		<div class="flex h-10 shrink-0 items-center gap-1 border-b border-zinc-200 pr-2 pl-3">
			<BookMarked class="mr-1 size-4 shrink-0 text-zinc-400" />
			<p class="flex min-w-0 items-center gap-1.5 text-zinc-500">
				<span class="shrink-0">{{ t('queryBook.section') }}</span>
				<span class="text-zinc-300">/</span>
				<input
					v-model="name"
					class="h-7 max-w-80 min-w-24 rounded border border-transparent bg-transparent px-1.5 font-medium text-zinc-900 outline-none [field-sizing:content] hover:border-zinc-200 focus:border-zinc-400 focus:bg-white aria-[invalid=true]:border-rose-300"
					:maxlength="QUERY_BOOK_NAME_MAX"
					:aria-label="t('queryBook.fields.name')"
					:aria-invalid="!nameValid"
					@keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
				/>
				<span v-if="dirty" class="size-1.5 shrink-0 rounded-full bg-zinc-400" :title="t('queryBook.unsaved')" />
			</p>
			<span class="ml-auto" />
			<template v-if="dirty">
				<button type="button" class="quiet" @click="discard">{{ t('queryBook.discard') }}</button>
				<button type="button" class="save" :disabled="!canSave" :title="t('queryBook.saveHint')" @click="save">{{ t('queryBook.save') }}</button>
				<span class="mx-1 h-4 w-px shrink-0 bg-zinc-200" />
			</template>
			<button type="button" class="tool" :disabled="!sql.trim()" :title="t('queryBook.copySql')" @click="copy"><ClipboardCopy class="size-4" /></button>
			<button type="button" class="tool" :title="t('query.format')" @click="editor?.format()"><WandSparkles class="size-4" /></button>
			<button type="button" class="tool" :class="asideShown ? 'text-zinc-900' : ''" :aria-pressed="asideShown" :title="t('queryBook.paramSpec.asideToggle')" @click="asideShown = !asideShown"><PanelRight class="size-4" /></button>
			<span class="mx-1 h-4 w-px shrink-0 bg-zinc-200" />
			<span v-if="connectionOptions.length" class="max-w-56 min-w-0" :title="t('queryBook.connection')"
				><UiSelect v-model="connectionId" variant="quiet" searchable :options="connectionOptions" :label="t('queryBook.connection')"
					><template #option="{ option }"
						><EngineBadge :engine="engineOf(option.value)" class="size-3.5! [&_svg]:size-3.5!" /><span class="truncate">{{ option.label }}</span></template
					></UiSelect
				></span
			>
			<span v-else class="px-1 text-xs text-zinc-400">{{ t('queryBook.noConnection') }}</span>
			<button type="button" class="tool" :disabled="!connectionId || !sql.trim()" :title="t('queryBook.openInConsoleHint')" :aria-label="t('queryBook.openInConsole')" @click="open(false)"><SquareTerminal class="size-4" /></button>
			<button type="button" class="run" :disabled="!connectionId || !sql.trim()" :title="t('queryBook.runHint')" @click="open(true)">
				<Play class="size-3.5" />{{ t('queryBook.run') }}
				<kbd class="font-sans text-[11px] text-zinc-400">{{ shortcut('Mod-Enter') }}</kbd>
			</button>
		</div>

		<div class="flex min-h-0 flex-1">
			<div class="min-w-0 flex-1">
				<SqlEditor ref="editor" :key="entry.id" v-model="sql" :engine="editorEngine" :schemas="editorSchemas" :book-entry-id="entry.id" :placeholder="t('queryBook.placeholder')" @save="save" @run="open(true)" />
			</div>

			<!-- Side panel like the View editor's: what the snippet is, and how its parameters are asked for -->
			<aside v-if="asideShown" class="dense w-[300px] shrink-0 overflow-y-auto border-l border-zinc-200 px-4 py-3">
				<section class="group-block">
					<h4>{{ t('queryBook.details') }}</h4>
					<div class="row">
						<span>{{ t('queryBook.fields.engine') }}</span>
						<UiSelect v-model="engineModel" variant="field" block searchable :options="engineOptions" :label="t('queryBook.fields.engine')">
							<template #option="{ option }">
								<EngineBadge v-if="option.value" :engine="option.value as PlatformId" />
								<Layers v-else class="size-4 shrink-0 text-zinc-400" />
								<span class="truncate font-sans">{{ option.label }}</span>
							</template>
						</UiSelect>
					</div>
					<div class="row">
						<span>{{ t('explorer.category') }}</span>
						<UiSelect v-model="categoryModel" variant="field" block :options="categoryOptions" :label="t('explorer.category')">
							<template #option="{ option }">
								<CategoryDot :color="option.value ? categoryColor(option.value) : undefined" />
								<span class="truncate font-sans">{{ option.label }}</span>
							</template>
						</UiSelect>
					</div>
					<label class="row">
						<span>{{ t('queryBook.fields.folder') }}</span>
						<input v-model="folder" class="text-input" :maxlength="QUERY_BOOK_FOLDER_MAX" :placeholder="t('queryBook.fields.folderPlaceholder')" />
					</label>
					<label class="row">
						<span>{{ t('queryBook.fields.prefix') }}</span>
						<input v-model="prefix" class="text-input font-mono" maxlength="32" :placeholder="t('queryBook.fields.prefixPlaceholder')" :aria-invalid="!prefixValid" spellcheck="false" />
						<span class="text-[11px] leading-4" :class="prefixValid ? 'text-zinc-400' : 'text-rose-600'">{{ prefixValid ? t('queryBook.fields.prefixHint') : t('queryBook.fields.prefixInvalid') }}</span>
					</label>
					<label class="row">
						<span>{{ t('queryBook.fields.description') }}</span>
						<textarea v-model="description" rows="3" class="text-input h-auto resize-none py-1.5 leading-5" :maxlength="QUERY_BOOK_DESCRIPTION_MAX" :placeholder="t('queryBook.fields.descriptionPlaceholder')" />
					</label>
				</section>

				<section class="group-block">
					<h4>{{ t('queryBook.params') }}</h4>
					<p v-if="!params.length" class="text-[11px] leading-4 text-zinc-400">{{ t('queryBook.paramSpec.none') }}</p>
					<template v-else>
						<p class="text-[11px] leading-4 text-zinc-400">{{ t('queryBook.paramSpec.hint') }}</p>
						<div v-for="param in params" :key="param" class="param">
							<div class="flex items-center gap-2">
								<code class="min-w-0 flex-1 truncate font-mono text-xs text-zinc-800" :title="param.startsWith('$') ? param : `:${param}`">{{ param.startsWith('$') ? param : `:${param}` }}</code>
								<span v-if="typeable(param)" class="w-32 shrink-0">
									<UiSelect
										:model-value="specOf(param)?.kind ?? ''"
										:options="kindOptions"
										variant="field"
										block
										:label="t('queryBook.paramSpec.kind', { name: `:${param}` })"
										:placeholder="t('queryBook.paramSpec.untyped')"
										@update:model-value="kind => setKind(param, kind)"
									/>
								</span>
							</div>
							<template v-if="specOf(param)">
								<!-- Values: a default; a choice: its values and which one comes first -->
								<label v-if="['text', 'number'].includes(specOf(param)!.kind)" class="row">
									<span>{{ t('queryBook.paramSpec.default') }}</span>
									<input
										class="text-input font-mono"
										:value="specOf(param)!.default ?? ''"
										:maxlength="PARAM_SPEC_DEFAULT_MAX"
										:inputmode="specOf(param)!.kind === 'number' ? 'decimal' : undefined"
										spellcheck="false"
										@input="patchSpec(param, { default: ($event.target as HTMLInputElement).value || undefined })"
									/>
								</label>
								<div v-else-if="['date', 'datetime'].includes(specOf(param)!.kind)" class="row">
									<span>{{ t('queryBook.paramSpec.default') }}</span>
									<UiDateTimeInput
										:model-value="specOf(param)!.default ?? ''"
										:mode="specOf(param)!.kind === 'date' ? 'date' : 'datetime'"
										:placeholder="specOf(param)!.kind === 'date' ? 'YYYY-MM-DD' : t('params.placeholders.datetime')"
										@update:model-value="v => patchSpec(param, { default: v || undefined })"
									/>
								</div>
								<template v-else-if="specOf(param)!.kind === 'choice'">
									<label class="row">
										<span>{{ t('queryBook.paramSpec.choices') }}</span>
										<input class="text-input" :value="choicesText[param] ?? ''" :placeholder="t('queryBook.paramSpec.choicesPlaceholder')" spellcheck="false" @input="setChoices(param, ($event.target as HTMLInputElement).value)" />
									</label>
									<div v-if="specOf(param)!.choices?.length" class="row">
										<span>{{ t('queryBook.paramSpec.default') }}</span>
										<UiSelect
											:model-value="specOf(param)!.default ?? ''"
											:options="choiceDefaultOptions(param)"
											variant="field"
											block
											:label="t('queryBook.paramSpec.default')"
											@update:model-value="v => patchSpec(param, { default: v || undefined })"
										/>
									</div>
								</template>
								<!-- Names: where they come from, and a preset name -->
								<template v-else>
									<div v-if="specOf(param)!.kind === 'table' || specOf(param)!.kind === 'column'" class="row">
										<span>{{ specOf(param)!.kind === 'table' ? t('queryBook.paramSpec.schemaParam') : t('queryBook.paramSpec.tableParam') }}</span>
										<UiSelect
											v-if="parentOptions(param).length"
											:model-value="specOf(param)!.parent ?? ''"
											:options="parentOptions(param)"
											variant="field"
											block
											:placeholder="t('queryBook.paramSpec.pickTable')"
											:label="specOf(param)!.kind === 'table' ? t('queryBook.paramSpec.schemaParam') : t('queryBook.paramSpec.tableParam')"
											@update:model-value="v => patchSpec(param, { parent: v || undefined })"
										/>
									</div>
									<label class="row">
										<span>{{ t('queryBook.paramSpec.defaultName') }}</span>
										<input
											class="text-input font-mono"
											:value="specOf(param)!.default ?? ''"
											:maxlength="PARAM_SPEC_DEFAULT_MAX"
											spellcheck="false"
											@input="patchSpec(param, { default: ($event.target as HTMLInputElement).value || undefined })"
										/>
									</label>
								</template>
								<p v-if="specProblem(specOf(param)!)" class="text-[11px] leading-4 text-rose-600">{{ specProblem(specOf(param)!) }}</p>
							</template>
						</div>
						<p v-if="atMax" class="text-[11px] leading-4 text-zinc-400">{{ t('queryBook.paramSpec.tooMany', { n: PARAM_SPECS_MAX }) }}</p>
					</template>
				</section>
			</aside>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	/* One control height for the side panel, as in the View editor. */
	.dense :deep(button[aria-haspopup='listbox']) {
		@apply h-8 text-xs;
	}
	.tool {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.save {
		@apply inline-flex h-7 shrink-0 items-center rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium whitespace-nowrap text-zinc-900 transition-colors hover:bg-zinc-50 disabled:text-zinc-400 disabled:hover:bg-white;
	}
	.quiet {
		@apply inline-flex h-7 shrink-0 items-center rounded-md px-2 text-xs whitespace-nowrap text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900;
	}
	.run {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-zinc-900 px-2.5 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-zinc-800 disabled:opacity-50;
	}
	.text-input {
		@apply h-8 w-full rounded-lg border border-zinc-200 bg-white px-2.5 text-xs outline-none placeholder:text-zinc-400 focus:border-zinc-500;
	}
	.text-input[aria-invalid='true'] {
		@apply border-rose-300;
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
	.param {
		@apply flex flex-col gap-2 rounded-lg border border-zinc-100 bg-zinc-50/60 p-2;
	}
</style>
