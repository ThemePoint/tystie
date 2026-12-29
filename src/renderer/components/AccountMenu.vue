<script setup lang="ts">
	import { onBeforeUnmount, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { LockKeyhole, UserRound } from 'lucide-vue-next';
	import AccountAvatar from './ui/AccountAvatar.vue';
	import { useSession } from '../composables/useSession';
	import { useView } from '../composables/useView';

	const { t } = useI18n();
	const { currentAccount, lock } = useSession();
	const { openSettings } = useView();

	const open = ref<boolean>(false);
	const root = ref<HTMLElement | null>(null);

	function onPointerDown(event: PointerEvent): void {
		if (open.value && root.value && !root.value.contains(event.target as Node)) open.value = false;
	}
	function onKeydown(event: KeyboardEvent): void {
		if (event.key === 'Escape') open.value = false;
	}
	onMounted(() => {
		window.addEventListener('pointerdown', onPointerDown);
		window.addEventListener('keydown', onKeydown);
	});
	onBeforeUnmount(() => {
		window.removeEventListener('pointerdown', onPointerDown);
		window.removeEventListener('keydown', onKeydown);
	});

	function accountSettings(): void {
		open.value = false;
		openSettings('accounts');
	}
</script>

<template>
	<div v-if="currentAccount" ref="root" class="app-no-drag relative ml-1">
		<button type="button" :title="currentAccount.name" :aria-expanded="open" class="block rounded-full hover:ring-2 hover:ring-zinc-300" @click="open = !open">
			<AccountAvatar :account="currentAccount" />
		</button>

		<div v-if="open" class="absolute top-full right-0 z-50 mt-1.5 w-60 rounded-xl border border-zinc-200 bg-white p-1.5 shadow-lg">
			<div class="flex items-center gap-2.5 px-2 py-2">
				<AccountAvatar :account="currentAccount" />
				<div class="min-w-0">
					<div class="truncate font-medium">{{ currentAccount.name }}</div>
					<div class="text-xs text-zinc-500">{{ t(`account.${currentAccount.kind}`) }}</div>
				</div>
			</div>
			<div class="my-1 border-t border-zinc-100" />
			<button type="button" class="menu-item" @click="accountSettings"><UserRound class="size-4 text-zinc-400" /> {{ t('account.settings') }}</button>
			<button type="button" class="menu-item" @click="lock"><LockKeyhole class="size-4 text-zinc-400" /> {{ t('account.lock') }}</button>
		</div>
	</div>
</template>

<style scoped>
	@reference '../style.css';

	.menu-item {
		@apply flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left hover:bg-zinc-100;
	}
</style>
