<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { awsRegionFromHost } from '../../../../shared/platforms';
	import { useConnectionForm } from '../formContext';
	import CloudHostPort from './CloudHostPort.vue';

	const { t } = useI18n();
	const { form, shown } = useConnectionForm();
	const aws = form.cloud.aws;

	// The region is part of every RDS endpoint; shown as placeholder and used unless typed in.
	const detectedRegion = computed(() => awsRegionFromHost(aws.host));
</script>

<template>
	<CloudHostPort v-model:host="aws.host" v-model:port="aws.port" :label="t('connectionDialog.endpoint')" :placeholder="t('connectionDialog.endpointPlaceholder')" />
	<div class="grid grid-cols-2 gap-3">
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.region') }}</span>
			<input v-model="aws.region" class="field-input" spellcheck="false" autocomplete="off" :placeholder="detectedRegion ?? t('connectionDialog.regionPlaceholder')" :aria-invalid="!!shown('region')" />
			<p v-if="shown('region')" class="field-error">{{ shown('region') }}</p>
		</label>
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.awsProfile') }}</span>
			<input v-model="aws.profile" class="field-input" spellcheck="false" autocomplete="off" :placeholder="t('connectionDialog.awsProfilePlaceholder')" :aria-invalid="!!shown('profile')" />
			<p v-if="shown('profile')" class="field-error">{{ shown('profile') }}</p>
		</label>
	</div>
	<div class="grid grid-cols-2 gap-3">
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.database') }}</span>
			<input v-model="form.database" class="field-input" spellcheck="false" />
		</label>
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.user') }}</span>
			<input v-model="form.user" class="field-input" spellcheck="false" autocomplete="off" />
		</label>
	</div>
</template>
