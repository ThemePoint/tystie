<script setup lang="ts">
	import { isProtected } from '../../composables/useEnvironments';
	import { useEscapeClose } from '../../composables/useEscapeClose';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Play, Trash2, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { QueueScheduler, SchedulerRequest } from '../../../shared/bullmq';
	import { useConfirm } from '../../composables/useConfirm';
	import { useExplorer } from '../../composables/useExplorer';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiCodeView from '../ui/UiCodeView.vue';
	import { useQueueFormat } from './queueFormat';

	/**
	 * A queue's job schedulers (crons and repeating jobs): when each runs next and what job it makes;
	 * one can be run once now (a job from its template) or removed.
	 */
	/** `pick`: a scheduler to choose (from the explorer). */
	const props = defineProps<{ connection: Connection; schema: string; table: string; pick?: { id: string } | null }>();
	/** `changed`: a scheduler was run or removed, the counts are stale. */
	const emit = defineEmits<{ changed: [] }>();

	const { t } = useI18n();
	const { confirm } = useConfirm();
	const { refresh: refreshExplorer } = useExplorer();
	const { ago, absolute, duration } = useQueueFormat();

	const schedulers = ref<QueueScheduler[]>([]);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	const selectedId = ref<string | null>(null);
	const selected = computed(() => schedulers.value.find(s => s.id === selectedId.value) ?? null);
	const writable = computed(() => !props.connection.readOnly);

	async function send(request: SchedulerRequest): Promise<string | undefined> {
		loading.value = true;
		try {
			const result = await window.api.connections.queueSchedulers(props.connection.id, props.schema, props.table, request);
			schedulers.value = result.schedulers;
			error.value = '';
			return result.jobId;
		} finally {
			loading.value = false;
		}
	}
	async function load(): Promise<void> {
		try {
			await send({ op: 'list' });
		} catch (err) {
			error.value = cleanError(err);
		}
	}
	defineExpose({ refresh: load });
	watch(
		() => [props.connection.id, props.schema, props.table],
		() => {
			selectedId.value = null;
			void load();
		},
		{ immediate: true },
	);

	watch(
		() => props.pick,
		picked => {
			if (picked) selectedId.value = picked.id;
		},
		{ immediate: true },
	);
	const panel = ref<HTMLElement | null>(null);
	const listArea = ref<HTMLElement | null>(null);
	const panelSize = useSidePanel('queueScheduler', listArea);
	useEscapeClose(panel, () => (selectedId.value = null));
	const choose = (s: QueueScheduler): void => void (selectedId.value = selectedId.value === s.id ? null : s.id);

	async function runNow(s: QueueScheduler): Promise<void> {
		try {
			const jobId = await send({ op: 'runNow', id: s.id });
			showToast(t('queue.schedulers.ran', { id: s.id, job: jobId ?? '' }));
			emit('changed');
		} catch (err) {
			showToast(cleanError(err), 'error', 5000);
		}
	}
	async function remove(s: QueueScheduler): Promise<void> {
		const ok = await confirm({
			title: t('queue.schedulers.removeTitle', { id: s.id }),
			message: [t('queue.schedulers.removeMessage'), isProtected(props.connection) ? t('activity.production') : ''].filter(Boolean).join(' '),
			confirmLabel: t('queue.schedulers.remove'),
			cancelLabel: t('queue.cancel'),
			destructive: true,
		});
		if (!ok) return;
		try {
			await send({ op: 'remove', id: s.id });
			if (selectedId.value === s.id) selectedId.value = null;
			showToast(t('queue.schedulers.removed', { id: s.id }));
			emit('changed');
			// The explorer lists the schedulers too.
			void refreshExplorer(props.connection.id);
		} catch (err) {
			showToast(cleanError(err), 'error', 5000);
		}
	}

	/** The schedule in one line: the cron pattern, or `every 15 min`. */
	const schedule = (s: QueueScheduler): string => s.pattern ?? (s.every ? t('queue.schedulers.every', { time: duration(s.every) }) : '–');
	const runs = (s: QueueScheduler): string => (s.iterations === null ? '' : s.limit ? `${s.iterations} / ${s.limit}` : String(s.iterations));

	const facts = computed(() => {
		const s = selected.value;
		if (!s) return [];
		const rows: { label: string; value: string; hint?: string; mono?: boolean }[] = [{ label: t('queue.schedulers.schedule'), value: schedule(s), mono: !!s.pattern }];
		if (s.tz) rows.push({ label: t('queue.schedulers.tz'), value: s.tz });
		if (s.next) rows.push({ label: t('queue.schedulers.next'), value: absolute(s.next), hint: ago(s.next) });
		if (s.iterations !== null) rows.push({ label: t('queue.schedulers.runs'), value: runs(s) });
		if (s.startDate) rows.push({ label: t('queue.schedulers.start'), value: absolute(s.startDate) });
		if (s.endDate) rows.push({ label: t('queue.schedulers.end'), value: absolute(s.endDate) });
		return rows;
	});
	const sections = computed(() =>
		selected.value
			? [
					{ key: 'data', title: t('queue.dashboard.data'), text: selected.value.data ?? '' },
					{ key: 'opts', title: t('queue.dashboard.options'), text: selected.value.opts ?? '' },
				].filter(x => x.text)
			: [],
	);
</script>

<template>
	<div ref="listArea" class="relative flex min-h-0 flex-1">
		<div class="flex min-w-0 flex-1 flex-col">
			<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
			<div class="min-h-0 flex-1 overflow-y-auto">
				<table class="w-full table-fixed text-xs">
					<thead class="sticky top-0 z-10 bg-white text-left text-[11px] text-zinc-500">
						<tr class="[&>th]:border-b [&>th]:border-zinc-200 [&>th]:px-3 [&>th]:py-1.5 [&>th]:font-medium">
							<th class="w-48">{{ t('queue.schedulers.id') }}</th>
							<th class="w-40">{{ t('queue.schedulers.job') }}</th>
							<th class="w-44">{{ t('queue.schedulers.schedule') }}</th>
							<th>{{ t('queue.dashboard.data') }}</th>
							<th class="w-24 text-right">{{ t('queue.schedulers.runs') }}</th>
							<th class="w-32 text-right">{{ t('queue.schedulers.next') }}</th>
						</tr>
					</thead>
					<tbody>
						<tr v-for="s in schedulers" :key="s.id" class="h-8 cursor-default border-b border-zinc-100 [&>td]:px-3" :class="s.id === selectedId ? 'bg-zinc-100' : 'hover:bg-zinc-50'" :aria-selected="s.id === selectedId" @click="choose(s)">
							<td class="truncate font-medium text-zinc-900">{{ s.id }}</td>
							<td class="truncate text-zinc-600">{{ s.name }}</td>
							<td class="truncate">
								<span :class="s.pattern ? 'font-mono text-[11px] text-zinc-700' : 'text-zinc-600'">{{ schedule(s) }}</span>
								<span v-if="s.tz" class="ml-1.5 text-[11px] text-zinc-400">{{ s.tz }}</span>
							</td>
							<td class="truncate font-mono text-[11px] text-zinc-500">{{ s.data?.replace(/\s*\n\s*/g, ' ') }}</td>
							<td class="text-right text-zinc-500 tabular-nums">{{ runs(s) }}</td>
							<td class="text-right text-zinc-500" :title="absolute(s.next)">{{ ago(s.next) }}</td>
						</tr>
						<tr v-if="!schedulers.length && !loading && !error">
							<td colspan="6" class="py-10 text-center text-zinc-400">{{ t('queue.schedulers.none') }}</td>
						</tr>
					</tbody>
				</table>
			</div>
		</div>

		<aside v-if="selected" ref="panel" class="side-panel" :style="{ width: `${panelSize.width.value}px` }">
			<div class="panel-edge" role="separator" aria-orientation="vertical" :title="t('queue.dashboard.resize')" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
			<header class="flex shrink-0 items-start gap-2 border-b border-zinc-200 px-4 py-3">
				<div class="min-w-0 flex-1">
					<h2 class="truncate text-[13px] font-semibold text-zinc-900">{{ selected.id }}</h2>
					<p class="mt-0.5 truncate text-xs text-zinc-500">{{ t('queue.schedulers.makes', { name: selected.name }) }}</p>
				</div>
				<button type="button" class="grid size-6 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" :title="t('queue.dashboard.close')" @click="selectedId = null"><X class="size-3.5" /></button>
			</header>
			<div v-if="writable" class="flex shrink-0 gap-1.5 border-b border-zinc-200 px-4 py-2">
				<button type="button" class="action" :disabled="loading" :title="t('queue.schedulers.runNowHint')" @click="runNow(selected)"><Play class="size-3.5" />{{ t('queue.schedulers.runNow') }}</button>
				<button type="button" class="action danger ml-auto" :disabled="loading" @click="remove(selected)"><Trash2 class="size-3.5" />{{ t('queue.schedulers.remove') }}</button>
			</div>
			<div class="min-h-0 flex-1 overflow-y-auto">
				<dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 px-4 py-3 text-xs">
					<template v-for="fact in facts" :key="fact.label">
						<dt class="text-zinc-500">{{ fact.label }}</dt>
						<dd class="min-w-0 text-zinc-900 tabular-nums" :class="{ 'font-mono text-[11px]': fact.mono }">
							{{ fact.value }}<span v-if="fact.hint" class="ml-1.5 font-sans text-zinc-400">{{ fact.hint }}</span>
						</dd>
					</template>
				</dl>
				<section v-for="section in sections" :key="section.key" class="border-t border-zinc-100 px-4 py-3">
					<h3 class="mb-1.5 text-[11px] font-medium text-zinc-500">{{ section.title }}</h3>
					<div class="overflow-hidden rounded-md border border-zinc-200">
						<UiCodeView :text="section.text" language="json" fit :max-height="320" />
					</div>
				</section>
			</div>
		</aside>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	/* Lies over the list on the right; its left edge drags the width. */
	.side-panel {
		@apply absolute inset-y-0 right-0 z-20 flex flex-col border-l border-zinc-200 bg-white shadow-[-8px_0_24px_-12px_rgb(0_0_0/0.18)];
	}
	.panel-edge {
		@apply absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-zinc-300/50 active:bg-zinc-400/50;
	}

	.action {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md whitespace-nowrap border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 disabled:opacity-40;
	}
	.action.danger {
		@apply text-rose-600 hover:border-rose-200 hover:bg-rose-50;
	}
</style>
