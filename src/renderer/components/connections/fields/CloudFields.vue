<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import UiSelect from '../../ui/UiSelect.vue';
	import { getCloudProvider, isServerPlatform } from '../../../../shared/platforms';
	import { useConnectionForm } from '../formContext';
	import { cloudFormOf } from '../cloud';

	const { t } = useI18n();
	const { form, platform } = useConnectionForm();

	const providerOptions = computed(() => (isServerPlatform(platform.value) ? platform.value.cloudProviders : []).map(id => ({ value: id, label: getCloudProvider(id).label })));
	const providerFields = computed(() => cloudFormOf(form.cloudProvider).component);
</script>

<template>
	<div>
		<span class="field-label">{{ t('connectionDialog.cloudProvider') }}</span>
		<UiSelect v-model="form.cloudProvider" :options="providerOptions" :label="t('connectionDialog.cloudProvider')" block />
	</div>
	<component :is="providerFields" />
</template>
