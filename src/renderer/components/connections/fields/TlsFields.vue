<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { TLS_MODES, type TlsMode } from '../../../../shared/ipc';
	import { isTlsSupported, tlsSupport } from '../../../../shared/connectionSecurity';
	import UiSelect from '../../ui/UiSelect.vue';
	import PasswordInput from '../../auth/PasswordInput.vue';
	import PathInput from './PathInput.vue';
	import { useConnectionForm } from '../formContext';

	/** SSL/TLS of a host connection: mode, CA file, client certificate and key (its password goes to the vault). */
	const { t } = useI18n();
	const { form, editing, platform, shown } = useConnectionForm();
	const tls = form.tls;

	const support = computed(() => tlsSupport(form.engine));
	const supported = computed(() => (isTlsSupported(support.value) ? support.value : null));
	const modeKey = (mode: TlsMode): string => ({ disable: 'disable', prefer: 'prefer', require: 'require', 'verify-ca': 'verifyCa', 'verify-full': 'verifyFull' })[mode];
	const modeOptions = computed(() => {
		const s = supported.value;
		if (!s) return [];
		return [
			{ value: '' as const, label: t(`connectionDialog.tls.defaults.${s.default}`), detail: t('connectionDialog.tls.defaultDetail') },
			...s.modes.map(mode => ({ value: mode, label: mode, detail: t(`connectionDialog.tls.modes.${modeKey(mode)}`) })),
		];
	});
	const missing = computed(() => TLS_MODES.filter(m => supported.value && !supported.value.modes.includes(m)));
	/** Files only mean something once a mode that encrypts is chosen. */
	const filesOff = computed(() => !tls.mode || tls.mode === 'disable');
	const certOff = computed(() => filesOff.value || !supported.value?.clientCert);
	const keep = computed(() => (editing ? t('connectionDialog.passwordKeep') : t('connectionDialog.tls.keyPasswordNone')));
</script>

<template>
	<template v-if="supported">
		<div>
			<span class="field-label">{{ t('connectionDialog.tls.mode') }}</span>
			<UiSelect v-model="tls.mode" :options="modeOptions" :label="t('connectionDialog.tls.mode')" block />
			<p v-if="missing.length" class="mt-1 text-xs text-zinc-500">{{ t('connectionDialog.tls.modesMissing', { platform: platform.label, modes: missing.join(', ') }) }}</p>
		</div>
		<PathInput v-model="tls.caFile" kind="certificate" :label="t('connectionDialog.tls.caFile')" :placeholder="t('connectionDialog.tls.filePlaceholder')" :disabled="filesOff || !supported.ca" />
		<div class="grid grid-cols-2 gap-3">
			<PathInput v-model="tls.certFile" kind="certificate" :label="t('connectionDialog.tls.certFile')" :placeholder="t('connectionDialog.tls.filePlaceholder')" :disabled="certOff" :error="shown('tlsCertFile')" />
			<PathInput v-model="tls.keyFile" kind="key" :label="t('connectionDialog.tls.keyFile')" :placeholder="t('connectionDialog.tls.filePlaceholder')" :disabled="certOff" :error="shown('tlsKeyFile')" />
		</div>
		<div class="grid grid-cols-2 gap-3" :class="{ 'pointer-events-none opacity-50': certOff || !tls.keyFile.trim() }">
			<PasswordInput v-model="tls.keyPassword" :label="t('connectionDialog.tls.keyPassword')" autocomplete="new-password" :placeholder="keep" compact />
		</div>
		<div class="flex flex-col gap-1.5 text-xs leading-relaxed text-zinc-500">
			<p v-if="!tls.mode">{{ t('connectionDialog.tls.chooseMode') }}</p>
			<p v-else-if="tls.mode === 'disable'">{{ t('connectionDialog.tls.unused') }}</p>
			<p v-else-if="!tls.caFile.trim() && supported.ca">{{ t('connectionDialog.tls.caHint') }}</p>
			<p v-if="supported.noClientCertWhy">{{ t(`connectionDialog.tls.why.${supported.noClientCertWhy}`) }}</p>
			<p v-if="form.proxy.kind === 'ssh' && tls.mode === 'verify-full'">{{ t('connectionDialog.tls.tunnelHint') }}</p>
			<p v-else-if="form.proxy.kind !== 'none' && form.proxy.kind !== 'kubectl' && tls.mode === 'verify-full'">{{ t('transports.tlsHint') }}</p>
		</div>
	</template>
	<p v-else class="rounded-lg border border-dashed border-zinc-200 px-4 py-6 text-center text-xs text-zinc-500">
		{{ t(`connectionDialog.tls.why.${'why' in support ? support.why : 'httpsApi'}`, { platform: platform.label }) }}
	</p>
</template>
