<script setup lang="ts">
	import { copyToClipboard } from '../../composables/useClipboard';
	import { computed, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { BookPlus, ClipboardCopy, CornerDownLeft, Search, Trash2, X } from 'lucide-vue-next';
	import type { HistoryEntry } from '../../../shared/ipc';
	import { useConfirm } from '../../composables/useConfirm';
	import { formatCount } from '../../format';

	/** Statements run on this connection, newest first; a click puts one into the editor. */
	const props = defineProps<{ connectionId: string; refreshKey: number }>();
	/** `bookmark`: add a statement to the Query Book. */
	const emit = defineEmits<{ insert: [sql: string]; bookmark: [sql: string]; close: [] }>();
	const { t, locale } = useI18n();
	const { confirm } = useConfirm();
	const entries = ref<HistoryEntry[]>([]);
	const search = ref<string>('');

	const load = async (): Promise<void> => void (entries.value = await window.api.history.list(props.connectionId));
	onMounted(load);
	watch(() => [props.connectionId, props.refreshKey], load);

	const shown = computed(() => {
		const q = search.value.trim().toLowerCase();
		return q ? entries.value.filter(e => e.sql.toLowerCase().includes(q)) : entries.value;
	});
	const when = (iso: string): string => {
		const date = new Date(iso);
		const today = new Date().toDateString() === date.toDateString();
		return date.toLocaleString(locale.value, today ? { hour: '2-digit', minute: '2-digit' } : { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
	};
	const copy = (sql: string): Promise<boolean> => copyToClipboard(sql);
	async function clear(): Promise<void> {
		const ok = await confirm({ title: t('history.clearTitle'), message: t('history.clearMessage'), confirmLabel: t('history.clear'), cancelLabel: t('history.cancel'), destructive: true });
		if (!ok) return;
		await window.api.history.clear(props.connectionId);
		entries.value = [];
	}
</script>

<template>
	<aside class="flex h-full w-[22rem] shrink-0 flex-col border-l border-zinc-200 bg-white">
		<header class="flex h-10 shrink-0 items-center gap-1 border-b border-zinc-200 pr-1.5 pl-4">
			<span class="text-xs font-medium text-zinc-700">{{ t('history.title') }}</span>
			<span class="text-xs text-zinc-400 tabular-nums">{{ entries.length }}</span>
			<span class="ml-auto" />
			<button type="button" class="tool" :disabled="!entries.length" :title="t('history.clear')" @click="clear"><Trash2 class="size-4" /></button>
			<button type="button" class="tool" :title="t('history.close')" @click="emit('close')"><X class="size-4" /></button>
		</header>
		<label class="flex h-9 shrink-0 items-center gap-2 border-b border-zinc-100 px-4">
			<Search class="size-3.5 text-zinc-400" />
			<input v-model="search" class="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-zinc-400" :placeholder="t('history.search')" />
		</label>
		<p v-if="!shown.length" class="px-4 py-3 text-xs text-zinc-400">{{ entries.length ? t('history.noMatch') : t('history.empty') }}</p>
		<ul class="min-h-0 flex-1 overflow-y-auto">
			<li v-for="entry in shown" :key="entry.id" class="group relative border-b border-zinc-900/[0.06]">
				<button type="button" class="block w-full px-4 py-2.5 text-left hover:bg-zinc-50" :title="t('history.insert')" @click="emit('insert', entry.sql)">
					<span class="mb-1 flex items-center gap-1.5 text-[11px] text-zinc-400 tabular-nums">
						<span class="size-1.5 rounded-full" :class="entry.failed ? 'bg-rose-500' : 'bg-emerald-500'" />
						{{ when(entry.at) }}
						<span class="text-zinc-300">·</span>{{ entry.durationMs }} ms
						<template v-if="entry.rows !== undefined"><span class="text-zinc-300">·</span>{{ t('history.rows', { n: formatCount(entry.rows) }, entry.rows) }}</template>
					</span>
					<span class="line-clamp-3 font-mono text-xs break-all whitespace-pre-wrap text-zinc-700">{{ entry.sql }}</span>
				</button>
				<span class="absolute top-2 right-2 hidden gap-0.5 group-hover:flex">
					<button type="button" class="tool bg-white" :title="t('history.copy')" @click="copy(entry.sql)"><ClipboardCopy class="size-3.5" /></button>
					<button type="button" class="tool bg-white" :title="t('queryBook.add')" @click="emit('bookmark', entry.sql)"><BookPlus class="size-3.5" /></button>
					<button type="button" class="tool bg-white" :title="t('history.insert')" @click="emit('insert', entry.sql)"><CornerDownLeft class="size-3.5" /></button>
				</span>
			</li>
		</ul>
	</aside>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
</style>
