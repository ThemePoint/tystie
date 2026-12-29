<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RotateCw, Terminal } from 'lucide-vue-next';
	import { awsRegionFromHost } from '../../../../shared/platforms';
	import UiSelect from '../../ui/UiSelect.vue';
	import { useConnectionForm } from '../formContext';

	/** AWS SSM port forwarding through an instance: the host and port of the Connection tab are the database as the instance sees it. */
	const { t } = useI18n();
	const { form, shown } = useConnectionForm();
	const ssm = form.proxy.ssm;
	const byOptions = computed(() => [
		{ value: 'id' as const, label: t('transports.ssm.byId') },
		{ value: 'name' as const, label: t('transports.ssm.byName') },
	]);
	// An RDS endpoint names its region: used unless one is typed in.
	const detectedRegion = computed(() => awsRegionFromHost(form.host));
</script>

<template>
	<div class="grid grid-cols-2 gap-3">
		<div>
			<span class="field-label">{{ t('transports.ssm.by') }}</span>
			<UiSelect v-model="ssm.by" :options="byOptions" :label="t('transports.ssm.by')" block />
		</div>
		<label v-if="ssm.by === 'id'" class="block">
			<span class="field-label">{{ t('transports.ssm.instanceId') }}</span>
			<input v-model="ssm.instanceId" class="field-input font-mono text-xs" spellcheck="false" autocomplete="off" placeholder="i-0123456789abcdef0" :aria-invalid="!!shown('proxySsmInstance')" />
			<p v-if="shown('proxySsmInstance')" class="field-error">{{ shown('proxySsmInstance') }}</p>
		</label>
		<label v-else class="block">
			<span class="field-label">{{ t('transports.ssm.instanceName') }}</span>
			<input v-model="ssm.instanceName" class="field-input" spellcheck="false" autocomplete="off" placeholder="bastion" :aria-invalid="!!shown('proxySsmInstance')" />
			<p v-if="shown('proxySsmInstance')" class="field-error">{{ shown('proxySsmInstance') }}</p>
		</label>
	</div>
	<div class="grid grid-cols-[1fr_1fr_7rem] gap-3">
		<label class="block">
			<span class="field-label">{{ t('transports.ssm.region') }}</span>
			<input v-model="ssm.region" class="field-input" spellcheck="false" autocomplete="off" :placeholder="detectedRegion ?? 'eu-central-1'" :aria-invalid="!!shown('proxySsmRegion')" />
			<p v-if="shown('proxySsmRegion')" class="field-error">{{ shown('proxySsmRegion') }}</p>
		</label>
		<label class="block">
			<span class="field-label">{{ t('transports.ssm.profile') }}</span>
			<input v-model="ssm.profile" class="field-input" spellcheck="false" autocomplete="off" :placeholder="t('transports.ssm.profilePlaceholder')" :aria-invalid="!!shown('proxySsmProfile')" />
			<p v-if="shown('proxySsmProfile')" class="field-error">{{ shown('proxySsmProfile') }}</p>
		</label>
		<label class="block">
			<span class="field-label">{{ t('transports.localPort') }}</span>
			<input v-model="ssm.localPort" class="field-input tabular-nums" inputmode="numeric" :placeholder="t('connectionDialog.proxy.automatic')" :aria-invalid="!!shown('proxySsmLocalPort')" />
			<p v-if="shown('proxySsmLocalPort')" class="field-error">{{ shown('proxySsmLocalPort') }}</p>
		</label>
	</div>
	<div class="flex flex-col gap-1.5 text-xs leading-relaxed text-zinc-500">
		<p>{{ t('transports.hostHint.ssm') }}</p>
		<p v-if="ssm.by === 'name'">{{ t('transports.ssm.byNameHint') }}</p>
		<p class="flex items-start gap-2"><Terminal class="mt-0.5 size-3.5 shrink-0" /> {{ t('transports.ssm.needs') }}</p>
		<p class="flex items-start gap-2"><RotateCw class="mt-0.5 size-3.5 shrink-0" /> {{ t('transports.keepAlive') }}</p>
	</div>
</template>
