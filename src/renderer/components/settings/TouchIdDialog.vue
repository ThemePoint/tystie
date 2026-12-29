<script setup lang="ts">
	import { computed, onBeforeUnmount, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Fingerprint } from 'lucide-vue-next';
	import PasswordInput from '../auth/PasswordInput.vue';
	import UiDialog from '../ui/UiDialog.vue';

	/** Turning Touch ID on: the master password once more, then a fingerprint to make sure it works. */
	const emit = defineEmits<{ close: []; enabled: [] }>();
	const { t } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const password = ref<string>('');
	const busy = ref<boolean>(false);
	const error = ref<string | null>(null);
	const waitUntil = ref<number>(0);
	const now = ref<number>(Date.now());
	const timer = setInterval(() => (now.value = Date.now()), 250);
	onBeforeUnmount(() => clearInterval(timer));
	const waitSeconds = computed(() => Math.max(0, Math.ceil((waitUntil.value - now.value) / 1000)));

	async function submit(): Promise<void> {
		if (!password.value || busy.value || waitSeconds.value > 0) return;
		busy.value = true;
		error.value = null;
		try {
			const result = await window.api.session.touchId.enable(password.value, t('security.touchId.enableReason'));
			if (result.ok) {
				emit('enabled');
				dialog.value?.close();
				return;
			}
			error.value = result.reason;
			if ('retryAfterMs' in result) waitUntil.value = Date.now() + (result.retryAfterMs ?? 0);
			if (result.reason === 'wrongPassword') password.value = '';
		} catch (err) {
			error.value = t('auth.failed', { message: (err as Error).message });
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t('security.touchId.title')" :close-label="t('security.cancel')" width="max-w-md" @close="emit('close')">
		<form id="touch-id" class="flex flex-col gap-4" @submit.prevent="submit">
			<div class="flex gap-3">
				<span class="grid size-9 shrink-0 place-items-center rounded-lg bg-zinc-100 text-zinc-600"><Fingerprint class="size-4.5" /></span>
				<p class="text-xs leading-relaxed text-zinc-600">{{ t('security.touchId.explain') }}</p>
			</div>
			<div>
				<PasswordInput v-model="password" :label="t('security.password.current')" autocomplete="current-password" autofocus compact :invalid="error === 'wrongPassword'" />
				<p v-if="waitSeconds > 0" class="mt-1.5 text-xs text-rose-600">{{ t('auth.tooManyAttempts', { s: waitSeconds }) }}</p>
				<p v-else-if="error === 'wrongPassword'" class="mt-1.5 text-xs text-rose-600">{{ t('auth.wrongPassword') }}</p>
				<p v-else-if="error === 'cancelled'" class="mt-1.5 text-xs text-zinc-500">{{ t('security.touchId.cancelled') }}</p>
				<p v-else-if="error && error !== 'tooManyAttempts'" class="mt-1.5 text-xs text-rose-600">{{ error }}</p>
			</div>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('security.cancel') }}</button>
			<button type="submit" form="touch-id" class="btn-primary" :disabled="!password || busy || waitSeconds > 0">{{ busy ? t('security.touchId.waiting') : t('security.touchId.submit') }}</button>
		</template>
	</UiDialog>
</template>
