<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check, Copy, FolderOpen } from 'lucide-vue-next';
	import type { LogEntry, LogLevel } from '../../../shared/ipc';
	import { useLogs } from '../../composables/useLogs';
	import { useExplorer } from '../../composables/useExplorer';
	import { asText, clockTime } from './attempts';

	const { t, te } = useI18n();
	const { entries, openFile } = useLogs();
	const { connections } = useExplorer();

	type Filter = 'all' | 'warn' | 'error';
	const FILTERS: Filter[] = ['all', 'warn', 'error'];
	const filter = ref<Filter>('all');
	const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
	const visible = computed(() => {
		const list = filter.value === 'all' ? entries.value : entries.value.filter(e => RANK[e.level] >= RANK[filter.value as LogLevel]);
		return [...list].reverse().slice(0, 500);
	});
	const nameOf = (e: LogEntry): string | undefined => (e.connectionId ? connections.value.find(c => c.id === e.connectionId)?.name : undefined);
	/** Where an entry comes from: its connection, a named part of the app, or the window. */
	const areaOf = (e: LogEntry): string => {
		if (e.connectionId) return nameOf(e) ?? t('logs.area.connection');
		if (e.area) return te(`logs.area.${e.area}`) ? t(`logs.area.${e.area}`) : e.area;
		return t(e.source === 'renderer' ? 'logs.area.renderer' : 'logs.area.app');
	};
	const DOT: Partial<Record<LogLevel, string>> = { warn: 'bg-amber-500', error: 'bg-danger' };

	const copied = ref<boolean>(false);
	async function copyAll(): Promise<void> {
		await navigator.clipboard.writeText(asText([...visible.value].reverse()));
		copied.value = true;
		setTimeout(() => (copied.value = false), 1500);
	}
</script>

<template>
	<div class="flex flex-col gap-3">
		<div class="flex items-center gap-2">
			<div class="flex h-7 items-center gap-0.5 rounded-lg bg-zinc-100 p-0.5 text-xs">
				<button v-for="f in FILTERS" :key="f" type="button" class="h-full rounded-md px-2.5 font-medium transition-colors" :class="filter === f ? 'bg-white text-zinc-900 shadow-xs' : 'text-zinc-500 hover:text-zinc-800'" @click="filter = f">
					{{ t(`logs.filter.${f}`) }}
				</button>
			</div>
			<span class="ml-auto" />
			<button type="button" class="log-action" :disabled="visible.length === 0" @click="copyAll"> <component :is="copied ? Check : Copy" class="size-3.5" /> {{ copied ? t('logs.copied') : t('logs.copy') }} </button>
			<button type="button" class="log-action" @click="openFile"><FolderOpen class="size-3.5" /> {{ t('logs.openFile') }}</button>
		</div>

		<p v-if="visible.length === 0" class="rounded-xl border border-dashed border-zinc-200 px-4 py-8 text-center text-zinc-400">{{ t('logs.empty') }}</p>
		<ul v-else class="divide-y divide-zinc-100 rounded-xl border border-zinc-200" data-selectable>
			<li v-for="entry in visible" :key="entry.id" class="grid grid-cols-[64px_8px_6.5rem_1fr] items-start gap-x-3 px-4 py-2 leading-5">
				<span class="font-mono text-xs leading-5 text-zinc-400 tabular-nums">{{ clockTime(entry.time) }}</span>
				<span class="mt-1.5 size-1.5 rounded-full" :class="DOT[entry.level] ?? 'bg-zinc-300'" />
				<span class="min-w-0 truncate text-xs leading-5 text-zinc-500" :title="areaOf(entry)">{{ areaOf(entry) }}</span>
				<span class="min-w-0 break-words text-zinc-700">{{ entry.text }}</span>
			</li>
		</ul>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.log-action {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40;
	}
</style>
