<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Plus, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { BrokerPolicy, PolicyTarget } from '../../../shared/broker';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { matches, regexOf, type PolicyObject } from './policyMatch';

	/**
	 * Creates or edits a policy: name, pattern (with a live list of what it matches), what it applies
	 * to, priority, and its settings. The common settings are picked from a list with the right input;
	 * anything else can be typed as a key with a JSON or text value.
	 */
	const props = defineProps<{ connection: Connection; vhost: string; policy: BrokerPolicy | null; objects: PolicyObject[]; exchanges: string[]; version: string; taken: string[] }>();
	const emit = defineEmits<{ close: []; saved: [name: string] }>();
	const { t } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const editing = computed(() => !!props.policy);

	type Kind = 'ms' | 'count' | 'bytes' | 'text' | 'exchange' | 'enum';
	/** The settings people use most, with how their value is entered. */
	const KNOWN: Record<string, { kind: Kind; values?: string[] }> = {
		'message-ttl': { kind: 'ms' },
		expires: { kind: 'ms' },
		'max-length': { kind: 'count' },
		'max-length-bytes': { kind: 'bytes' },
		overflow: { kind: 'enum', values: ['drop-head', 'reject-publish', 'reject-publish-dlx'] },
		'dead-letter-exchange': { kind: 'exchange' },
		'dead-letter-routing-key': { kind: 'text' },
		'delivery-limit': { kind: 'count' },
		'alternate-exchange': { kind: 'exchange' },
		'max-age': { kind: 'text' },
		'queue-mode': { kind: 'enum', values: ['default', 'lazy'] },
	};
	const CUSTOM = '__custom';
	const keyOptions = computed(() => [...Object.keys(KNOWN).map(k => ({ value: k, label: k })), { value: CUSTOM, label: t('broker.policies.customKey') }]);

	// Per-type targets (classic_queues, …) exist since 3.12.
	const newer = computed(() => {
		const [major, minor] = props.version.split('.').map(Number);
		return !props.version || major > 3 || (major === 3 && minor >= 12);
	});
	const targetOptions = computed(() => (['queues', 'exchanges', 'all', ...(newer.value ? ['classic_queues', 'quorum_queues', 'streams'] : [])] as PolicyTarget[]).map(v => ({ value: v, label: t(`broker.policies.targets.${v}`) })));

	const name = ref<string>(props.policy?.name ?? '');
	const pattern = ref<string>(props.policy?.pattern ?? '');
	const applyTo = ref<PolicyTarget>(props.policy?.applyTo ?? 'queues');
	const priority = ref<string>(String(props.policy?.priority ?? 0));
	type Row = { key: string; custom: string; value: string };
	const rows = ref<Row[]>(
		Object.entries(props.policy?.definition ?? {}).map(([k, v]) => (k in KNOWN ? { key: k, custom: '', value: typeof v === 'string' ? v : JSON.stringify(v) } : { key: CUSTOM, custom: k, value: typeof v === 'string' ? v : JSON.stringify(v) })),
	);
	if (!rows.value.length) rows.value.push({ key: 'message-ttl', custom: '', value: '' });
	const keyOf = (r: Row): string => (r.key === CUSTOM ? r.custom.trim() : r.key);

	const patternError = computed(() => (pattern.value && !regexOf(pattern.value) ? t('broker.policies.badPattern') : ''));
	const hits = computed(() => (pattern.value && !patternError.value ? props.objects.filter(o => matches({ pattern: pattern.value, applyTo: applyTo.value }, o)) : []));
	const nameError = computed(() => (!editing.value && props.taken.includes(name.value.trim()) ? t('broker.policies.exists') : ''));

	/** A row's value as JSON, or an error. Numbers for the numeric settings; JSON or text for custom keys. */
	function valueOf(r: Row): { ok: true; value: unknown } | { ok: false } {
		const raw = r.value.trim();
		if (!raw) return { ok: false };
		const known = r.key === CUSTOM ? null : KNOWN[r.key];
		if (known && ['ms', 'count', 'bytes'].includes(known.kind)) return /^\d+$/.test(raw) ? { ok: true, value: Number(raw) } : { ok: false };
		if (known) return { ok: true, value: raw };
		try {
			return { ok: true, value: JSON.parse(raw) };
		} catch {
			return { ok: true, value: raw };
		}
	}
	const definition = computed(() => {
		const out: Record<string, unknown> = {};
		for (const r of rows.value) {
			const v = valueOf(r);
			if (keyOf(r) && v.ok) out[keyOf(r)] = v.value;
		}
		return out;
	});
	const rowsValid = computed(() => rows.value.every(r => (!keyOf(r) && !r.value.trim()) || (keyOf(r) && valueOf(r).ok)));
	const keysUnique = computed(() => new Set(rows.value.map(keyOf).filter(Boolean)).size === rows.value.map(keyOf).filter(Boolean).length);
	const valid = computed(() => !!name.value.trim() && !nameError.value && !!pattern.value && !patternError.value && /^-?\d+$/.test(priority.value.trim()) && rowsValid.value && keysUnique.value && Object.keys(definition.value).length > 0);

	const busy = ref<boolean>(false);
	const error = ref<string>('');
	async function save(): Promise<void> {
		if (!valid.value || busy.value) return;
		busy.value = true;
		error.value = '';
		const policy: BrokerPolicy = { name: name.value.trim(), pattern: pattern.value, applyTo: applyTo.value, priority: Number(priority.value), definition: definition.value };
		try {
			await window.api.connections.broker(props.connection.id, { op: 'setPolicy', vhost: props.vhost, policy });
			showToast(t('broker.policies.saved', { name: policy.name }), 'success', 2500);
			emit('saved', policy.name);
			dialog.value?.close();
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
	}
	const unitOf = (r: Row): string => {
		const kind = r.key === CUSTOM ? null : KNOWN[r.key]?.kind;
		return kind === 'ms' ? 'ms' : kind === 'bytes' ? 'B' : '';
	};
</script>

<template>
	<UiDialog ref="dialog" :title="t(editing ? 'broker.policies.editTitle' : 'broker.policies.newTitle')" :close-label="t('broker.cancel')" width="max-w-xl" @close="emit('close')">
		<form class="flex flex-col gap-4" @submit.prevent="save">
			<div class="grid grid-cols-[1fr_7rem] gap-3">
				<label class="block">
					<span class="field-label">{{ t('broker.dashboard.name') }}</span>
					<input v-model="name" class="field-input font-mono text-xs" spellcheck="false" placeholder="dead-letters-for-orders" :disabled="editing" :aria-invalid="!!nameError" :autofocus="!editing" />
					<p v-if="nameError" class="field-error">{{ nameError }}</p>
				</label>
				<label class="block">
					<span class="field-label">{{ t('broker.policies.priority') }}</span>
					<input v-model="priority" class="field-input text-xs tabular-nums" inputmode="numeric" :aria-invalid="!/^-?\d+$/.test(priority.trim())" />
				</label>
			</div>

			<div class="grid grid-cols-[1fr_12rem] gap-3">
				<label class="block">
					<span class="field-label">{{ t('broker.policies.pattern') }}</span>
					<input v-model="pattern" class="field-input font-mono text-xs" spellcheck="false" placeholder="^orders\." :aria-invalid="!!patternError" />
				</label>
				<div>
					<span class="field-label">{{ t('broker.policies.applyTo') }}</span>
					<UiSelect v-model="applyTo" variant="field" block :options="targetOptions" :label="t('broker.policies.applyTo')" />
				</div>
			</div>
			<p v-if="patternError" class="field-error -mt-2">{{ patternError }}</p>
			<p v-else-if="pattern" class="-mt-2 text-xs text-zinc-500">
				<template v-if="hits.length">
					{{ t('broker.policies.matchesN', { n: hits.length }, hits.length) }}
					<span class="font-mono text-zinc-700">{{
						hits
							.slice(0, 6)
							.map(o => o.name)
							.join(', ')
					}}</span><template v-if="hits.length > 6"> …</template>
				</template>
				<template v-else>{{ t('broker.policies.matchesNone') }}</template>
			</p>

			<div>
				<div class="mb-1.5 flex items-center justify-between">
					<span class="field-label mb-0">{{ t('broker.policies.settings') }}</span>
					<button type="button" class="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" @click="rows.push({ key: CUSTOM, custom: '', value: '' })">
						<Plus class="size-3" />{{ t('broker.policies.addSetting') }}
					</button>
				</div>
				<div v-for="(r, i) in rows" :key="i" class="mb-1.5 flex items-center gap-2">
					<div class="w-48 shrink-0"><UiSelect v-model="r.key" variant="field" block searchable :options="keyOptions" :label="t('broker.policies.key')" /></div>
					<input v-if="r.key === CUSTOM" v-model="r.custom" class="field-input h-9 w-36 font-mono text-xs" spellcheck="false" placeholder="ha-mode" :aria-label="t('broker.policies.key')" />
					<UiSelect v-if="r.key !== CUSTOM && KNOWN[r.key]?.kind === 'enum'" v-model="r.value" class="min-w-0 flex-1" variant="field" block :options="(KNOWN[r.key].values ?? []).map(v => ({ value: v, label: v }))" :label="r.key" />
					<template v-else>
						<div class="relative min-w-0 flex-1">
							<input
								v-model="r.value"
								class="field-input font-mono text-xs"
								:class="{ 'pr-8': unitOf(r) }"
								spellcheck="false"
								:list="r.key !== CUSTOM && KNOWN[r.key]?.kind === 'exchange' ? 'policy-exchanges' : undefined"
								:inputmode="unitOf(r) || KNOWN[r.key]?.kind === 'count' ? 'numeric' : undefined"
								:placeholder="r.key === CUSTOM ? 'JSON' : t(`broker.policies.hints.${r.key}`)"
								:aria-invalid="!!r.value.trim() && !valueOf(r).ok"
								:aria-label="keyOf(r) || t('broker.policies.value')"
							/>
							<span v-if="unitOf(r)" class="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-zinc-400">{{ unitOf(r) }}</span>
						</div>
					</template>
					<button type="button" class="grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" :title="t('broker.policies.removeSetting')" @click="rows.splice(i, 1)">
						<X class="size-3.5" />
					</button>
				</div>
				<datalist id="policy-exchanges">
					<option v-for="x in exchanges" :key="x" :value="x" />
				</datalist>
				<p v-if="!keysUnique" class="field-error">{{ t('broker.policies.duplicateKey') }}</p>
			</div>

			<p class="text-xs text-zinc-500">{{ t('broker.policies.priorityHint') }}</p>
			<p v-if="error" class="field-error" data-selectable>{{ error }}</p>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('broker.cancel') }}</button>
			<button type="button" class="btn-primary" :disabled="!valid || busy" @click="save">{{ t(editing ? 'broker.policies.save' : 'broker.policies.create') }}</button>
		</template>
	</UiDialog>
</template>
