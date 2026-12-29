<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RotateCw, Terminal } from 'lucide-vue-next';
	import UiSelect from '../../ui/UiSelect.vue';
	import { useConnectionForm } from '../formContext';

	/** Google IAP TCP forwarding, to a Compute Engine instance or to a host in a VPC network. */
	const { t } = useI18n();
	const { form, shown } = useConnectionForm();
	const iap = form.proxy.iap;
	const toOptions = computed(() => [
		{ value: 'instance' as const, label: t('transports.iap.toInstance') },
		{ value: 'network' as const, label: t('transports.iap.toNetwork') },
	]);
</script>

<template>
	<div class="grid grid-cols-2 gap-3">
		<div>
			<span class="field-label">{{ t('transports.iap.to') }}</span>
			<UiSelect v-model="iap.to" :options="toOptions" :label="t('transports.iap.to')" block />
		</div>
		<label class="block">
			<span class="field-label">{{ t('transports.iap.project') }}</span>
			<input v-model="iap.project" class="field-input" spellcheck="false" autocomplete="off" placeholder="my-project" :aria-invalid="!!shown('proxyIapProject')" />
			<p v-if="shown('proxyIapProject')" class="field-error">{{ shown('proxyIapProject') }}</p>
		</label>
	</div>
	<div v-if="iap.to === 'instance'" class="grid grid-cols-[1fr_1fr_7rem] gap-3">
		<label class="block">
			<span class="field-label">{{ t('transports.iap.zone') }}</span>
			<input v-model="iap.zone" class="field-input" spellcheck="false" autocomplete="off" placeholder="europe-west3-a" :aria-invalid="!!shown('proxyIapZone')" />
			<p v-if="shown('proxyIapZone')" class="field-error">{{ shown('proxyIapZone') }}</p>
		</label>
		<label class="block">
			<span class="field-label">{{ t('transports.iap.instance') }}</span>
			<input v-model="iap.instance" class="field-input" spellcheck="false" autocomplete="off" placeholder="db-1" :aria-invalid="!!shown('proxyIapInstance')" />
			<p v-if="shown('proxyIapInstance')" class="field-error">{{ shown('proxyIapInstance') }}</p>
		</label>
		<label class="block">
			<span class="field-label">{{ t('transports.localPort') }}</span>
			<input v-model="iap.localPort" class="field-input tabular-nums" inputmode="numeric" :placeholder="t('connectionDialog.proxy.automatic')" :aria-invalid="!!shown('proxyIapLocalPort')" />
			<p v-if="shown('proxyIapLocalPort')" class="field-error">{{ shown('proxyIapLocalPort') }}</p>
		</label>
	</div>
	<template v-else>
		<div class="grid grid-cols-2 gap-3">
			<label class="block">
				<span class="field-label">{{ t('transports.iap.region') }}</span>
				<input v-model="iap.region" class="field-input" spellcheck="false" autocomplete="off" placeholder="europe-west3" :aria-invalid="!!shown('proxyIapRegion')" />
				<p v-if="shown('proxyIapRegion')" class="field-error">{{ shown('proxyIapRegion') }}</p>
			</label>
			<label class="block">
				<span class="field-label">{{ t('transports.iap.network') }}</span>
				<input v-model="iap.network" class="field-input" spellcheck="false" autocomplete="off" placeholder="default" :aria-invalid="!!shown('proxyIapNetwork')" />
				<p v-if="shown('proxyIapNetwork')" class="field-error">{{ shown('proxyIapNetwork') }}</p>
			</label>
		</div>
		<div class="grid grid-cols-2 gap-3">
			<label class="block">
				<span class="field-label">{{ t('transports.iap.destGroup') }}</span>
				<input v-model="iap.destGroup" class="field-input" spellcheck="false" autocomplete="off" :placeholder="t('transports.iap.optional')" :aria-invalid="!!shown('proxyIapDestGroup')" />
				<p v-if="shown('proxyIapDestGroup')" class="field-error">{{ shown('proxyIapDestGroup') }}</p>
			</label>
			<label class="block">
				<span class="field-label">{{ t('transports.localPort') }}</span>
				<input v-model="iap.localPort" class="field-input tabular-nums" inputmode="numeric" :placeholder="t('connectionDialog.proxy.automatic')" :aria-invalid="!!shown('proxyIapLocalPort')" />
				<p v-if="shown('proxyIapLocalPort')" class="field-error">{{ shown('proxyIapLocalPort') }}</p>
			</label>
		</div>
	</template>
	<div class="flex flex-col gap-1.5 text-xs leading-relaxed text-zinc-500">
		<p>{{ iap.to === 'instance' ? t('transports.hostHint.iapInstance') : t('transports.hostHint.iapNetwork') }}</p>
		<p class="flex items-start gap-2"><Terminal class="mt-0.5 size-3.5 shrink-0" /> {{ t('transports.iap.needs') }}</p>
		<p class="flex items-start gap-2"><RotateCw class="mt-0.5 size-3.5 shrink-0" /> {{ t('transports.keepAlive') }}</p>
	</div>
</template>
