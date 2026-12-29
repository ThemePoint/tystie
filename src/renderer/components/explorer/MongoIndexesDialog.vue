<script setup lang="ts">
	import { computed, reactive, ref, useId, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ClipboardCopy, Eye, EyeOff, KeyRound, Plus, Trash2, TriangleAlert, X } from 'lucide-vue-next';
	import type { MongoAction, MongoCollectionInfo, MongoFeatures, MongoIndexInfo, MongoKeyType } from '../../../shared/mongoAdmin';
	import { isProtected } from '../../composables/useEnvironments';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { useExplorer } from '../../composables/useExplorer';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import { reloadTable, tableKey } from '../data/tableLinks';
	import { formatBytes } from '../../format';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiDialog from '../ui/UiDialog.vue';
	import UiJsonEditor from '../ui/UiJsonEditor.vue';
	import UiSelect from '../ui/UiSelect.vue';

	/**
	 * MongoDB: the indexes of a collection with what they do (keys, unique, TTL, partial, hidden, size);
	 * a new one, dropping one (not `_id_`), hiding and showing one again. Each change is one mongosh
	 * command, shown as it will run; dropping needs an extra confirmation.
	 */
	const props = defineProps<{ connectionId: string; schema: string; table: string }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const fieldsId = useId();

	const connection = computed(() => explorer.connections.value.find(c => c.id === props.connectionId));
	const readOnly = computed(() => !!connection.value?.readOnly);
	const production = computed(() => isProtected(connection.value));

	const features = ref<MongoFeatures | null>(null);
	const info = ref<MongoCollectionInfo | null>(null);
	/** Field names from a sample of documents, as suggestions. */
	const fields = ref<string[]>([]);
	const loadError = ref<string>('');
	const loading = ref<boolean>(true);

	async function load(): Promise<void> {
		loadError.value = '';
		try {
			const [f, c] = await Promise.all([window.api.connections.mongoAdmin(props.connectionId, { op: 'features' }), window.api.connections.mongoAdmin(props.connectionId, { op: 'collection', schema: props.schema, table: props.table })]);
			if (f.op === 'features') features.value = f.features;
			if (c.op === 'collection') info.value = c.info;
		} catch (err) {
			loadError.value = cleanError(err);
		} finally {
			loading.value = false;
		}
		window.api.connections
			.tableInfo(props.connectionId, props.schema, props.table)
			.then(shape => (fields.value = shape.columns.map(c => c.name)))
			.catch(() => undefined);
	}
	void load();

	// ---- the new index ----
	interface KeyRow {
		key: number;
		field: string;
		type: MongoKeyType;
	}
	let nextKey = 1;
	const keys = reactive<KeyRow[]>([{ key: nextKey++, field: '', type: '1' }]);
	const form = reactive({ name: '', unique: false, sparse: false, ttl: '', partialFilter: '', hidden: false });
	const typeOptions = computed(() => (features.value?.keyTypes ?? ['1', '-1']).map(v => ({ value: v, label: t(`mongoAdmin.keyType.${v === '1' ? 'asc' : v === '-1' ? 'desc' : v}`) })));
	const addKey = (): void => void keys.push({ key: nextKey++, field: '', type: '1' });
	const removeKey = (row: KeyRow): void => void keys.splice(keys.indexOf(row), 1);
	function resetForm(): void {
		keys.splice(0, keys.length, { key: nextKey++, field: '', type: '1' });
		Object.assign(form, { name: '', unique: false, sparse: false, ttl: '', partialFilter: '', hidden: false });
	}
	/** Options that make no sense for the keys chosen are off (main refuses them too). */
	const special = computed(() => keys.some(k => k.type === 'text' || k.type === 'hashed' || k.type === 'wildcard'));
	const canUnique = computed(() => !keys.some(k => k.type === 'hashed' || k.type === 'wildcard'));
	const canTtl = computed(() => keys.length === 1 && !special.value);
	watch([canUnique, canTtl], () => {
		if (!canUnique.value) form.unique = false;
		if (!canTtl.value) form.ttl = '';
	});
	const ttlInvalid = computed(() => !!form.ttl.trim() && !/^\d+$/.test(form.ttl.trim()));

	// ---- what runs: the new index, or a drop / hide picked in the list ----
	type Pick = { kind: 'create' } | { kind: 'drop'; name: string } | { kind: 'hide'; name: string; hidden: boolean };
	const pick = ref<Pick>({ kind: 'create' });
	const choose = (next: Pick): void => {
		pick.value = next;
		accepted.value = false;
	};
	const action = computed<MongoAction>(() => {
		const base = { schema: props.schema, table: props.table };
		if (pick.value.kind === 'drop') return { op: 'dropIndex', ...base, name: pick.value.name };
		if (pick.value.kind === 'hide') return { op: 'hideIndex', ...base, name: pick.value.name, hidden: pick.value.hidden };
		return {
			op: 'createIndex',
			...base,
			spec: {
				keys: keys.map(k => ({ field: k.field.trim(), type: k.type })),
				name: form.name.trim(),
				unique: form.unique,
				sparse: form.sparse,
				expireAfterSeconds: form.ttl.trim() && !ttlInvalid.value ? Number(form.ttl.trim()) : null,
				partialFilter: form.partialFilter,
				hidden: form.hidden,
			},
		};
	});
	const incomplete = computed(() => pick.value.kind === 'create' && (keys.some(k => !k.field.trim() && k.type !== 'wildcard') || ttlInvalid.value));

	const command = ref<string>('');
	const previewError = ref<string>('');
	const pending = ref<boolean>(false);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let run = 0;
	watch(
		[action, loading],
		() => {
			clearTimeout(timer);
			const mine = ++run;
			if (loading.value || loadError.value || readOnly.value || incomplete.value || info.value?.kind === 'view') {
				pending.value = false;
				command.value = '';
				previewError.value = '';
				return;
			}
			pending.value = true;
			timer = setTimeout(async () => {
				try {
					const r = await window.api.connections.mongoAdmin(props.connectionId, { op: 'preview', action: JSON.parse(JSON.stringify(action.value)) as MongoAction });
					if (mine !== run || r.op !== 'preview') return;
					command.value = r.command;
					previewError.value = '';
				} catch (err) {
					if (mine !== run) return;
					command.value = '';
					previewError.value = cleanError(err);
				} finally {
					if (mine === run) pending.value = false;
				}
			}, 250);
		},
		{ deep: true, immediate: true },
	);

	// ---- run ----
	const accepted = ref<boolean>(false);
	const typed = ref<string>('');
	const busy = ref<boolean>(false);
	const error = ref<string>('');
	const dropping = computed(() => pick.value.kind === 'drop');
	const runnable = computed(() => !readOnly.value && !busy.value && !pending.value && !incomplete.value && !!command.value && !previewError.value && (!dropping.value || accepted.value) && (!production.value || typed.value.trim() === props.table));
	const buttonLabel = computed(() => {
		if (busy.value) return t('mongoAdmin.running');
		const p = pick.value;
		return p.kind === 'drop' ? t('mongoAdmin.dropIndex') : p.kind === 'hide' ? t(p.hidden ? 'mongoAdmin.hideIndex' : 'mongoAdmin.unhideIndex') : t('mongoAdmin.createIndex');
	});

	async function submit(): Promise<void> {
		if (!runnable.value) return;
		busy.value = true;
		error.value = '';
		const p = pick.value;
		try {
			const r = await window.api.connections.mongoAdmin(props.connectionId, { op: 'apply', action: JSON.parse(JSON.stringify(action.value)) as MongoAction, expected: command.value });
			const name = p.kind === 'create' ? (/name: "((?:[^"\\]|\\.)*)"/.exec(r.op === 'apply' ? r.command : '')?.[1] ?? '') : p.name;
			showToast(t(p.kind === 'drop' ? 'mongoAdmin.indexDropped' : p.kind === 'hide' ? (p.hidden ? 'mongoAdmin.indexHidden' : 'mongoAdmin.indexUnhidden') : 'mongoAdmin.indexCreated', { name }), 'success', 2500);
			if (p.kind === 'create') resetForm();
			choose({ kind: 'create' });
			typed.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
		// The list, the structure view and the tree show what the collection is now.
		await load();
		reloadTable(tableKey(props.connectionId, props.schema, props.table));
		void explorer.refresh(props.connectionId);
	}

	// ---- the list ----
	const KEY_LABEL: Record<string, string> = { '1': '↑', '-1': '↓' };
	const keyText = (k: MongoIndexInfo['keys'][number]): string => (k.type === 'wildcard' ? `${k.field ? `${k.field}.` : ''}$**` : `${k.field} ${KEY_LABEL[k.type] ?? k.type}`);
	const ttlText = (seconds: number): string => (seconds % 86400 === 0 && seconds ? `${seconds / 86400} d` : seconds % 3600 === 0 && seconds ? `${seconds / 3600} h` : `${seconds} s`);
	const busyName = computed(() => (pick.value.kind === 'create' ? null : pick.value.name));
</script>

<template>
	<UiDialog ref="dialog" :title="t('mongoAdmin.indexesTitle', { name: table })" :close-label="t('mongoAdmin.close')" width="max-w-4xl" @close="emit('close')">
		<form class="flex flex-col gap-5" @submit.prevent>
			<p v-if="readOnly" class="note"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('mongoAdmin.readOnly') }}</p>
			<p v-if="loading && !info" class="text-zinc-400">{{ t('mongoAdmin.loading') }}</p>
			<p v-else-if="loadError" class="field-error" data-selectable>{{ loadError }}</p>
			<p v-else-if="info?.kind === 'view'" class="note">{{ t('mongoAdmin.viewNoIndexes') }}</p>
			<template v-else-if="info">
				<!-- ---- existing indexes ---- -->
				<section>
					<h3 class="field-label">{{ t('mongoAdmin.existing', { n: info.indexes.length }) }}</h3>
					<ul class="flex flex-col divide-y divide-zinc-100 rounded-lg border border-zinc-200">
						<li v-for="ix in info.indexes" :key="ix.name" class="flex flex-wrap items-center gap-2 px-3 py-2 text-xs" :class="{ 'bg-rose-50/60': busyName === ix.name && dropping, 'bg-amber-50/50': busyName === ix.name && !dropping }">
							<KeyRound v-if="ix.primary" class="size-3.5 shrink-0 text-amber-500" />
							<span class="font-mono font-medium" :class="ix.hidden ? 'text-zinc-400' : 'text-zinc-900'" data-selectable>{{ ix.name }}</span>
							<span class="flex flex-wrap gap-1">
								<span v-for="k in ix.keys" :key="k.field + k.type" class="chip">{{ keyText(k) }}</span>
							</span>
							<span v-if="ix.unique && !ix.primary" class="tag">{{ t('mongoAdmin.unique') }}</span>
							<span v-if="ix.sparse" class="tag">{{ t('mongoAdmin.sparse') }}</span>
							<span v-if="ix.expireAfterSeconds !== null" class="tag" :title="t('mongoAdmin.ttlHint')">TTL {{ ttlText(ix.expireAfterSeconds) }}</span>
							<span v-if="ix.partialFilter" class="tag max-w-64 truncate font-mono" :title="ix.partialFilter">{{ t('mongoAdmin.partial') }}: {{ ix.partialFilter }}</span>
							<span v-if="ix.hidden" class="tag text-amber-700">{{ t('mongoAdmin.hidden') }}</span>
							<span v-if="ix.other" class="max-w-64 truncate font-mono text-[11px] text-zinc-400" :title="ix.other">{{ ix.other }}</span>
							<span class="ml-auto flex items-center gap-1">
								<span v-if="ix.sizeBytes !== null" class="text-zinc-400 tabular-nums">{{ formatBytes(ix.sizeBytes) }}</span>
								<template v-if="!ix.primary && !readOnly">
									<button
										v-if="features?.hiddenIndexes"
										type="button"
										class="icon-btn hover:bg-zinc-100 hover:text-zinc-800"
										:title="t(ix.hidden ? 'mongoAdmin.unhideIndex' : 'mongoAdmin.hideIndex')"
										@click="choose({ kind: 'hide', name: ix.name, hidden: !ix.hidden })"
									>
										<Eye v-if="ix.hidden" class="size-3.5" />
										<EyeOff v-else class="size-3.5" />
									</button>
									<button type="button" class="icon-btn hover:bg-rose-50 hover:text-rose-600" :title="t('mongoAdmin.dropIndex')" @click="choose({ kind: 'drop', name: ix.name })"><Trash2 class="size-3.5" /></button>
								</template>
							</span>
						</li>
					</ul>
					<p v-if="info.kind === 'timeseries'" class="mt-1.5 text-xs text-zinc-500">{{ t('mongoAdmin.timeseriesIndexes') }}</p>
				</section>

				<!-- ---- new index ---- -->
				<section v-if="!readOnly && pick.kind === 'create'">
					<h3 class="field-label">{{ t('mongoAdmin.newIndex') }}</h3>
					<datalist :id="fieldsId">
						<option v-for="f in fields" :key="f" :value="f" />
					</datalist>
					<div class="flex flex-col gap-1.5">
						<div v-for="(row, i) in keys" :key="row.key" class="flex items-center gap-2">
							<span class="w-4 text-right text-[11px] text-zinc-400 tabular-nums">{{ i + 1 }}</span>
							<input
								v-model="row.field"
								class="field-input h-8 max-w-sm font-mono text-xs"
								spellcheck="false"
								maxlength="1000"
								:list="fieldsId"
								:placeholder="row.type === 'wildcard' ? t('mongoAdmin.wildcardAll') : t('mongoAdmin.field')"
								:aria-label="t('mongoAdmin.field')"
							/>
							<div class="w-44"><UiSelect v-model="row.type" :options="typeOptions" :label="t('mongoAdmin.keyTypeLabel')" variant="field" /></div>
							<button v-if="keys.length > 1" type="button" class="icon-btn hover:bg-zinc-100 hover:text-zinc-800" :title="t('mongoAdmin.removeField')" @click="removeKey(row)"><X class="size-3.5" /></button>
						</div>
						<button type="button" class="ml-6 inline-flex w-fit items-center gap-1 text-xs font-medium text-zinc-600 hover:text-zinc-900" @click="addKey"><Plus class="size-3.5" /> {{ t('mongoAdmin.addField') }}</button>
					</div>

					<div class="mt-4 grid grid-cols-2 gap-x-6 gap-y-3">
						<label>
							<span class="field-label">{{ t('mongoAdmin.indexName') }}</span>
							<input v-model="form.name" class="field-input font-mono text-xs" spellcheck="false" maxlength="127" :placeholder="t('mongoAdmin.indexNameAuto')" />
						</label>
						<label>
							<span class="field-label">{{ t('mongoAdmin.ttl') }}</span>
							<input
								v-model="form.ttl"
								class="field-input font-mono text-xs"
								inputmode="numeric"
								spellcheck="false"
								:disabled="!canTtl"
								:placeholder="canTtl ? t('mongoAdmin.never') : t('mongoAdmin.ttlOnlySingle')"
								:aria-invalid="ttlInvalid"
							/>
						</label>
						<div class="col-span-2 flex flex-wrap gap-x-5 gap-y-2 text-xs text-zinc-700">
							<label class="flex items-center gap-1.5" :title="canUnique ? '' : t('mongoAdmin.uniqueNot')"><UiCheckbox v-model="form.unique" :disabled="!canUnique" :label="t('mongoAdmin.unique')" />{{ t('mongoAdmin.unique') }}</label>
							<label class="flex items-center gap-1.5" :title="t('mongoAdmin.sparseHint')"><UiCheckbox v-model="form.sparse" :disabled="!!form.partialFilter.trim()" :label="t('mongoAdmin.sparse')" />{{ t('mongoAdmin.sparse') }}</label>
							<label v-if="features?.hiddenIndexes" class="flex items-center gap-1.5" :title="t('mongoAdmin.hiddenHint')"><UiCheckbox v-model="form.hidden" :label="t('mongoAdmin.hidden')" />{{ t('mongoAdmin.createHidden') }}</label>
						</div>
						<div class="col-span-2">
							<span class="field-label">{{ t('mongoAdmin.partialFilter') }}</span>
							<div class="max-h-40 overflow-auto rounded-lg border border-zinc-200" :class="{ 'opacity-50': form.sparse }">
								<UiJsonEditor v-model="form.partialFilter" :placeholder="form.sparse ? t('mongoAdmin.partialNotSparse') : '{ &quot;status&quot;: { &quot;$eq&quot;: &quot;active&quot; } }'" />
							</div>
						</div>
					</div>
					<p v-if="form.unique" class="mt-2 text-xs text-zinc-500">{{ t('mongoAdmin.uniqueHint') }}</p>
				</section>

				<!-- ---- command ---- -->
				<section v-if="!readOnly">
					<div class="mb-1.5 flex items-center gap-2">
						<h3 class="field-label mb-0">{{ t('mongoAdmin.command') }}</h3>
						<button v-if="pick.kind !== 'create'" type="button" class="text-xs text-zinc-500 hover:text-zinc-900" @click="choose({ kind: 'create' })">{{ t('mongoAdmin.backToNew') }}</button>
						<button type="button" class="ml-auto inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-900" :disabled="!command" @click="copyToClipboard(command)"
							><ClipboardCopy class="size-3.5" /> {{ t('mongoAdmin.copy') }}</button
						>
					</div>
					<pre class="command" data-selectable>{{ previewError ? '' : incomplete ? t('mongoAdmin.incompleteIndex') : command }}</pre>
					<p v-if="previewError" class="field-error" data-selectable>{{ previewError }}</p>
					<p v-else-if="pick.kind === 'hide'" class="mt-1.5 text-xs text-zinc-500">{{ t(pick.hidden ? 'mongoAdmin.hideHint' : 'mongoAdmin.unhideHint') }}</p>
					<p v-else-if="pick.kind === 'create'" class="mt-1.5 text-xs text-zinc-500">{{ t('mongoAdmin.buildHint') }}</p>
				</section>

				<div v-if="dropping && !readOnly" class="danger-box">
					<label class="flex items-start gap-2">
						<UiCheckbox v-model="accepted" class="mt-px" :label="t('mongoAdmin.acceptDrop')" />
						<span>{{ t('mongoAdmin.acceptDrop') }}</span>
					</label>
				</div>
				<div v-if="production && !readOnly" class="danger-box">
					<p class="flex items-start gap-2"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('ddl.production', { name: connection?.name ?? '' }) }}</p>
					<label class="block">
						<span class="mb-1 block">{{ t('ddl.typeName', { name: table }) }}</span>
						<input v-model="typed" class="field-input bg-white font-mono" spellcheck="false" :placeholder="table" />
					</label>
				</div>
				<p v-if="error" class="field-error" data-selectable>{{ error }}</p>
			</template>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('mongoAdmin.close') }}</button>
			<button v-if="!readOnly && info && info.kind !== 'view'" type="button" :class="dropping || production ? 'btn-danger' : 'btn-primary'" :disabled="!runnable" @click="submit">{{ buttonLabel }}</button>
		</template>
	</UiDialog>
</template>

<style scoped>
	@reference '../../style.css';

	.note {
		@apply flex items-start gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2.5 text-xs text-zinc-600;
	}
	.command {
		@apply max-h-56 overflow-auto rounded-lg border border-zinc-200 bg-zinc-50 p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-zinc-800;
	}
	.danger-box {
		@apply flex flex-col gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700;
	}
	.chip {
		@apply inline-flex h-5 items-center rounded bg-zinc-100 px-1.5 font-mono text-[11px] text-zinc-600;
	}
	.tag {
		@apply inline-flex h-5 items-center rounded bg-zinc-100 px-1.5 text-[11px] text-zinc-500;
	}
	.icon-btn {
		@apply inline-grid size-6 place-items-center rounded-md text-zinc-400;
	}
</style>
