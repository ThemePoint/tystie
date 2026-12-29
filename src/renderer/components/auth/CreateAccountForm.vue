<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft, TriangleAlert } from 'lucide-vue-next';
	import PasswordInput from './PasswordInput.vue';
	import PasswordStrength from './PasswordStrength.vue';
	import { MASTER_PASSWORD_RECOMMENDED } from '../../../shared/ipc';
	import { useSession } from '../../composables/useSession';

	const { t } = useI18n();
	const { state, createLocalAccount, cancelNewAccount } = useSession();
	/** Another account next to existing ones: no setup counter, a way back to unlocking. */
	const another = computed(() => (state.value?.accounts.length ?? 0) > 0);

	const name = ref<string>('');
	const password = ref<string>('');
	const confirm = ref<string>('');
	const busy = ref<boolean>(false);
	const error = ref<string | null>(null);

	const weak = computed(() => password.value.length > 0 && [...password.value].length < MASTER_PASSWORD_RECOMMENDED);
	const mismatch = computed(() => confirm.value.length > 0 && confirm.value !== password.value);
	const canSubmit = computed(() => name.value.trim() && password.value.length > 0 && confirm.value === password.value && !busy.value);

	async function submit(): Promise<void> {
		if (!canSubmit.value) return;
		busy.value = true;
		error.value = null;
		try {
			await createLocalAccount(name.value.trim(), password.value);
		} catch (err) {
			error.value = t('auth.failed', { message: (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') });
		} finally {
			busy.value = false;
			password.value = '';
			confirm.value = '';
		}
	}
</script>

<template>
	<form class="flex flex-col gap-5" @submit.prevent="submit">
		<div class="mb-1">
			<button v-if="another" type="button" class="mb-2 inline-flex items-center gap-1 text-xs font-medium text-zinc-400 hover:text-zinc-700" @click="cancelNewAccount"><ArrowLeft class="size-3.5" />{{ t('auth.backToUnlock') }}</button>
			<p v-else class="mb-2 text-xs font-medium text-zinc-400">{{ t('auth.step', { n: 1, total: 2 }) }}</p>
			<h1 class="text-2xl font-semibold tracking-tight">{{ t(another ? 'auth.createAnotherTitle' : 'auth.createTitle') }}</h1>
			<p class="mt-1 text-zinc-500">{{ t('auth.createSubtitle') }}</p>
		</div>

		<label class="block">
			<span class="mb-1.5 block text-xs font-medium text-zinc-600">{{ t('auth.name') }}</span>
			<input v-model="name" maxlength="100" :placeholder="t('auth.namePlaceholder')" class="h-10 w-full rounded-lg border border-zinc-200 bg-white px-3 outline-none placeholder:text-zinc-400 focus:border-zinc-500" autofocus />
		</label>

		<div>
			<PasswordInput v-model="password" :label="t('auth.password')" autocomplete="new-password" />
			<PasswordStrength :password="password" />
			<p v-if="weak" class="mt-1.5 text-xs text-rose-600">{{ t('auth.weakWarning') }}</p>
		</div>

		<div>
			<PasswordInput v-model="confirm" :label="t('auth.confirm')" autocomplete="new-password" :invalid="mismatch" />
			<p v-if="mismatch" class="mt-1.5 text-xs text-rose-600">{{ t('auth.mismatch') }}</p>
		</div>

		<div class="flex gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900">
			<TriangleAlert class="mt-px size-4 shrink-0 text-amber-600" />
			<div>
				<div class="font-semibold">{{ t('auth.warningTitle') }}</div>
				<div class="mt-0.5 leading-relaxed">{{ t('auth.warning') }}</div>
			</div>
		</div>

		<p v-if="error" class="text-xs text-rose-600">{{ error }}</p>

		<button type="submit" class="mt-1 h-10 rounded-lg bg-zinc-900 font-medium text-white hover:bg-zinc-800 disabled:opacity-40" :disabled="!canSubmit">
			{{ busy ? t('auth.creating') : t('auth.next') }}
		</button>
	</form>
</template>
