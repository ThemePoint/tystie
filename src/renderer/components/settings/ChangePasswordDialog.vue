<script setup lang="ts">
	import { computed, onBeforeUnmount, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import PasswordInput from '../auth/PasswordInput.vue';
	import PasswordStrength from '../auth/PasswordStrength.vue';
	import UiDialog from '../ui/UiDialog.vue';
	import { MASTER_PASSWORD_RECOMMENDED } from '../../../shared/ipc';
	import { showToast } from '../../composables/useToast';

	/**
	 * New master password: the current one, then the new one twice. Main wraps the same vault key with
	 * the new password, so Touch ID keeps working and nothing else changes.
	 */
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const current = ref<string>('');
	const next = ref<string>('');
	const repeat = ref<string>('');
	const busy = ref<boolean>(false);
	const error = ref<string | null>(null);
	const waitUntil = ref<number>(0);
	const now = ref<number>(Date.now());
	const timer = setInterval(() => (now.value = Date.now()), 250);
	onBeforeUnmount(() => clearInterval(timer));
	const waitSeconds = computed(() => Math.max(0, Math.ceil((waitUntil.value - now.value) / 1000)));

	const weak = computed(() => next.value.length > 0 && [...next.value].length < MASTER_PASSWORD_RECOMMENDED);
	const mismatch = computed(() => repeat.value.length > 0 && repeat.value !== next.value);
	const same = computed(() => next.value.length > 0 && next.value === current.value);
	const canSubmit = computed(() => current.value && next.value && repeat.value === next.value && !same.value && !busy.value && waitSeconds.value === 0);

	async function submit(): Promise<void> {
		if (!canSubmit.value) return;
		busy.value = true;
		error.value = null;
		try {
			const result = await window.api.session.changePassword(current.value, next.value);
			if (result.ok) {
				showToast(t('security.password.changed'), 'success', 3000);
				dialog.value?.close();
				return;
			}
			error.value = result.reason;
			waitUntil.value = Date.now() + (result.retryAfterMs ?? 0);
			current.value = '';
		} catch (err) {
			error.value = t('auth.failed', { message: (err as Error).message });
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t('security.password.title')" :close-label="t('security.cancel')" width="max-w-md" @close="emit('close')">
		<form id="change-password" class="flex flex-col gap-4" @submit.prevent="submit">
			<div>
				<PasswordInput v-model="current" :label="t('security.password.current')" autocomplete="current-password" autofocus compact :invalid="error === 'wrongPassword'" />
				<p v-if="waitSeconds > 0" class="mt-1.5 text-xs text-rose-600">{{ t('auth.tooManyAttempts', { s: waitSeconds }) }}</p>
				<p v-else-if="error === 'wrongPassword'" class="mt-1.5 text-xs text-rose-600">{{ t('auth.wrongPassword') }}</p>
			</div>
			<div>
				<PasswordInput v-model="next" :label="t('security.password.new')" autocomplete="new-password" compact />
				<PasswordStrength :password="next" />
				<p v-if="same" class="mt-1.5 text-xs text-rose-600">{{ t('security.password.same') }}</p>
				<p v-else-if="weak" class="mt-1.5 text-xs text-rose-600">{{ t('auth.weakWarning') }}</p>
			</div>
			<div>
				<PasswordInput v-model="repeat" :label="t('security.password.repeat')" autocomplete="new-password" compact :invalid="mismatch" />
				<p v-if="mismatch" class="mt-1.5 text-xs text-rose-600">{{ t('auth.mismatch') }}</p>
			</div>
			<p class="text-xs leading-relaxed text-zinc-500">{{ t('security.password.hint') }}</p>
			<p v-if="error && error !== 'wrongPassword' && error !== 'tooManyAttempts'" class="text-xs text-rose-600">{{ error }}</p>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('security.cancel') }}</button>
			<button type="submit" form="change-password" class="btn-primary" :disabled="!canSubmit">{{ busy ? t('security.password.saving') : t('security.password.submit') }}</button>
		</template>
	</UiDialog>
</template>
