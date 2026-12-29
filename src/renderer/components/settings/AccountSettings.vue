<script setup lang="ts">
	import { computed, nextTick, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check, Pencil, ShieldCheck, Trash2, X } from 'lucide-vue-next';
	import DeleteAccountDialog from './DeleteAccountDialog.vue';
	import { showToast } from '../../composables/useToast';
	import AccountAvatar from '../ui/AccountAvatar.vue';
	import SecuritySettings from './SecuritySettings.vue';
	import { useSession } from '../../composables/useSession';

	const { t } = useI18n();
	const { state, renameAccount } = useSession();
	const accounts = computed(() => state.value?.accounts ?? []);

	// Renaming the open account in place: Enter or Save stores the name, Escape or Cancel keeps the old one.
	const renaming = ref<boolean>(false);
	const draft = ref<string>('');
	const input = ref<HTMLInputElement | null>(null);
	async function startRename(name: string): Promise<void> {
		draft.value = name;
		renaming.value = true;
		await nextTick();
		input.value?.select();
	}
	async function saveRename(): Promise<void> {
		if (!renaming.value) return;
		const name = draft.value.trim();
		const current = accounts.value.find(a => a.id === state.value?.unlockedAccountId)?.name;
		renaming.value = false;
		if (!name || name === current) return;
		try {
			await renameAccount(name);
		} catch (err) {
			showToast(t('auth.failed', { message: (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') }), 'error', 4000);
		}
	}

	const deleting = ref<boolean>(false);
</script>

<template>
	<div class="flex flex-col gap-4">
		<div class="rounded-xl border border-zinc-200">
			<ul class="divide-y divide-zinc-100">
				<li v-for="account in accounts" :key="account.id" class="flex items-center gap-3 px-4 py-3">
					<AccountAvatar :account="account" />
					<div class="min-w-0 flex-1">
						<input
							v-if="renaming && account.id === state?.unlockedAccountId"
							ref="input"
							v-model="draft"
							maxlength="100"
							class="-mx-1.5 h-7 w-full max-w-64 rounded-md border border-zinc-300 bg-white px-1.5 font-medium outline-none focus:border-zinc-500"
							:aria-label="t('settings.accounts.rename')"
							@keydown.enter.prevent="saveRename"
							@keydown.esc.prevent="renaming = false"
						/>
						<div v-else class="truncate font-medium">{{ account.name }}</div>
						<div class="text-xs text-zinc-500"
							>{{ t(`account.${account.kind}`) }}<template v-if="account.kind === 'remote'"> · {{ account.email }}</template></div
						>
					</div>
					<template v-if="account.id === state?.unlockedAccountId">
						<span class="rounded-md border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">{{ t('account.current') }}</span>
						<template v-if="renaming">
							<button type="button" class="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900" @click="renaming = false"
								><X class="size-3.5" />{{ t('security.cancel') }}</button
							>
							<button type="button" class="inline-flex h-7 items-center gap-1.5 rounded-md bg-zinc-900 px-2 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-40" :disabled="!draft.trim()" @click="saveRename"
								><Check class="size-3.5" />{{ t('settings.accounts.save') }}</button
							>
						</template>
						<template v-else>
							<button type="button" class="grid size-7 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" :title="t('settings.accounts.rename')" @click="startRename(account.name)"
								><Pencil class="size-3.5"
							/></button>
							<button type="button" class="grid size-7 place-items-center rounded-md text-zinc-500 hover:bg-rose-50 hover:text-rose-600" :title="t('settings.accounts.delete.title')" @click="deleting = true"
								><Trash2 class="size-3.5"
							/></button>
						</template>
					</template>
				</li>
			</ul>
		</div>

		<p class="-mt-2 text-xs text-zinc-400">{{ t('settings.accounts.otherHint') }}</p>

		<h3 class="mt-2 text-[13px] font-medium text-zinc-900">{{ t('security.title') }}</h3>
		<SecuritySettings />

		<div class="flex gap-2.5 rounded-xl border border-zinc-200 px-4 py-3 text-xs leading-relaxed text-zinc-600">
			<ShieldCheck class="mt-px size-4 shrink-0 text-emerald-600" />
			{{ t('settings.accounts.encryption') }}
		</div>
		<DeleteAccountDialog v-if="deleting" @close="deleting = false" />
	</div>
</template>
