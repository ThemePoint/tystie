<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { useConnectionForm } from '../formContext';
	import CloudHostPort from './CloudHostPort.vue';

	const { t } = useI18n();
	const { form, shown } = useConnectionForm();
	const azure = form.cloud.azure;
</script>

<template>
	<CloudHostPort v-model:host="azure.host" v-model:port="azure.port" :label="t('connectionDialog.server')" :placeholder="t('connectionDialog.azureServerPlaceholder')" />
	<div class="grid grid-cols-2 gap-3">
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.database') }}</span>
			<input v-model="form.database" class="field-input" spellcheck="false" />
		</label>
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.entraUser') }}</span>
			<input v-model="form.user" class="field-input" spellcheck="false" autocomplete="off" :placeholder="t('connectionDialog.entraUserPlaceholder')" />
		</label>
	</div>
	<label class="block">
		<span class="field-label">{{ t('connectionDialog.tenant') }}</span>
		<input v-model="azure.tenantId" class="field-input" spellcheck="false" autocomplete="off" :placeholder="t('connectionDialog.tenantPlaceholder')" :aria-invalid="!!shown('tenantId')" />
		<p v-if="shown('tenantId')" class="field-error">{{ shown('tenantId') }}</p>
	</label>
</template>
