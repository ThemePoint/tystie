<script setup lang="ts">
	import { computed, onBeforeUnmount, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import PasswordInput from '../auth/PasswordInput.vue';
	import UiDialog from '../ui/UiDialog.vue';
	import { useSession } from '../../composables/useSession';

	/**
	 * Deletes the open account: its name typed in and its master password once more. Main locks, then moves
	 * the vault to the system trash, so a mistake can still be undone from there.
	 */
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const { currentAccount, deleteAccount } = useSession();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const name = ref<string>('');
	const password = ref<string>('');
	const busy = ref<boolean>(false);
	const error = ref<string | null>(null);
	const waitUntil = ref<number>(0);
	const now = ref<number>(Date.now());
	const timer = setInterval(() => (now.value = Date.now()), 250);
	onBeforeUnmount(() => clearInterval(timer));
	const waitSeconds = computed(() => Math.max(0, Math.ceil((waitUntil.value - now.value) / 1000)));

	const nameOk = computed(() => !!currentAccount.value && name.value.trim() === currentAccount.value.name);
	const canSubmit = computed(() => nameOk.value && !!password.value && !busy.value && waitSeconds.value === 0);

	async function submit(): Promise<void> {
		if (!canSubmit.value) return;
		busy.value = true;
		error.value = null;
		try {
			const result = await deleteAccount(password.value);
			if (result.ok) return; // the settings and this dialog are gone with the account
			error.value = result.reason;
			waitUntil.value = Date.now() + (result.retryAfterMs ?? 0);
			password.value = '';
		} catch (err) {
			error.value = t('auth.failed', { message: (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') });
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t('settings.accounts.delete.title')" :close-label="t('security.cancel')" width="max-w-md" @close="emit('close')">
		<form id="delete-account" class="flex flex-col gap-4" @submit.prevent="submit">
			<p class="text-xs leading-relaxed text-zinc-600">{{ t('settings.accounts.delete.body', { name: currentAccount?.name ?? '' }) }}</p>
			<label class="block">
				<span class="mb-1.5 block text-xs font-medium text-zinc-600">{{ t('settings.accounts.delete.typeName', { name: currentAccount?.name ?? '' }) }}</span>
				<input v-model="name" class="h-8 w-full rounded-lg border border-zinc-200 bg-white px-2.5 outline-none focus:border-zinc-500" autocomplete="off" spellcheck="false" autofocus />
			</label>
			<div>
				<PasswordInput v-model="password" :label="t('security.password.current')" autocomplete="current-password" compact :invalid="error === 'wrongPassword'" />
				<p v-if="waitSeconds > 0" class="mt-1.5 text-xs text-rose-600">{{ t('auth.tooManyAttempts', { s: waitSeconds }) }}</p>
				<p v-else-if="error === 'wrongPassword'" class="mt-1.5 text-xs text-rose-600">{{ t('auth.wrongPassword') }}</p>
				<p v-else-if="error && error !== 'tooManyAttempts'" class="mt-1.5 text-xs text-rose-600">{{ error }}</p>
			</div>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('security.cancel') }}</button>
			<button type="submit" form="delete-account" class="btn-danger" :disabled="!canSubmit">{{ busy ? t('settings.accounts.delete.deleting') : t('settings.accounts.delete.submit') }}</button>
		</template>
	</UiDialog>
</template>
