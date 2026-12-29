<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { CircleCheck, CircleX, FolderOpen, LoaderCircle } from 'lucide-vue-next';
	import type { BackupEvent } from '../../../shared/backup';
	import { formatBytes } from '../../format';
	import { formatElapsed } from './useBackupJob';
	import { platformText } from '../../keys';

	/** Progress of a running job, then how it ended. */
	const props = defineProps<{ progress: Extract<BackupEvent, { type: 'progress' }> | null; end: Extract<BackupEvent, { type: 'end' }> | null; kind: 'backup' | 'restore' }>();
	const { t } = useI18n();

	/** Share done: bytes of a restored file, else objects reported done; null: unknown (indeterminate). */
	const fraction = computed<number | null>(() => {
		const p = props.progress;
		if (!p) return null;
		if (p.totalBytes) return Math.min(1, p.bytes / p.totalBytes);
		if (p.total) return Math.min(1, (p.done ?? 0) / p.total);
		return null;
	});
	const summary = computed(() => {
		const p = props.progress;
		if (!p) return '';
		const parts = [t('backup.elapsed', { time: formatElapsed(p.elapsedMs) })];
		if (p.totalBytes) parts.push(t('backup.read', { size: formatBytes(p.bytes), total: formatBytes(p.totalBytes) }));
		else if (p.bytes) parts.push(t('backup.written', { size: formatBytes(p.bytes) }));
		if (p.total) parts.push(t('backup.objects', { done: p.done ?? 0, total: p.total }));
		return parts.join(' · ');
	});
	const reveal = (): void => {
		if (props.end?.file) void window.api.backup.reveal(props.end.file);
	};
</script>

<template>
	<div class="flex flex-col gap-2">
		<template v-if="!end">
			<div class="flex items-center gap-2 text-xs text-zinc-600">
				<LoaderCircle class="size-3.5 animate-spin text-zinc-400" />
				<span>{{ summary || t('backup.running') }}</span>
			</div>
			<div class="h-1.5 overflow-hidden rounded-full bg-zinc-100">
				<div v-if="fraction !== null" class="h-full rounded-full bg-zinc-800 transition-[width] duration-300" :style="{ width: `${Math.round(fraction * 100)}%` }" />
				<div v-else class="h-full w-1/3 animate-pulse rounded-full bg-zinc-400" />
			</div>
			<p v-if="progress?.line" class="truncate font-mono text-[11px] text-zinc-500" :title="progress.line" data-selectable>{{ progress.line }}</p>
		</template>
		<template v-else>
			<div v-if="end.status === 'done'" class="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
				<CircleCheck class="size-3.5 shrink-0" />
				<span class="min-w-0 flex-1">{{ kind === 'backup' ? t('backup.doneBackup', { size: formatBytes(end.size ?? 0), time: formatElapsed(end.elapsedMs) }) : t('backup.doneRestore', { time: formatElapsed(end.elapsedMs) }) }}</span>
				<button v-if="end.file" type="button" class="inline-flex shrink-0 items-center gap-1 text-emerald-800 hover:text-emerald-950" @click="reveal"><FolderOpen class="size-3.5" /> {{ platformText('backup.reveal', 'reveal') }}</button>
			</div>
			<p v-else-if="end.status === 'cancelled'" class="text-xs text-zinc-500">{{ t('backup.cancelled') }}</p>
			<div v-else class="flex flex-col gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
				<p class="flex items-start gap-2"><CircleX class="mt-px size-3.5 shrink-0" /> {{ t('backup.failed', { time: formatElapsed(end.elapsedMs) }) }}</p>
				<pre v-if="end.error" class="font-mono text-[11px] whitespace-pre-wrap" data-selectable>{{ end.error }}</pre>
				<details v-if="end.output">
					<summary class="cursor-default text-rose-600">{{ t('backup.output') }}</summary>
					<pre class="mt-1 max-h-40 overflow-auto font-mono text-[11px] whitespace-pre-wrap text-rose-800" data-selectable>{{ end.output }}</pre>
				</details>
			</div>
		</template>
	</div>
</template>
