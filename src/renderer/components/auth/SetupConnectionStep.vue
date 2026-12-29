<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Import, Plus } from 'lucide-vue-next';
	import { useSession, type SetupNext } from '../../composables/useSession';

	const { t } = useI18n();
	const { finishSetup } = useSession();

	const options = [
		{ next: 'connection', icon: Plus, title: 'auth.setup.newConnection', body: 'auth.setup.newConnectionBody' },
		{ next: 'import', icon: Import, title: 'auth.setup.import', body: 'auth.setup.importBody' },
	] as const satisfies readonly { next: SetupNext; [key: string]: unknown }[];
</script>

<template>
	<div class="flex flex-col gap-5">
		<div class="mb-1">
			<p class="mb-2 text-xs font-medium text-zinc-400">{{ t('auth.step', { n: 2, total: 2 }) }}</p>
			<h1 class="text-2xl font-semibold tracking-tight">{{ t('auth.setup.title') }}</h1>
			<p class="mt-1 text-zinc-500">{{ t('auth.setup.subtitle') }}</p>
		</div>

		<div class="flex flex-col gap-2.5">
			<button v-for="option in options" :key="option.next" type="button" class="group flex items-center gap-3.5 rounded-xl border border-zinc-200 px-4 py-3.5 text-left hover:border-zinc-400 hover:bg-zinc-50" @click="finishSetup(option.next)">
				<span class="grid size-9 shrink-0 place-items-center rounded-lg border border-zinc-200 bg-zinc-50 text-zinc-600"><component :is="option.icon" class="size-4" /></span>
				<span class="min-w-0 flex-1">
					<span class="block font-medium">{{ t(option.title) }}</span>
					<span class="mt-0.5 block text-xs text-zinc-500">{{ t(option.body) }}</span>
				</span>
				<ChevronRight class="size-4 shrink-0 text-zinc-300 group-hover:text-zinc-500" />
			</button>
		</div>

		<button type="button" class="self-center text-xs font-medium text-zinc-500 hover:text-zinc-800" @click="finishSetup()">{{ t('auth.setup.skip') }}</button>
	</div>
</template>
