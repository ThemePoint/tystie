<script setup lang="ts">
	import { computed, onBeforeUnmount, ref, watch } from 'vue';
	import { ArrowLeftRight, ChevronRight, Fingerprint, UserPlus } from 'lucide-vue-next';
	import { useI18n } from 'vue-i18n';
	import PasswordInput from './PasswordInput.vue';
	import AccountAvatar from '../ui/AccountAvatar.vue';
	import { useSession } from '../../composables/useSession';

	const { t } = useI18n();
	const { state, unlock, unlockWithTouchId, startNewAccount } = useSession();

	const accounts = computed(() => state.value?.accounts ?? []);
	const accountId = ref<string>(state.value?.lastAccountId && accounts.value.some(a => a.id === state.value?.lastAccountId) ? state.value.lastAccountId : (accounts.value[0]?.id ?? ''));
	const account = computed(() => accounts.value.find(a => a.id === accountId.value));
	/** The account list replaces the password field while choosing; scales to any number of accounts. */
	const picking = ref<boolean>(false);
	function pick(id: string): void {
		accountId.value = id;
		picking.value = false;
		error.value = null;
		waitUntil.value = 0;
	}

	const password = ref<string>('');
	const busy = ref<boolean>(false);
	const error = ref<string | null>(null);
	const waitUntil = ref<number>(0);
	const now = ref<number>(Date.now());
	const timer = setInterval(() => (now.value = Date.now()), 250);
	onBeforeUnmount(() => clearInterval(timer));

	const waitSeconds = computed(() => Math.max(0, Math.ceil((waitUntil.value - now.value) / 1000)));

	// Touch ID: offered when this account turned it on; the prompt opens once by itself per account.
	const touchId = ref<boolean>(false);
	const touchIdBusy = ref<boolean>(false);
	const prompted = new Set<string>();
	async function useTouchId(): Promise<void> {
		if (touchIdBusy.value || !accountId.value) return;
		touchIdBusy.value = true;
		error.value = null;
		try {
			const result = await unlockWithTouchId(accountId.value, t('security.touchId.reason'));
			// Gone (key no longer fits, sensor off): only the password is left.
			if (!result.ok && result.reason === 'unavailable') touchId.value = false;
		} catch (err) {
			error.value = t('auth.failed', { message: (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') });
		} finally {
			touchIdBusy.value = false;
		}
	}
	watch(
		accountId,
		async id => {
			touchId.value = false;
			if (!id) return;
			const status = await window.api.session.touchId.status(id).catch(() => null);
			if (id !== accountId.value) return;
			touchId.value = !!status?.enabled;
			if (touchId.value && !prompted.has(id) && document.hasFocus()) {
				prompted.add(id);
				void useTouchId();
			}
		},
		{ immediate: true },
	);

	async function submit(): Promise<void> {
		if (!password.value || busy.value || waitSeconds.value > 0) return;
		busy.value = true;
		error.value = null;
		try {
			const result = await unlock(accountId.value, password.value);
			if (!result.ok) {
				error.value = result.reason;
				waitUntil.value = Date.now() + (result.retryAfterMs ?? 0);
			}
		} catch (err) {
			error.value = t('auth.failed', { message: (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') });
		} finally {
			busy.value = false;
			password.value = '';
		}
	}
</script>

<template>
	<form class="flex flex-col gap-5" @submit.prevent="submit">
		<div v-if="picking" class="text-center">
			<h1 class="text-2xl font-semibold tracking-tight">{{ t('auth.chooseAccount') }}</h1>
		</div>
		<div v-else class="flex flex-col items-center text-center">
			<AccountAvatar v-if="account" :account="account" size="lg" />
			<h1 class="mt-4 text-2xl font-semibold tracking-tight">{{ t('auth.unlockTitle', { name: account?.name ?? '' }) }}</h1>
			<p class="mt-1 text-zinc-500">{{ t('auth.unlockSubtitle') }}</p>
		</div>

		<div v-if="picking" class="flex flex-col">
			<ul class="max-h-72 overflow-y-auto rounded-lg border border-zinc-200">
				<li v-for="a in accounts" :key="a.id" class="border-b border-zinc-100 last:border-0">
					<button type="button" class="flex h-12 w-full items-center gap-3 px-3 text-left hover:bg-zinc-50" :class="{ 'bg-zinc-50': a.id === accountId }" @click="pick(a.id)">
						<AccountAvatar :account="a" />
						<span class="min-w-0 flex-1 truncate font-medium">{{ a.name }}</span>
						<span v-if="a.id === accountId" class="text-xs text-zinc-400">{{ t('auth.selected') }}</span>
						<ChevronRight v-else class="size-4 text-zinc-300" />
					</button>
				</li>
			</ul>
			<button type="button" class="mt-2 flex h-9 items-center gap-2 rounded-lg px-3 text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900" @click="startNewAccount"><UserPlus class="size-4" />{{ t('auth.newAccount') }}</button>
			<button type="button" class="mt-1 h-9 rounded-lg text-xs text-zinc-500 hover:text-zinc-900" @click="picking = false">{{ t('auth.backToUnlock') }}</button>
		</div>

		<template v-else>
			<div>
				<PasswordInput :key="accountId" v-model="password" :label="t('auth.password')" autocomplete="current-password" autofocus :invalid="error === 'wrongPassword'" />
				<p v-if="waitSeconds > 0" class="mt-1.5 text-xs text-rose-600">{{ t('auth.tooManyAttempts', { s: waitSeconds }) }}</p>
				<p v-else-if="error === 'wrongPassword'" class="mt-1.5 text-xs text-rose-600">{{ t('auth.wrongPassword') }}</p>
				<p v-else-if="error && error !== 'tooManyAttempts'" class="mt-1.5 text-xs text-rose-600">{{ error }}</p>
			</div>

			<button type="submit" class="h-10 rounded-lg bg-zinc-900 font-medium text-white hover:bg-zinc-800 disabled:opacity-40" :disabled="!password || busy || waitSeconds > 0">
				{{ busy ? t('auth.unlocking') : t('auth.unlock') }}
			</button>
			<button
				v-if="touchId"
				type="button"
				class="-mt-2 flex h-10 items-center justify-center gap-2 rounded-lg border border-zinc-200 bg-white font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
				:disabled="touchIdBusy"
				@click="useTouchId"
			>
				<Fingerprint class="size-4" />{{ t('security.touchId.unlock') }}
			</button>
			<button v-if="accounts.length > 1" type="button" class="mx-auto inline-flex items-center gap-1.5 text-xs font-medium text-zinc-500 hover:text-zinc-900" @click="picking = true"
				><ArrowLeftRight class="size-3.5" />{{ t('auth.switchAccount') }}</button
			>
			<button v-else type="button" class="mx-auto inline-flex items-center gap-1.5 text-xs font-medium text-zinc-500 hover:text-zinc-900" @click="startNewAccount"><UserPlus class="size-3.5" />{{ t('auth.newAccount') }}</button>
		</template>
	</form>
</template>
