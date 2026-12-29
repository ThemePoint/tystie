<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { CircleAlert, GitCommitHorizontal } from 'lucide-vue-next';
	import type { HeldTransaction } from '../../../shared/transactions';
	import { commitHeld, rollbackHeld } from '../../composables/useHeldTransactions';

	/** The console's open transaction: what it changed, commit or roll back (see main/drivers/transactions). */
	const props = defineProps<{ transaction: HeldTransaction; busy?: boolean }>();
	const { t, locale } = useI18n();
	const ending = ref<boolean>(false);
	const since = computed(() => new Date(props.transaction.startedAt).toLocaleTimeString(locale.value, { hour: '2-digit', minute: '2-digit' }));
	const changed = computed(() => t('writeSafety.tx.changed', { n: props.transaction.changed.toLocaleString(locale.value) }, props.transaction.changed));

	async function end(how: 'commit' | 'rollback'): Promise<void> {
		if (ending.value) return;
		ending.value = true;
		try {
			await (how === 'commit' ? commitHeld(props.transaction.key) : rollbackHeld(props.transaction.key));
		} finally {
			ending.value = false;
		}
	}
</script>

<template>
	<div class="flex h-9 shrink-0 items-center gap-2 border-t border-amber-200 bg-amber-50 px-3 text-xs text-amber-900" role="status">
		<CircleAlert v-if="transaction.failed" class="size-3.5 shrink-0 text-rose-600" />
		<GitCommitHorizontal v-else class="size-3.5 shrink-0 text-amber-700" />
		<span class="font-medium">{{ t('writeSafety.tx.open') }}</span>
		<span v-if="transaction.failed" class="min-w-0 truncate text-rose-700">{{ t('writeSafety.tx.failed') }}</span>
		<span v-else class="min-w-0 truncate text-amber-800">{{ changed }} · {{ t('writeSafety.tx.statements', { n: transaction.statements }, transaction.statements) }} · {{ t('writeSafety.tx.since', { time: since }) }}</span>
		<span class="ml-auto" />
		<button type="button" class="h-6 rounded-md border border-amber-300 bg-white px-2 font-medium text-zinc-800 hover:bg-amber-100 disabled:opacity-50" :disabled="ending || busy" @click="end('rollback')">{{
			t('writeSafety.tx.rollback')
		}}</button>
		<button type="button" class="h-6 rounded-md bg-zinc-900 px-2 font-medium text-white hover:bg-zinc-800 disabled:opacity-50" :disabled="ending || busy || transaction.failed" @click="end('commit')">{{ t('writeSafety.tx.commit') }}</button>
	</div>
</template>
