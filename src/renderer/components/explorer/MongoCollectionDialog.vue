<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ClipboardCopy, TriangleAlert } from 'lucide-vue-next';
	import type { Granularity, MongoAction, MongoCollectionInfo, MongoFeatures, ValidationAction, ValidationLevel } from '../../../shared/mongoAdmin';
	import { collectionNameProblem } from '../../../shared/mongoAdmin';
	import { isProtected } from '../../composables/useEnvironments';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { useExplorer } from '../../composables/useExplorer';
	import { showToast } from '../../composables/useToast';
	import { useColumnCache } from '../query/columnCache';
	import { cleanError } from '../query/useStatementRunner';
	import { reloadTable, tableKey } from '../data/tableLinks';
	import UiDialog from '../ui/UiDialog.vue';
	import UiJsonEditor from '../ui/UiJsonEditor.vue';
	import UiSelect from '../ui/UiSelect.vue';

	/**
	 * MongoDB: a new collection (`table` missing) — regular, capped or time series, with an optional
	 * validator and collation — or the validator of an existing one. Main writes the mongosh command;
	 * it is shown as it will run and runs only after a look at it.
	 */
	const props = defineProps<{ connectionId: string; schema: string; table?: string; mode: 'collection' | 'validator' }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const connection = computed(() => explorer.connections.value.find(c => c.id === props.connectionId));
	const creating = props.mode === 'collection';
	const readOnly = computed(() => !!connection.value?.readOnly);
	const production = computed(() => isProtected(connection.value));

	const features = ref<MongoFeatures | null>(null);
	const info = ref<MongoCollectionInfo | null>(null);
	const loadError = ref<string>('');
	const loading = ref<boolean>(true);

	// ---- the form ----
	const name = ref<string>('');
	const kind = ref<'plain' | 'capped' | 'timeseries'>('plain');
	const cappedSize = ref<string>('1048576');
	const cappedMax = ref<string>('');
	const timeField = ref<string>('timestamp');
	const metaField = ref<string>('');
	const granularity = ref<Granularity>('seconds');
	const expireAfter = ref<string>('');
	const validator = ref<string>('');
	const validationLevel = ref<ValidationLevel>('strict');
	const validationAction = ref<ValidationAction>('error');
	const collationLocale = ref<string>('');
	const collationStrength = ref<string>('');
	/** The validator as loaded: unchanged means nothing to run. */
	const loaded = ref<{ validator: string; level: ValidationLevel; action: ValidationAction } | null>(null);

	async function load(): Promise<void> {
		try {
			const f = await window.api.connections.mongoAdmin(props.connectionId, { op: 'features' });
			if (f.op === 'features') features.value = f.features;
			if (!creating && props.table) {
				const r = await window.api.connections.mongoAdmin(props.connectionId, { op: 'collection', schema: props.schema, table: props.table });
				if (r.op === 'collection') {
					info.value = r.info;
					validator.value = r.info.validator;
					validationLevel.value = r.info.validationLevel;
					validationAction.value = r.info.validationAction;
					loaded.value = { validator: r.info.validator, level: r.info.validationLevel, action: r.info.validationAction };
				}
			}
		} catch (err) {
			loadError.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	void load();

	/** Validators exist on regular and capped collections only. */
	const validatorBlocked = computed(() => (creating ? kind.value === 'timeseries' : !!info.value && info.value.kind !== 'collection'));

	const kinds = computed(() => [
		{ id: 'plain' as const, enabled: true, hint: '' },
		{ id: 'capped' as const, enabled: !!features.value?.capped, hint: t('mongoAdmin.notOnServer') },
		{ id: 'timeseries' as const, enabled: !!features.value?.timeSeries, hint: features.value?.documentdb ? t('mongoAdmin.notOnServer') : t('mongoAdmin.needsVersion', { version: '5.0' }) },
	]);
	const levelOptions = computed(() => (['strict', 'moderate', 'off'] as const).map(v => ({ value: v, label: t(`mongoAdmin.level.${v}`) })));
	const actionOptions = computed(() => (['error', 'warn'] as const).map(v => ({ value: v, label: t(`mongoAdmin.action.${v}`) })));
	const granularityOptions = computed(() => (['seconds', 'minutes', 'hours'] as const).map(v => ({ value: v, label: t(`mongoAdmin.granularity.${v}`) })));
	const strengthOptions = computed(() => [{ value: '', label: t('mongoAdmin.strengthDefault') }, ...['1', '2', '3', '4', '5'].map(v => ({ value: v, label: t(`mongoAdmin.strength.s${v}`) }))]);
	const LOCALES = ['simple', 'de', 'en', 'en_US', 'fr', 'es', 'it', 'nl', 'pl', 'sv', 'tr', 'ja', 'zh'];

	function insertExample(): void {
		validator.value = JSON.stringify(
			{
				$jsonSchema: {
					bsonType: 'object',
					required: ['name'],
					properties: { name: { bsonType: 'string', description: 'required, a string' } },
				},
			},
			null,
			2,
		);
	}

	/** Whole numbers typed as text; '' is none, anything else a problem. */
	const whole = (text: string): number | null | 'invalid' => (text.trim() === '' ? null : /^\d+$/.test(text.trim()) ? Number(text.trim()) : 'invalid');
	const numbers = computed(() => ({ size: whole(cappedSize.value), max: whole(cappedMax.value), ttl: whole(expireAfter.value), strength: whole(collationStrength.value) }));
	const numberProblem = computed(() => {
		if (!creating) return '';
		const n = numbers.value;
		if (kind.value === 'capped' && (n.size === 'invalid' || n.max === 'invalid' || n.size === null)) return t('mongoAdmin.wholeNumber');
		if (kind.value === 'timeseries' && n.ttl === 'invalid') return t('mongoAdmin.wholeNumber');
		return '';
	});
	const num = (v: number | null | 'invalid'): number | null => (v === 'invalid' ? null : v);

	const action = computed<MongoAction | null>(() => {
		const v = { validator: validatorBlocked.value ? '' : validator.value, validationLevel: validationLevel.value, validationAction: validationAction.value };
		if (!creating) return props.table ? { op: 'setValidator', schema: props.schema, table: props.table, validator: v } : null;
		const n = numbers.value;
		return {
			op: 'createCollection',
			schema: props.schema,
			spec: {
				name: name.value.trim(),
				kind: kind.value,
				cappedSize: kind.value === 'capped' ? num(n.size) : null,
				cappedMax: kind.value === 'capped' ? num(n.max) : null,
				timeField: kind.value === 'timeseries' ? timeField.value : '',
				metaField: kind.value === 'timeseries' ? metaField.value : '',
				granularity: granularity.value,
				expireAfterSeconds: kind.value === 'timeseries' ? num(n.ttl) : null,
				collationLocale: features.value?.collation ? collationLocale.value : '',
				collationStrength: collationLocale.value.trim() ? num(n.strength) : null,
				...v,
			},
		};
	});
	const unchanged = computed(() => !creating && !!loaded.value && loaded.value.validator === validator.value && loaded.value.level === validationLevel.value && loaded.value.action === validationAction.value);
	const nameProblem = computed(() => (creating && name.value.trim() ? collectionNameProblem(name.value.trim()) : null));
	/** Not typed yet: no command and no error. */
	const incomplete = computed(() => (creating && !name.value.trim()) || !!numberProblem.value || unchanged.value);

	// ---- preview: main writes the command, the same way it runs it ----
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
			if (loading.value || loadError.value || readOnly.value || !action.value || incomplete.value || (!creating && validatorBlocked.value)) {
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
	const subject = computed(() => (creating ? name.value.trim() : (props.table ?? '')));
	const typed = ref<string>('');
	const busy = ref<boolean>(false);
	const error = ref<string>('');
	const runnable = computed(() => !readOnly.value && !busy.value && !pending.value && !incomplete.value && !!command.value && !previewError.value && (!production.value || typed.value.trim() === subject.value));

	async function submit(): Promise<void> {
		if (!runnable.value || !action.value) return;
		busy.value = true;
		error.value = '';
		try {
			await window.api.connections.mongoAdmin(props.connectionId, { op: 'apply', action: JSON.parse(JSON.stringify(action.value)) as MongoAction, expected: command.value });
		} catch (err) {
			error.value = cleanError(err);
			busy.value = false;
			return;
		}
		const target = subject.value;
		useColumnCache().delete(props.connectionId);
		await explorer.refresh(props.connectionId);
		showToast(t(creating ? 'mongoAdmin.created' : 'mongoAdmin.validatorSaved', { name: target }), 'success', 2500);
		if (creating) explorer.selectTable({ connectionId: props.connectionId, schema: props.schema, table: target });
		else reloadTable(tableKey(props.connectionId, props.schema, target));
		dialog.value?.close();
	}
</script>

<template>
	<UiDialog ref="dialog" :title="creating ? t('mongoAdmin.createTitle', { schema }) : t('mongoAdmin.validatorTitle', { name: table ?? '' })" :close-label="t('mongoAdmin.cancel')" width="max-w-3xl" @close="emit('close')">
		<!-- Enter in a field does not run anything: only the button does. -->
		<form class="flex flex-col gap-5" @submit.prevent>
			<p v-if="readOnly" class="note"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('mongoAdmin.readOnly') }}</p>
			<p v-if="loading" class="text-zinc-400">{{ t('mongoAdmin.loading') }}</p>
			<p v-else-if="loadError" class="field-error" data-selectable>{{ loadError }}</p>
			<template v-else>
				<template v-if="creating">
					<label class="block max-w-md">
						<span class="field-label">{{ t('mongoAdmin.name') }}</span>
						<div class="flex items-center gap-1.5">
							<span class="shrink-0 font-mono text-xs text-zinc-400">{{ schema }}.</span>
							<input v-model="name" class="field-input font-mono text-xs" spellcheck="false" maxlength="200" placeholder="orders" :aria-invalid="!!nameProblem" autofocus />
						</div>
						<span v-if="nameProblem" class="field-error">{{ nameProblem }}</span>
					</label>

					<section>
						<h3 class="field-label">{{ t('mongoAdmin.kind') }}</h3>
						<div class="inline-flex rounded-lg border border-zinc-200 p-0.5">
							<button
								v-for="k in kinds"
								:key="k.id"
								type="button"
								class="h-7 rounded-md px-3 text-xs transition-colors disabled:opacity-40"
								:class="kind === k.id ? 'bg-zinc-900 text-white' : 'text-zinc-600 hover:bg-zinc-100'"
								:disabled="!k.enabled"
								:title="k.enabled ? t(`mongoAdmin.kindHint.${k.id}`) : k.hint"
								:aria-pressed="kind === k.id"
								@click="kind = k.id"
							>
								{{ t(`mongoAdmin.kinds.${k.id}`) }}
							</button>
						</div>
						<p class="mt-1.5 text-xs text-zinc-500">{{ t(`mongoAdmin.kindHint.${kind}`) }}</p>

						<div v-if="kind === 'capped'" class="mt-3 grid max-w-xl grid-cols-2 gap-3">
							<label>
								<span class="field-label">{{ t('mongoAdmin.cappedSize') }}</span>
								<input v-model="cappedSize" class="field-input font-mono text-xs" inputmode="numeric" spellcheck="false" />
							</label>
							<label>
								<span class="field-label">{{ t('mongoAdmin.cappedMax') }}</span>
								<input v-model="cappedMax" class="field-input font-mono text-xs" inputmode="numeric" spellcheck="false" :placeholder="t('mongoAdmin.unlimited')" />
							</label>
						</div>
						<div v-else-if="kind === 'timeseries'" class="mt-3 grid max-w-xl grid-cols-2 gap-3">
							<label>
								<span class="field-label">{{ t('mongoAdmin.timeField') }}</span>
								<input v-model="timeField" class="field-input font-mono text-xs" spellcheck="false" />
							</label>
							<label>
								<span class="field-label">{{ t('mongoAdmin.metaField') }}</span>
								<input v-model="metaField" class="field-input font-mono text-xs" spellcheck="false" :placeholder="t('mongoAdmin.optional')" />
							</label>
							<div>
								<span class="field-label">{{ t('mongoAdmin.granularityLabel') }}</span>
								<UiSelect v-model="granularity" :options="granularityOptions" :label="t('mongoAdmin.granularityLabel')" block />
							</div>
							<label>
								<span class="field-label">{{ t('mongoAdmin.expireAfter') }}</span>
								<input v-model="expireAfter" class="field-input font-mono text-xs" inputmode="numeric" spellcheck="false" :placeholder="t('mongoAdmin.never')" />
							</label>
						</div>
						<p v-if="numberProblem" class="field-error">{{ numberProblem }}</p>
					</section>
				</template>

				<!-- ---- validator ---- -->
				<section v-if="features?.validator">
					<div class="mb-1.5 flex items-center">
						<h3 class="field-label mb-0">{{ t('mongoAdmin.validator') }}</h3>
						<button v-if="!validatorBlocked && !validator.trim()" type="button" class="ml-auto text-xs text-zinc-500 hover:text-zinc-900" @click="insertExample">{{ t('mongoAdmin.example') }}</button>
					</div>
					<p v-if="validatorBlocked" class="text-xs text-zinc-500">{{ t(info?.kind === 'view' ? 'mongoAdmin.noValidatorView' : 'mongoAdmin.noValidatorTimeseries') }}</p>
					<template v-else>
						<div class="max-h-72 overflow-auto rounded-lg border border-zinc-200">
							<UiJsonEditor v-model="validator" :placeholder="t('mongoAdmin.validatorPlaceholder')" />
						</div>
						<p class="mt-1.5 text-xs text-zinc-500">{{ t(creating ? 'mongoAdmin.validatorHint' : 'mongoAdmin.validatorEditHint') }}</p>
						<div class="mt-3 grid max-w-xl grid-cols-2 gap-3">
							<div>
								<span class="field-label">{{ t('mongoAdmin.levelLabel') }}</span>
								<UiSelect v-model="validationLevel" :options="levelOptions" :label="t('mongoAdmin.levelLabel')" block />
							</div>
							<div>
								<span class="field-label">{{ t('mongoAdmin.actionLabel') }}</span>
								<UiSelect v-model="validationAction" :options="actionOptions" :label="t('mongoAdmin.actionLabel')" block />
							</div>
						</div>
					</template>
				</section>
				<p v-else-if="!creating" class="text-xs text-zinc-500">{{ t('mongoAdmin.notOnServer') }}</p>

				<!-- ---- collation ---- -->
				<section v-if="creating && features?.collation">
					<h3 class="field-label">{{ t('mongoAdmin.collation') }}</h3>
					<div class="grid max-w-xl grid-cols-2 gap-3">
						<label>
							<span class="sr-only">{{ t('mongoAdmin.locale') }}</span>
							<input v-model="collationLocale" class="field-input font-mono text-xs" list="mongo-locales" spellcheck="false" :placeholder="t('mongoAdmin.localeNone')" :aria-label="t('mongoAdmin.locale')" />
							<datalist id="mongo-locales">
								<option v-for="l in LOCALES" :key="l" :value="l" />
							</datalist>
						</label>
						<UiSelect v-if="collationLocale.trim()" v-model="collationStrength" :options="strengthOptions" :label="t('mongoAdmin.strengthLabel')" block />
					</div>
					<p class="mt-1.5 text-xs text-zinc-500">{{ t('mongoAdmin.collationHint') }}</p>
				</section>

				<!-- ---- command ---- -->
				<section v-if="!readOnly && !(validatorBlocked && !creating)">
					<div class="mb-1.5 flex items-center">
						<h3 class="field-label mb-0">{{ t('mongoAdmin.command') }}</h3>
						<button type="button" class="ml-auto inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-900" :disabled="!command" @click="copyToClipboard(command)"
							><ClipboardCopy class="size-3.5" /> {{ t('mongoAdmin.copy') }}</button
						>
					</div>
					<pre class="command" data-selectable>{{ previewError ? '' : unchanged ? t('mongoAdmin.nothing') : incomplete ? t('mongoAdmin.incomplete') : command }}</pre>
					<p v-if="previewError" class="field-error" data-selectable>{{ previewError }}</p>
				</section>

				<div v-if="production && !readOnly" class="danger-box">
					<p class="flex items-start gap-2"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('ddl.production', { name: connection?.name ?? '' }) }}</p>
					<label class="block">
						<span class="mb-1 block">{{ t('ddl.typeName', { name: subject }) }}</span>
						<input v-model="typed" class="field-input bg-white font-mono" spellcheck="false" :placeholder="subject" />
					</label>
				</div>
				<p v-if="error" class="field-error" data-selectable>{{ error }}</p>
			</template>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('mongoAdmin.cancel') }}</button>
			<button v-if="!readOnly" type="button" :class="production ? 'btn-danger' : 'btn-primary'" :disabled="!runnable" @click="submit">
				{{ busy ? t('mongoAdmin.running') : t(creating ? 'mongoAdmin.create' : 'mongoAdmin.saveValidator') }}
			</button>
		</template>
	</UiDialog>
</template>

<style scoped>
	@reference '../../style.css';

	.note {
		@apply flex items-start gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2.5 text-xs text-zinc-600;
	}
	.command {
		@apply max-h-72 overflow-auto rounded-lg border border-zinc-200 bg-zinc-50 p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-zinc-800;
	}
	.danger-box {
		@apply flex flex-col gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700;
	}
</style>
