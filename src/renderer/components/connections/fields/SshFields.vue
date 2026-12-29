<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { KeyRound, RotateCw } from 'lucide-vue-next';
	import { SSH_AUTH_KINDS } from '../../../../shared/ipc';
	import UiSelect from '../../ui/UiSelect.vue';
	import PasswordInput from '../../auth/PasswordInput.vue';
	import PathInput from './PathInput.vue';
	import { useConnectionForm } from '../formContext';

	/** SSH jump host in front of the connection: the host and port of the Connection tab are reached through it. */
	const { t } = useI18n();
	const { form, editing, shown } = useConnectionForm();
	const ssh = form.proxy.ssh;
	const authOptions = computed(() => SSH_AUTH_KINDS.map(value => ({ value, label: t(`connectionDialog.ssh.auths.${value}`) })));
	const keep = computed(() => (editing ? t('connectionDialog.passwordKeep') : undefined));
</script>

<template>
	<div class="grid grid-cols-[1fr_6rem] gap-3">
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.ssh.host') }}</span>
			<input v-model="ssh.host" class="field-input" spellcheck="false" autocomplete="off" placeholder="bastion.example.com" :aria-invalid="!!shown('proxySshHost')" />
			<p v-if="shown('proxySshHost')" class="field-error">{{ shown('proxySshHost') }}</p>
		</label>
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.ssh.port') }}</span>
			<input v-model="ssh.port" class="field-input tabular-nums" inputmode="numeric" :aria-invalid="!!shown('proxySshPort')" />
			<p v-if="shown('proxySshPort')" class="field-error">{{ shown('proxySshPort') }}</p>
		</label>
	</div>
	<div class="grid grid-cols-2 gap-3">
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.ssh.user') }}</span>
			<input v-model="ssh.user" class="field-input" spellcheck="false" autocomplete="off" :aria-invalid="!!shown('proxySshUser')" />
			<p v-if="shown('proxySshUser')" class="field-error">{{ shown('proxySshUser') }}</p>
		</label>
		<div>
			<span class="field-label">{{ t('connectionDialog.ssh.auth') }}</span>
			<UiSelect v-model="ssh.auth" :options="authOptions" :label="t('connectionDialog.ssh.auth')" block />
		</div>
	</div>
	<div v-if="ssh.auth === 'password'" class="grid grid-cols-2 gap-3">
		<PasswordInput v-model="ssh.password" :label="t('connectionDialog.ssh.password')" autocomplete="new-password" :placeholder="keep" compact />
	</div>
	<div v-else-if="ssh.auth === 'key'" class="grid grid-cols-2 gap-3">
		<PathInput v-model="ssh.keyPath" kind="sshKey" :label="t('connectionDialog.ssh.keyFile')" :placeholder="t('connectionDialog.ssh.keyPlaceholder')" :error="shown('proxySshKey')" />
		<PasswordInput v-model="ssh.passphrase" :label="t('connectionDialog.ssh.passphrase')" autocomplete="new-password" :placeholder="keep ?? t('connectionDialog.ssh.passphraseNone')" compact />
	</div>
	<p v-else class="-mt-2 text-xs text-zinc-500">{{ t('connectionDialog.ssh.agentHint') }}</p>
	<div class="grid grid-cols-2 gap-3">
		<label class="block">
			<span class="field-label">{{ t('connectionDialog.ssh.localPort') }}</span>
			<input v-model="ssh.localPort" class="field-input tabular-nums" inputmode="numeric" :placeholder="t('connectionDialog.proxy.automatic')" :aria-invalid="!!shown('proxySshLocalPort')" />
			<p v-if="shown('proxySshLocalPort')" class="field-error">{{ shown('proxySshLocalPort') }}</p>
		</label>
	</div>
	<div class="flex flex-col gap-1.5 text-xs leading-relaxed text-zinc-500">
		<p>{{ t('connectionDialog.ssh.hostHint') }}</p>
		<p class="flex items-start gap-2"><KeyRound class="mt-0.5 size-3.5 shrink-0" /> {{ t('connectionDialog.ssh.hostKeyHint') }}</p>
		<p class="flex items-start gap-2"><RotateCw class="mt-0.5 size-3.5 shrink-0" /> {{ t('connectionDialog.ssh.keepAlive') }}</p>
	</div>
</template>
