<script setup lang="ts">
	import { computed, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ESTIMATE_MODES, ROW_THRESHOLD_MAX, type EstimateMode } from '../../../shared/writeSafety';
	import UiSelect from '../ui/UiSelect.vue';
	import UiSwitch from '../ui/UiSwitch.vue';
	import { loadWriteSafety, useWriteSafety } from '../../composables/useWriteSafety';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';

	/** The console's safety net for writes: questions before UPDATE / DELETE without WHERE, counting, held transactions. */
	const { t } = useI18n();
	const { settings, saveWriteSafety } = useWriteSafety();
	onMounted(() => void loadWriteSafety());

	const save = (patch: Parameters<typeof saveWriteSafety>[0]): void => void saveWriteSafety(patch).catch(err => showToast(cleanError(err), 'error', 5000));
	const confirmUnfiltered = computed({ get: () => settings.value.confirmUnfiltered, set: value => save({ confirmUnfiltered: value }) });
	const protectedTransactions = computed({ get: () => settings.value.protectedTransactions, set: value => save({ protectedTransactions: value }) });
	const estimate = computed({ get: () => settings.value.estimate, set: (value: EstimateMode) => save({ estimate: value }) });
	const estimateOptions = computed(() => ESTIMATE_MODES.map(value => ({ value, label: t(`writeSafety.settings.estimateModes.${value}`) })));

	const threshold = ref<string>(String(settings.value.rowThreshold));
	watch(
		() => settings.value.rowThreshold,
		n => (threshold.value = String(n)),
	);
	function saveThreshold(): void {
		const n = Math.floor(Number(threshold.value));
		if (!Number.isFinite(n) || n < 1 || n > ROW_THRESHOLD_MAX) threshold.value = String(settings.value.rowThreshold);
		else if (n !== settings.value.rowThreshold) save({ rowThreshold: n });
	}
</script>

<template>
	<section class="mt-8">
		<h3 class="font-medium">{{ t('writeSafety.settings.title') }}</h3>
		<p class="mt-0.5 mb-3 text-xs text-zinc-500">{{ t('writeSafety.settings.hint') }}</p>
		<div class="divide-y divide-zinc-100 rounded-xl border border-zinc-200">
			<div class="flex items-center justify-between gap-6 px-4 py-3.5">
				<div>
					<div class="font-medium">{{ t('writeSafety.settings.confirmUnfiltered') }}</div>
					<div class="mt-0.5 text-xs text-zinc-500">{{ t('writeSafety.settings.confirmUnfilteredHint') }}</div>
				</div>
				<UiSwitch v-model="confirmUnfiltered" :label="t('writeSafety.settings.confirmUnfiltered')" />
			</div>
			<div class="flex items-center justify-between gap-6 px-4 py-3.5">
				<div>
					<div class="font-medium">{{ t('writeSafety.settings.estimate') }}</div>
					<div class="mt-0.5 text-xs text-zinc-500">{{ t('writeSafety.settings.estimateHint') }}</div>
				</div>
				<div class="w-48 shrink-0"><UiSelect v-model="estimate" block :label="t('writeSafety.settings.estimate')" :options="estimateOptions" /></div>
			</div>
			<div class="flex items-center justify-between gap-6 px-4 py-3.5">
				<div>
					<div class="font-medium">{{ t('writeSafety.settings.threshold') }}</div>
					<div class="mt-0.5 text-xs text-zinc-500">{{ t('writeSafety.settings.thresholdHint') }}</div>
				</div>
				<label class="flex w-48 shrink-0 items-center gap-2">
					<input
						v-model="threshold"
						type="number"
						min="1"
						:max="ROW_THRESHOLD_MAX"
						step="1"
						class="field-input text-right tabular-nums"
						:aria-label="t('writeSafety.settings.threshold')"
						@change="saveThreshold"
						@keydown.enter="saveThreshold"
					/>
					<span class="text-xs text-zinc-500">{{ t('writeSafety.settings.thresholdUnit') }}</span>
				</label>
			</div>
			<div class="flex items-center justify-between gap-6 px-4 py-3.5">
				<div>
					<div class="font-medium">{{ t('writeSafety.settings.transactions') }}</div>
					<div class="mt-0.5 text-xs text-zinc-500">{{ t('writeSafety.settings.transactionsHint') }}</div>
				</div>
				<UiSwitch v-model="protectedTransactions" :label="t('writeSafety.settings.transactions')" />
			</div>
		</div>
	</section>
</template>
