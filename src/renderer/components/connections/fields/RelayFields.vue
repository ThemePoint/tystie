<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Globe } from 'lucide-vue-next';
	import { RELAY_DEFAULT_PORTS } from '../../../../shared/proxies';
	import UiCheckbox from '../../ui/UiCheckbox.vue';
	import PasswordInput from '../../auth/PasswordInput.vue';
	import { useConnectionForm } from '../formContext';

	/** SOCKS5 or HTTP (CONNECT) proxy: the host and port of the Connection tab are reached through it. */
	const props = defineProps<{ kind: 'socks5' | 'http' }>();
	const { t } = useI18n();
	const { form, editing, shown } = useConnectionForm();
	const relay = form.proxy.relay;
	const keep = computed(() => (editing ? t('connectionDialog.passwordKeep') : undefined));
	const toggleTls = (): void => void (relay.tls = !relay.tls);
</script>

<template>
	<div class="grid grid-cols-[1fr_6rem] gap-3">
		<label class="block">
			<span class="field-label">{{ t('transports.relay.host') }}</span>
			<input v-model="relay.host" class="field-input" spellcheck="false" autocomplete="off" placeholder="proxy.example.com" :aria-invalid="!!shown('proxyRelayHost')" />
			<p v-if="shown('proxyRelayHost')" class="field-error">{{ shown('proxyRelayHost') }}</p>
		</label>
		<label class="block">
			<span class="field-label">{{ t('transports.relay.port') }}</span>
			<input v-model="relay.port" class="field-input tabular-nums" inputmode="numeric" :placeholder="String(RELAY_DEFAULT_PORTS[props.kind])" :aria-invalid="!!shown('proxyRelayPort')" />
			<p v-if="shown('proxyRelayPort')" class="field-error">{{ shown('proxyRelayPort') }}</p>
		</label>
	</div>
	<div class="grid grid-cols-2 gap-3">
		<label class="block">
			<span class="field-label">{{ t('transports.relay.user') }}</span>
			<input v-model="relay.user" class="field-input" spellcheck="false" autocomplete="off" :placeholder="t('transports.relay.optional')" :aria-invalid="!!shown('proxyRelayUser')" />
			<p v-if="shown('proxyRelayUser')" class="field-error">{{ shown('proxyRelayUser') }}</p>
		</label>
		<div :class="{ 'pointer-events-none opacity-50': !relay.user }">
			<PasswordInput v-model="relay.password" :label="t('transports.relay.password')" autocomplete="new-password" :placeholder="keep" compact />
		</div>
	</div>
	<div class="grid grid-cols-2 items-end gap-3">
		<label class="block">
			<span class="field-label">{{ t('transports.localPort') }}</span>
			<input v-model="relay.localPort" class="field-input tabular-nums" inputmode="numeric" :placeholder="t('connectionDialog.proxy.automatic')" :aria-invalid="!!shown('proxyRelayLocalPort')" />
			<p v-if="shown('proxyRelayLocalPort')" class="field-error">{{ shown('proxyRelayLocalPort') }}</p>
		</label>
		<div v-if="props.kind === 'http'" class="flex h-9 items-center gap-2 text-[13px] text-zinc-700">
			<UiCheckbox v-model="relay.tls" :label="t('transports.relay.tls')" />
			<span class="cursor-default select-none" @click="toggleTls">{{ t('transports.relay.tls') }}</span>
		</div>
	</div>
	<div class="flex flex-col gap-1.5 text-xs leading-relaxed text-zinc-500">
		<p class="flex items-start gap-2"><Globe class="mt-0.5 size-3.5 shrink-0" /> {{ t('transports.hostHint.relay') }}</p>
		<p v-if="props.kind === 'http' && relay.tls">{{ t('transports.relay.tlsHint') }}</p>
		<p v-if="props.kind === 'http'">{{ t('transports.relay.httpPorts') }}</p>
	</div>
</template>
