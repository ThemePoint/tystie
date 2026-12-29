<script setup lang="ts">
	import { computed, nextTick, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { CircleCheck, CircleX, KeyRound, LoaderCircle } from 'lucide-vue-next';
	import { COPILOT_KEY_MAX, COPILOT_PROVIDERS, DEFAULT_MODELS, KEY_PAGES, MODEL_SUGGESTIONS, type CopilotProvider, type CopilotSettingsView, type CopilotTestResult } from '../../../shared/copilot';
	import UiSelect from '../ui/UiSelect.vue';
	import { useCopilot } from '../../composables/useCopilot';
	import { showToast } from '../../composables/useToast';

	/** Provider, model and API key of the copilot. Keys go to main (the vault) and never come back. */
	const { t } = useI18n();
	const copilot = useCopilot();
	const settings = ref<CopilotSettingsView | null>(null);
	const error = ref<string>('');

	const clean = (err: unknown): string => String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
	function apply(next: CopilotSettingsView): void {
		settings.value = next;
		copilot.applySettings(next);
	}
	onMounted(async () => apply(await window.api.copilot.settings()));

	const NONE = 'none';
	const providerOptions = computed(() => [{ value: NONE, label: t('settings.copilot.providers.none') }, ...COPILOT_PROVIDERS.map(p => ({ value: p, label: t(`settings.copilot.providers.${p}`) }))]);
	const provider = computed<CopilotProvider | null>(() => settings.value?.provider ?? null);
	const providerValue = computed({
		get: () => provider.value ?? NONE,
		set: value => void update({ provider: value === NONE ? null : (value as CopilotProvider) }),
	});

	async function update(patch: Parameters<typeof window.api.copilot.updateSettings>[0]): Promise<boolean> {
		error.value = '';
		try {
			apply(await window.api.copilot.updateSettings(patch));
			return true;
		} catch (err) {
			error.value = clean(err);
			return false;
		}
	}

	// ---- model and endpoint: typed, saved when the field is left ----
	const model = ref<string>('');
	const baseUrl = ref<string>('');
	/** Known models in the app's own select; any other id is typed into a field below it. */
	const OTHER = '__other__';
	const otherChosen = ref<boolean>(false);
	const modelField = ref<HTMLInputElement | null>(null);
	const modelOptions = computed(() => {
		const p = provider.value;
		if (!p || !MODEL_SUGGESTIONS[p].length) return [];
		return [...MODEL_SUGGESTIONS[p].map(m => ({ value: m, label: m, ...(m === DEFAULT_MODELS[p] ? { detail: t('settings.copilot.default') } : {}) })), { value: OTHER, label: t('settings.copilot.otherModel') }];
	});
	const modelChoice = computed({
		get: () => {
			const p = provider.value;
			if (!p) return OTHER;
			const current = model.value.trim() || DEFAULT_MODELS[p];
			return !otherChosen.value && MODEL_SUGGESTIONS[p].includes(current) ? current : OTHER;
		},
		set: value => {
			if (value === OTHER) {
				otherChosen.value = true;
				void nextTick(() => modelField.value?.focus());
				return;
			}
			otherChosen.value = false;
			model.value = value === DEFAULT_MODELS[provider.value ?? 'custom'] ? '' : value;
			saveModel();
		},
	});
	function saveModel(): void {
		const p = provider.value;
		if (p && model.value.trim() !== (settings.value?.models[p] ?? '')) void update({ model: { provider: p, model: model.value.trim() } });
	}
	function saveBaseUrl(): void {
		if (baseUrl.value.trim() !== (settings.value?.baseUrl ?? '')) void update({ baseUrl: baseUrl.value.trim() });
	}

	// ---- key ----
	const hasKey = computed(() => !!provider.value && !!settings.value?.keys[provider.value]);
	const keyInput = ref<string>('');
	const replacing = ref<boolean>(false);
	const showKeyInput = computed(() => !hasKey.value || replacing.value);
	const keyOptional = computed(() => provider.value === 'custom');
	async function saveKey(): Promise<void> {
		const p = provider.value;
		const key = keyInput.value.trim();
		if (!p || !key) return;
		error.value = '';
		try {
			apply(await window.api.copilot.setKey(p, key));
			keyInput.value = '';
			replacing.value = false;
			showToast(t('settings.copilot.keySaved'), 'success', 2500);
		} catch (err) {
			error.value = clean(err);
		}
	}
	async function removeKey(): Promise<void> {
		const p = provider.value;
		if (!p) return;
		apply(await window.api.copilot.removeKey(p));
		test.value = null;
		showToast(t('settings.copilot.keyRemoved'), 'success', 2500);
	}

	// ---- test ----
	const test = ref<CopilotTestResult | null>(null);
	const testing = ref<boolean>(false);
	const canTest = computed(() => !!provider.value && (hasKey.value || !!keyInput.value.trim() || keyOptional.value) && (provider.value !== 'custom' || !!baseUrl.value.trim()));
	async function runTest(): Promise<void> {
		const p = provider.value;
		if (!p) return;
		testing.value = true;
		test.value = null;
		try {
			test.value = await window.api.copilot.test(p, model.value.trim(), baseUrl.value.trim(), keyInput.value.trim() || undefined);
		} catch (err) {
			test.value = { ok: false, error: clean(err) };
		} finally {
			testing.value = false;
		}
	}

	// Another provider (or endpoint): its own model and key, nothing typed carried over.
	watch(
		[provider, () => settings.value?.baseUrl],
		() => {
			model.value = provider.value ? (settings.value?.models[provider.value] ?? '') : '';
			baseUrl.value = settings.value?.baseUrl ?? '';
			keyInput.value = '';
			replacing.value = false;
			test.value = null;
			otherChosen.value = false;
		},
		{ immediate: true },
	);

	const keyPage = computed(() => (provider.value ? KEY_PAGES[provider.value] : undefined));
</script>

<template>
	<div class="space-y-4">
		<div class="divide-y divide-zinc-100 rounded-xl border border-zinc-200">
			<div class="flex items-center justify-between gap-6 px-4 py-3.5">
				<div>
					<div class="font-medium">{{ t('settings.copilot.provider') }}</div>
					<div class="mt-0.5 text-xs text-zinc-500">{{ t('settings.copilot.providerHint') }}</div>
				</div>
				<div class="w-60 shrink-0"><UiSelect v-model="providerValue" block :label="t('settings.copilot.provider')" :options="providerOptions" /></div>
			</div>

			<template v-if="provider">
				<div v-if="provider === 'custom'" class="flex items-center justify-between gap-6 px-4 py-3.5">
					<div>
						<div class="font-medium">{{ t('settings.copilot.baseUrl') }}</div>
						<div class="mt-0.5 text-xs text-zinc-500">{{ t('settings.copilot.baseUrlHint') }}</div>
					</div>
					<input v-model="baseUrl" class="field-input w-60 shrink-0 font-mono text-xs" spellcheck="false" placeholder="http://localhost:11434/v1" @blur="saveBaseUrl" @keydown.enter="saveBaseUrl" />
				</div>

				<div class="flex items-start justify-between gap-6 px-4 py-3.5">
					<div>
						<div class="font-medium">{{ t('settings.copilot.model') }}</div>
						<div class="mt-0.5 text-xs text-zinc-500">{{ DEFAULT_MODELS[provider] ? t('settings.copilot.modelHint', { model: DEFAULT_MODELS[provider] }) : t('settings.copilot.modelRequired') }}</div>
					</div>
					<div class="flex w-60 shrink-0 flex-col gap-2">
						<UiSelect v-if="modelOptions.length" v-model="modelChoice" block :label="t('settings.copilot.model')" :options="modelOptions" />
						<input
							v-if="!modelOptions.length || modelChoice === OTHER"
							ref="modelField"
							v-model="model"
							class="field-input font-mono text-xs"
							spellcheck="false"
							maxlength="200"
							:placeholder="DEFAULT_MODELS[provider] || 'llama3.1'"
							@blur="saveModel"
							@keydown.enter="saveModel"
						/>
					</div>
				</div>

				<div class="flex items-start justify-between gap-6 px-4 py-3.5">
					<div class="min-w-0">
						<div class="font-medium">{{ t('settings.copilot.key') }}</div>
						<div class="mt-0.5 text-xs text-zinc-500">
							{{ keyOptional ? t('settings.copilot.keyOptional') : t('settings.copilot.keyHint') }}
							<a v-if="keyPage" :href="keyPage" target="_blank" rel="noopener noreferrer" class="underline decoration-zinc-300 underline-offset-2 hover:text-zinc-800">{{ t('settings.copilot.keyPage') }}</a>
						</div>
					</div>
					<div class="flex w-60 shrink-0 flex-col items-stretch gap-2">
						<div v-if="hasKey && !replacing" class="flex h-9 items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 text-zinc-600">
							<KeyRound class="size-4 shrink-0 text-zinc-400" />
							<span class="flex-1 truncate">{{ t('settings.copilot.keyStored') }}</span>
						</div>
						<form v-if="showKeyInput" class="flex gap-2" @submit.prevent="saveKey">
							<input v-model="keyInput" type="password" class="field-input min-w-0 flex-1 font-mono text-xs" autocomplete="off" spellcheck="false" :maxlength="COPILOT_KEY_MAX" :placeholder="t('settings.copilot.keyPlaceholder')" />
							<button type="submit" class="btn-secondary shrink-0 px-3" :disabled="!keyInput.trim()">{{ t('settings.copilot.save') }}</button>
						</form>
						<div v-if="hasKey" class="flex justify-end gap-2">
							<button v-if="!replacing" type="button" class="btn-secondary h-8 px-3" @click="replacing = true">{{ t('settings.copilot.replace') }}</button>
							<button v-else type="button" class="btn-secondary h-8 px-3" @click="((replacing = false), (keyInput = ''))">{{ t('settings.copilot.cancel') }}</button>
							<button type="button" class="btn-secondary h-8 px-3 text-rose-600" @click="removeKey">{{ t('settings.copilot.remove') }}</button>
						</div>
					</div>
				</div>

				<div class="flex items-center justify-between gap-6 px-4 py-3.5">
					<div class="min-w-0">
						<div class="font-medium">{{ t('settings.copilot.test') }}</div>
						<div class="mt-0.5 flex items-center gap-1.5 text-xs" :class="test ? (test.ok ? 'text-emerald-600' : 'text-rose-600') : 'text-zinc-500'">
							<CircleCheck v-if="test?.ok" class="size-3.5 shrink-0" />
							<CircleX v-else-if="test" class="size-3.5 shrink-0" />
							<span class="break-words">{{ test ? (test.ok ? t('settings.copilot.testOk') : t('settings.copilot.testFailed', { error: test.error ?? '' })) : t('settings.copilot.testHint') }}</span>
						</div>
					</div>
					<button type="button" class="btn-secondary shrink-0" :disabled="!canTest || testing" @click="runTest">
						<LoaderCircle v-if="testing" class="size-4 animate-spin" />
						{{ t('settings.copilot.testAction') }}
					</button>
				</div>
			</template>
		</div>

		<p v-if="error" class="field-error">{{ error }}</p>
		<!-- What the copilot may do and what leaves the machine: two short lists instead of one paragraph. -->
		<div class="grid gap-x-8 gap-y-4 px-1 text-xs leading-relaxed sm:grid-cols-2">
			<section v-for="part in ['can', 'sent'] as const" :key="part">
				<h3 class="mb-1.5 font-medium text-zinc-700">{{ t(`settings.copilot.privacy.${part}Title`) }}</h3>
				<ul class="flex flex-col gap-1 text-zinc-500">
					<li v-for="i in 3" :key="i" class="flex gap-2"><span class="mt-[7px] size-1 shrink-0 rounded-full bg-zinc-300" />{{ t(`settings.copilot.privacy.${part}${i}`) }}</li>
				</ul>
			</section>
		</div>
	</div>
</template>
