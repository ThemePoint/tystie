<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import UiSelect from '../../ui/UiSelect.vue';
	import { useConnectionForm } from '../formContext';

	const { t } = useI18n();
	const { form, shown } = useConnectionForm();
	const gcp = form.cloud.gcp;

	const routeOptions = computed(() => (['connector', 'dataapi'] as const).map(value => ({ value, label: t(`connectionDialog.gcpRoutes.${value}`) })));
	const ipTypeOptions = computed(() => (['PUBLIC', 'PRIVATE', 'PSC'] as const).map(value => ({ value, label: t(`connectionDialog.ipTypes.${value}`) })));
</script>

<template>
	<label class="block">
		<span class="field-label">{{ t('connectionDialog.instance') }}</span>
		<input v-model="gcp.instance" class="field-input font-mono text-xs" spellcheck="false" :placeholder="t('connectionDialog.instancePlaceholder')" :aria-invalid="!!shown('instance')" />
		<p v-if="shown('instance')" class="field-error">{{ shown('instance') }}</p>
	</label>
	<div class="grid grid-cols-2 gap-3">
		<div :class="{ 'col-span-2': gcp.route === 'dataapi' || form.proxy.kind === 'kubectl' }">
			<span class="field-label">{{ t('connectionDialog.gcpRoute') }}</span>
			<UiSelect v-model="gcp.route" :options="routeOptions" :label="t('connectionDialog.gcpRoute')" block />
		</div>
		<div v-if="gcp.route === 'connector' && form.proxy.kind !== 'kubectl'">
			<span class="field-label">{{ t('connectionDialog.ipType') }}</span>
			<UiSelect v-model="gcp.ipType" :options="ipTypeOptions" :label="t('connectionDialog.ipType')" block />
		</div>
	</div>
	<div class="grid grid-cols-2 gap-3">
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.database') }}</span>
			<input v-model="form.database" class="field-input" spellcheck="false" />
		</label>
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.iamUser') }}</span>
			<input v-model="form.user" class="field-input" spellcheck="false" :placeholder="t('connectionDialog.iamUserPlaceholder')" />
		</label>
	</div>
</template>
