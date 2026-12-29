<script setup lang="ts">
	import { isProtected } from '../../composables/useEnvironments';
	import { useEscapeClose } from '../../composables/useEscapeClose';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { CalendarClock, CircleAlert, FastForward, Gauge, Hourglass, Network, RotateCcw, Trash2, X, ChartColumn } from 'lucide-vue-next';
	import type { CellValue, Connection, QueryResult, TableChanges } from '../../../shared/ipc';
	import { JOB_STATES, type JobFlow, type JobStateName, type QueueStatus } from '../../../shared/bullmq';
	import { useConfirm } from '../../composables/useConfirm';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiCodeView from '../ui/UiCodeView.vue';
	import UiPager from '../ui/UiPager.vue';
	import { showThroughput, useQueueFormat } from './queueFormat';
	import QueueLimitsDialog from './QueueLimitsDialog.vue';
	import QueueSchedulers from './QueueSchedulers.vue';
	import QueueThroughput from './QueueThroughput.vue';
	import { openJob, pendingJobs, pendingSchedulers, tableKey } from './tableLinks';

	/**
	 * A BullMQ queue at a glance: jobs per state (click one to list them), the jobs of that state with
	 * their progress, and the chosen job in full (data, error, stack trace, logs, result, timeline) with
	 * retry / run now / remove. Refreshes itself every few seconds while it is on screen.
	 */
	const props = defineProps<{ connection: Connection; schema: string; table: string; queue: QueueStatus | null }>();
	/** `changed`: a job was retried, promoted or removed, or the list was polled: the counts are stale. */
	const emit = defineEmits<{ changed: [] }>();

	const { t, locale } = useI18n();
	const { confirm } = useConfirm();

	interface Job {
		id: string;
		state: JobStateName;
		name: string;
		data: string | null;
		progress: string | null;
		attempts: number;
		created: string | null;
		runAt: string | null;
		processed: string | null;
		finished: string | null;
		failedReason: string | null;
		stacktrace: string | null;
		logs: string | null;
		returnValue: string | null;
		opts: string | null;
		/** Flows: the job this one is a child of. */
		parent: { queue: string; id: string } | null;
	}

	function parentOf(text: string | null): Job['parent'] {
		if (!text) return null;
		try {
			const value = JSON.parse(text) as { queue?: unknown; id?: unknown };
			return typeof value.queue === 'string' && typeof value.id === 'string' ? { queue: value.queue, id: value.id } : null;
		} catch {
			return null;
		}
	}

	function jobsOf(result: QueryResult): Job[] {
		const at = (name: string): number => result.columns.indexOf(name);
		const cell = (row: CellValue[], name: string): string | null => row[at(name)] ?? null;
		return result.rows.map(row => ({
			id: cell(row, 'id') ?? '',
			state: (cell(row, 'state') ?? 'waiting') as JobStateName,
			name: cell(row, 'name') ?? '',
			data: cell(row, 'data'),
			progress: cell(row, 'progress'),
			attempts: Number(cell(row, 'attempts') ?? 0),
			created: cell(row, 'created'),
			runAt: cell(row, 'run_at'),
			processed: cell(row, 'processed'),
			finished: cell(row, 'finished'),
			failedReason: cell(row, 'failed_reason'),
			stacktrace: cell(row, 'stacktrace'),
			logs: cell(row, 'logs'),
			returnValue: cell(row, 'return_value'),
			opts: cell(row, 'opts'),
			parent: parentOf(cell(row, 'parent')),
		}));
	}

	// ---- states ----
	const state = ref<JobStateName | 'all'>('all');
	const TILES = ['all', ...JOB_STATES] as const;
	const total = computed(() => (props.queue ? JOB_STATES.reduce((sum, s) => sum + (props.queue?.counts[s] ?? 0), 0) : 0));
	const countOf = (s: JobStateName | 'all'): number => (s === 'all' ? total.value : (props.queue?.counts[s] ?? 0));
	const TONES: Record<JobStateName, string> = {
		active: 'bg-sky-500',
		waiting: 'bg-zinc-400',
		prioritized: 'bg-violet-500',
		'waiting-children': 'bg-slate-400',
		delayed: 'bg-amber-500',
		failed: 'bg-rose-500',
		completed: 'bg-emerald-500',
	};

	// ---- jobs ----
	const PAGE = 50;
	const jobs = ref<Job[]>([]);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	const selectedId = ref<string | null>(null);
	/** The chosen job as last seen: it stays shown when it moves on to a state outside the list. */
	const selected = ref<Job | null>(null);

	/** First job of the page shown. */
	const offset = ref<number>(0);
	async function load(): Promise<void> {
		loading.value = true;
		try {
			const where = state.value === 'all' ? '' : state.value;
			const result = await window.api.connections.tableRows(props.connection.id, props.schema, props.table, { where }, PAGE, offset.value);
			jobs.value = jobsOf(result);
			error.value = '';
			const fresh = jobs.value.find(j => j.id === selectedId.value);
			if (fresh) selected.value = fresh;
			if (selectedId.value) void loadFlow();
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	/** Jobs (by state) or the queue's job schedulers. */
	const mode = ref<'jobs' | 'schedulers'>('jobs');
	const schedulerView = ref<InstanceType<typeof QueueSchedulers> | null>(null);
	const throughput = ref<InstanceType<typeof QueueThroughput> | null>(null);
	/** Reloads what is shown (the jobs' page or the schedulers) and the counts. */
	async function refresh(): Promise<void> {
		emit('changed');
		if (mode.value === 'schedulers') await schedulerView.value?.refresh();
		else await Promise.all([load(), throughput.value?.refresh()]);
	}
	function goTo(next: number): void {
		offset.value = next;
		void load();
	}
	defineExpose({ refresh });

	/** Opens the job's panel; the open one again closes it. */
	function choose(job: Job): void {
		if (selectedId.value === job.id) return close();
		selectedId.value = job.id;
		selected.value = job;
	}
	function close(): void {
		selectedId.value = null;
		selected.value = null;
	}
	// ---- flows: the chosen job's parent and children ----
	const flow = ref<JobFlow | null>(null);
	let flowAsk = 0;
	/** Loads the chosen job again with its flow; the job itself is updated too (it may have moved on). */
	async function loadFlow(): Promise<void> {
		const id = selectedId.value;
		const ask = ++flowAsk;
		if (!id) {
			flow.value = null;
			return;
		}
		try {
			const found = await window.api.connections.queueJob(props.connection.id, props.schema, props.table, id);
			if (ask !== flowAsk) return;
			flow.value = found.flow;
			const [fresh] = found.row ? jobsOf({ columns: found.columns, rows: [found.row], truncated: false, durationMs: 0 }) : [];
			if (fresh) selected.value = fresh;
		} catch {
			if (ask === flowAsk) flow.value = null;
		}
	}
	watch(selectedId, () => {
		flow.value = null;
		void loadFlow();
	});
	/** Opens a job by id in this queue (also one that is not on the page shown). */
	async function showJob(id: string): Promise<void> {
		mode.value = 'jobs';
		selectedId.value = id;
		const found = await window.api.connections.queueJob(props.connection.id, props.schema, props.table, id).catch(() => null);
		const [job] = found?.row ? jobsOf({ columns: found.columns, rows: [found.row], truncated: false, durationMs: 0 }) : [];
		if (selectedId.value !== id) return;
		if (job) selected.value = job;
		else {
			showToast(t('queue.flow.gone'), 'error');
			close();
		}
	}
	/** A parent or child: here, or in its own queue's view. */
	function openFlowJob(ref: { queue: string; id: string }): void {
		if (ref.queue === props.table) void showJob(ref.id);
		else openJob(props.connection.id, props.schema, ref.queue, ref.id);
	}
	watch(
		() => pendingJobs.get(tableKey(props.connection.id, props.schema, props.table)),
		id => {
			if (id === undefined) return;
			pendingJobs.delete(tableKey(props.connection.id, props.schema, props.table));
			void showJob(id);
		},
		{ immediate: true },
	);
	/** The job panel's tabs, shown for jobs in a flow; the choice is kept from job to job. */
	const PANEL_TABS = ['details', 'flow'] as const;
	const panelTab = ref<(typeof PANEL_TABS)[number]>('details');
	const panelView = computed(() => (flow.value ? panelTab.value : 'details'));
	/** Children by how far they are: open first (what the flow waits for), then failed, done, gone. */
	const childGroups = computed(() => {
		const children = flow.value?.children ?? [];
		const groupOf = (state: string): 'open' | 'failed' | 'done' | 'gone' => (state === 'unknown' ? 'gone' : state === 'failed' ? 'failed' : state === 'completed' ? 'done' : 'open');
		return (['open', 'failed', 'done', 'gone'] as const).map(key => ({ key, items: children.filter(c => groupOf(c.state) === key) })).filter(g => g.items.length);
	});
	/** Queue name without BullMQ's prefix, for children in other queues. */
	const queueName = (queue: string): string => queue.slice(queue.indexOf(':') + 1);
	const flowTotal = computed(() => (flow.value ? flow.value.counts.unprocessed + flow.value.counts.processed + flow.value.counts.failed + flow.value.counts.ignored : 0));

	const jobPanel = ref<HTMLElement | null>(null);
	const listArea = ref<HTMLElement | null>(null);
	const panelSize = useSidePanel('queueJob', listArea);
	useEscapeClose(jobPanel, close);
	/** A scheduler picked in the explorer: its tab, with it chosen. */
	const pickedScheduler = ref<{ id: string } | null>(null);
	watch(
		() => pendingSchedulers.get(tableKey(props.connection.id, props.schema, props.table)),
		id => {
			if (id === undefined) return;
			pendingSchedulers.delete(tableKey(props.connection.id, props.schema, props.table));
			mode.value = 'schedulers';
			// A new object each time, so picking the same one again still selects it.
			pickedScheduler.value = { id };
		},
		{ immediate: true },
	);
	function pickState(next: JobStateName | 'all'): void {
		mode.value = 'jobs';
		state.value = next;
		selectedId.value = null;
		selected.value = null;
		jobs.value = [];
		offset.value = 0;
		void load();
	}
	watch(
		() => [props.connection.id, props.schema, props.table],
		() => pickState('all'),
	);

	// ---- refreshing on its own, only while the page is on screen ----
	const POLL_MS = 5000;
	const auto = ref<boolean>(true);
	const root = ref<HTMLElement | null>(null);
	let timer: ReturnType<typeof setInterval> | undefined;
	const onScreen = (): boolean => document.visibilityState === 'visible' && !!root.value && root.value.offsetParent !== null;
	onMounted(() => {
		void load();
		timer = setInterval(() => {
			if (auto.value && !loading.value && onScreen()) void refresh();
		}, POLL_MS);
	});
	onBeforeUnmount(() => clearInterval(timer));

	// ---- one job: retry, run now, remove ----
	const writable = computed(() => !props.connection.readOnly);

	/** Global limits, in the footer: what is set, or that none is. */
	const limitsOpen = ref<boolean>(false);
	const limitsLabel = computed((): string => {
		const l = props.queue?.limits;
		const parts: string[] = [];
		if (l?.concurrency) parts.push(t('queue.limits.concurrencyShort', { n: l.concurrency.toLocaleString(locale.value) }));
		if (l?.rateLimit) parts.push(t('queue.limits.rateShort', { n: l.rateLimit.max.toLocaleString(locale.value), span: duration(l.rateLimit.duration) }));
		return parts.length ? parts.join(' · ') : t('queue.limits.noneSet');
	});
	const canRetry = (job: Job): boolean => job.state === 'failed' || job.state === 'completed';
	async function change(job: Job, changes: TableChanges, done: string): Promise<void> {
		try {
			await window.api.connections.applyChanges(props.connection.id, props.schema, props.table, changes);
			showToast(done);
		} catch (err) {
			showToast(cleanError(err), 'error', 5000);
		}
		await refresh();
		if (changes.deletes.length && selectedId.value === job.id) {
			selectedId.value = null;
			selected.value = jobs.value[0] ?? null;
			if (selected.value) selectedId.value = selected.value.id;
		}
	}
	const toWaiting = (job: Job): TableChanges => ({ updates: [{ key: { id: job.id }, values: { state: 'waiting' } }], inserts: [], deletes: [] });
	const retry = (job: Job): Promise<void> => change(job, toWaiting(job), t('queue.dashboard.retried', { id: job.id }));
	const promote = (job: Job): Promise<void> => change(job, toWaiting(job), t('queue.dashboard.promoted', { id: job.id }));
	async function remove(job: Job): Promise<void> {
		const ok = await confirm({
			title: t('queue.dashboard.removeTitle', { id: job.id }),
			message: [t('queue.dashboard.removeMessage'), isProtected(props.connection) ? t('activity.production') : ''].filter(Boolean).join(' '),
			confirmLabel: t('queue.dashboard.remove'),
			cancelLabel: t('queue.cancel'),
			destructive: true,
		});
		if (ok) await change(job, { updates: [], inserts: [], deletes: [{ key: { id: job.id } }] }, t('queue.dashboard.removed', { id: job.id }));
	}

	// ---- formatting ----
	const { ago, time, absolute, span, duration, preview, pretty } = useQueueFormat();
	/** Progress as a share 0–100 when it is a number, else null (an object is shown as JSON). */
	function percent(progress: string | null): number | null {
		const n = progress === null ? NaN : Number(progress);
		return Number.isFinite(n) && n > 0 ? Math.min(100, n) : null;
	}
	/** The job's key facts, as label / value / hint (relative time or duration). */
	const facts = computed(() => {
		const job = selected.value;
		if (!job) return [];
		const rows: { label: string; value: string; hint?: string; title?: string }[] = [];
		const at = (label: string, iso: string | null, hint?: string): void => {
			if (iso) rows.push({ label, value: time(iso), hint: hint ?? ago(iso), title: absolute(iso) });
		};
		at(t('queue.dashboard.created'), job.created);
		if (job.state === 'delayed') at(t('queue.dashboard.runAt'), job.runAt);
		at(t('queue.dashboard.started'), job.processed, job.processed ? t('queue.dashboard.waited', { time: span(job.runAt ?? job.created, job.processed) }) : undefined);
		at(t(job.state === 'failed' ? 'queue.dashboard.failedAt' : 'queue.dashboard.finished'), job.finished, job.finished ? t('queue.dashboard.ran', { time: span(job.processed, job.finished) }) : undefined);
		rows.push({ label: t('queue.dashboard.attemptsLabel'), value: String(job.attempts) });
		if (job.progress && job.progress !== '0') rows.push({ label: t('queue.dashboard.progressLabel'), value: percent(job.progress) !== null ? `${percent(job.progress)} %` : job.progress });
		return rows;
	});
	/** When a row's time column refers to: due for delayed jobs, else the last thing that happened. */
	const whenOf = (job: Job): string | null => (job.state === 'delayed' ? job.runAt : (job.finished ?? job.processed ?? job.created));
	const sections = computed(() => {
		const job = selected.value;
		if (!job) return [];
		return [
			{ key: 'data', title: t('queue.dashboard.data'), text: pretty(job.data), language: 'json' as const },
			{ key: 'logs', title: t('queue.dashboard.logs'), text: job.logs ?? '', language: 'text' as const },
			{ key: 'result', title: t('queue.dashboard.result'), text: pretty(job.returnValue), language: 'json' as const },
			{ key: 'opts', title: t('queue.dashboard.options'), text: pretty(job.opts), language: 'json' as const },
		].filter(s => s.text);
	});
</script>

<template>
	<div ref="root" class="flex h-full min-h-0 flex-col">
		<!-- States as tabs with their counts; workers and refreshing on the right. -->
		<div class="flex h-10 shrink-0 items-stretch gap-1 overflow-x-auto border-b border-zinc-200 px-3" role="tablist">
			<button
				v-for="s in TILES"
				:key="s"
				type="button"
				role="tab"
				:aria-selected="mode === 'jobs' && state === s"
				class="relative flex shrink-0 items-center gap-1.5 px-2 text-xs transition-colors"
				:class="mode === 'jobs' && state === s ? 'text-zinc-900' : 'text-zinc-500 hover:text-zinc-900'"
				@click="pickState(s)"
			>
				<span v-if="s !== 'all'" class="size-1.5 rounded-full" :class="countOf(s) ? TONES[s] : 'bg-zinc-200'" />
				<span :class="{ 'font-medium': mode === 'jobs' && state === s }">{{ t(`queue.dashboard.states.${s}`) }}</span>
				<span class="rounded px-1 text-[11px] tabular-nums" :class="mode === 'jobs' && state === s ? 'bg-zinc-900 text-white' : countOf(s) ? 'bg-zinc-100 text-zinc-600' : 'text-zinc-300'">{{ countOf(s).toLocaleString(locale) }}</span>
				<span v-if="mode === 'jobs' && state === s" class="absolute inset-x-1 -bottom-px h-0.5 rounded-full bg-zinc-900" />
			</button>
			<div class="ml-auto flex shrink-0 items-stretch gap-1 pl-4">
				<!-- The throughput chart, on demand (it takes room above the jobs). -->
				<div v-if="mode === 'jobs'" class="flex shrink-0 items-center">
					<button
						type="button"
						class="grid size-6 place-items-center rounded-md transition-colors aria-disabled:cursor-help aria-disabled:opacity-50"
						:class="showThroughput && throughput?.enabled ? 'bg-zinc-200/70 text-zinc-900' : 'text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800'"
						:aria-label="t('queue.throughput.title')"
						:aria-pressed="showThroughput"
						:aria-disabled="throughput?.enabled === false"
						:title="throughput?.enabled === false ? t('queue.throughput.disabledHint') : t(showThroughput ? 'queue.throughput.hide' : 'queue.throughput.show')"
						@click="throughput?.enabled !== false && (showThroughput = !showThroughput)"
					>
						<ChartColumn class="size-4" />
					</button>
				</div>
				<!-- Crons and repeating jobs: not jobs themselves, so on the right, apart from the states. -->
				<button
					type="button"
					role="tab"
					:aria-selected="mode === 'schedulers'"
					:aria-label="t('queue.schedulers.tab')"
					:title="t('queue.schedulers.tab')"
					class="relative flex shrink-0 items-center gap-1.5 px-2 text-xs transition-colors"
					:class="mode === 'schedulers' ? 'text-zinc-900' : 'text-zinc-500 hover:text-zinc-900'"
					@click="mode = 'schedulers'"
				>
					<CalendarClock class="size-3.5" />
					<span class="rounded px-1 text-[11px] tabular-nums" :class="mode === 'schedulers' ? 'bg-zinc-900 text-white' : queue?.schedulers ? 'bg-zinc-100 text-zinc-600' : 'text-zinc-300'">{{
						(queue?.schedulers ?? 0).toLocaleString(locale)
					}}</span>
					<span v-if="mode === 'schedulers'" class="absolute inset-x-1 -bottom-px h-0.5 rounded-full bg-zinc-900" />
				</button>
			</div>
		</div>

		<QueueThroughput v-if="mode === 'jobs'" ref="throughput" :connection="connection" :schema="schema" :table="table" :visible="showThroughput" />
		<p v-if="error && mode === 'jobs'" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>

		<QueueSchedulers v-if="mode === 'schedulers'" ref="schedulerView" :connection="connection" :schema="schema" :table="table" :pick="pickedScheduler" @changed="emit('changed')" />
		<div v-else ref="listArea" class="relative flex min-h-0 flex-1">
			<!-- Jobs: one dense row each. -->
			<div class="flex min-w-0 flex-1 flex-col">
				<div class="min-h-0 flex-1 overflow-y-auto">
					<table class="w-full table-fixed text-xs">
						<thead class="sticky top-0 z-10 bg-white text-left text-[11px] text-zinc-500">
							<tr class="[&>th]:border-b [&>th]:border-zinc-200 [&>th]:px-3 [&>th]:py-1.5 [&>th]:font-medium">
								<th class="w-40">{{ t('queue.dashboard.state') }}</th>
								<th class="w-44">{{ t('queue.dashboard.name') }}</th>
								<th class="w-16">ID</th>
								<th>{{ t('queue.dashboard.data') }}</th>
								<th class="w-20 text-right">{{ t('queue.dashboard.attemptsLabel') }}</th>
								<th class="w-28 text-right">{{ t('queue.dashboard.when') }}</th>
							</tr>
						</thead>
						<tbody>
							<tr
								v-for="job in jobs"
								:key="job.id"
								class="h-8 cursor-default border-b border-zinc-100 [&>td]:px-3"
								:class="job.id === selectedId ? 'bg-zinc-100' : 'hover:bg-zinc-50'"
								:aria-selected="job.id === selectedId"
								@click="choose(job)"
							>
								<td>
									<span class="flex min-w-0 items-center gap-1.5 text-zinc-600" :title="t(`queue.dashboard.states.${job.state}`)"
										><span class="size-1.5 shrink-0 rounded-full" :class="TONES[job.state]" /><span class="truncate whitespace-nowrap">{{ t(`queue.dashboard.states.${job.state}`) }}</span></span
									>
								</td>
								<td class="truncate font-medium text-zinc-900">
									<Network v-if="job.parent || job.state === 'waiting-children'" class="mr-1 inline size-3 -translate-y-px text-zinc-400" :aria-label="t('queue.flow.marker')" />{{ job.name }}
								</td>
								<td class="truncate font-mono text-[11px] text-zinc-400">{{ job.id }}</td>
								<td class="truncate">
									<span v-if="job.state === 'active' && percent(job.progress) !== null" class="mr-2 inline-flex h-1.5 w-16 overflow-hidden rounded-full bg-zinc-200 align-middle"
										><span class="h-full bg-sky-500" :style="{ width: `${percent(job.progress)}%` }"
									/></span>
									<span v-if="job.failedReason" class="text-rose-600">{{ job.failedReason }}</span>
									<span v-else class="font-mono text-[11px] text-zinc-500">{{ preview(job.data) }}</span>
								</td>
								<td class="text-right text-zinc-500 tabular-nums">{{ job.attempts || '' }}</td>
								<td class="text-right text-zinc-500" :title="absolute(whenOf(job))">{{ ago(whenOf(job)) }}</td>
							</tr>
							<tr v-if="!jobs.length && !loading">
								<td colspan="6" class="py-10 text-center text-zinc-400">{{ t('queue.dashboard.noJobs') }}</td>
							</tr>
						</tbody>
					</table>
				</div>
				<div class="flex h-9 shrink-0 items-center border-t border-zinc-200 px-3">
					<div class="flex items-center gap-4 text-[11px] text-zinc-500">
						<span class="flex items-center gap-1.5"
							><span class="size-1.5 rounded-full" :class="queue?.workers ? 'bg-emerald-500' : 'bg-zinc-300'" />{{ t('queue.dashboard.workers', { n: queue?.workers ?? 0 }, queue?.workers ?? 0) }}</span
						>
						<button
							type="button"
							class="flex items-center gap-1.5 rounded px-1 -mx-1 enabled:hover:bg-zinc-100 enabled:hover:text-zinc-800 disabled:cursor-default"
							:disabled="!writable || !queue"
							:title="writable ? t('queue.limits.edit') : undefined"
							@click="limitsOpen = true"
						>
							<Gauge class="size-3.5" :class="queue?.limits.concurrency || queue?.limits.rateLimit ? 'text-zinc-600' : 'text-zinc-400'" />{{ limitsLabel }}
						</button>
						<span v-if="queue?.limits.throttledMs" class="flex items-center gap-1 rounded bg-amber-50 px-1.5 text-amber-700" :title="t('queue.limits.throttledHint')"
							><Hourglass class="size-3" />{{ t('queue.limits.throttledShort', { time: duration(queue.limits.throttledMs) }) }}</span
						>
						<label class="flex items-center gap-1.5">
							<input v-model="auto" type="checkbox" class="size-3 accent-zinc-800" />
							{{ t('queue.dashboard.auto') }}
						</label>
					</div>
					<UiPager class="ml-auto" :offset="offset" :shown="jobs.length" :page-size="PAGE" :total="countOf(state)" :loading="loading" @go="goTo" />
				</div>
			</div>

			<!-- The chosen job, over the list. -->
			<aside v-if="selected" ref="jobPanel" class="side-panel bottom-9! border-b" :style="{ width: `${panelSize.width.value}px` }">
				<div class="panel-edge" role="separator" aria-orientation="vertical" :title="t('queue.dashboard.resize')" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
				<header class="flex shrink-0 items-start gap-2 border-b border-zinc-200 px-4 py-3">
					<div class="min-w-0 flex-1">
						<h2 class="flex items-baseline gap-1.5 text-[13px] font-semibold text-zinc-900">
							<span class="truncate">{{ selected.name }}</span>
							<span class="font-mono text-[11px] font-normal text-zinc-400">#{{ selected.id }}</span>
						</h2>
						<p class="mt-0.5 flex items-center gap-1.5 text-xs text-zinc-500"><span class="size-1.5 rounded-full" :class="TONES[selected.state]" />{{ t(`queue.dashboard.states.${selected.state}`) }}</p>
					</div>
					<button type="button" class="grid size-6 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" :title="t('queue.dashboard.close')" @click="close"><X class="size-3.5" /></button>
				</header>
				<div v-if="writable && (canRetry(selected) || selected.state === 'delayed' || selected.state !== 'active')" class="flex shrink-0 gap-1.5 border-b border-zinc-200 px-4 py-2">
					<button v-if="canRetry(selected)" type="button" class="action" @click="retry(selected)"><RotateCcw class="size-3.5" />{{ t('queue.dashboard.retry') }}</button>
					<button v-if="selected.state === 'delayed'" type="button" class="action" @click="promote(selected)"><FastForward class="size-3.5" />{{ t('queue.dashboard.runNow') }}</button>
					<button v-if="selected.state !== 'active'" type="button" class="action danger ml-auto" @click="remove(selected)"><Trash2 class="size-3.5" />{{ t('queue.dashboard.remove') }}</button>
				</div>

				<!-- Only for jobs in a flow: their details, or the flow as a tree. -->
				<div v-if="flow" role="tablist" class="flex shrink-0 gap-1 border-b border-zinc-200 px-3">
					<button v-for="tab in PANEL_TABS" :key="tab" type="button" role="tab" class="panel-tab" :aria-selected="panelView === tab" @click="panelTab = tab">
						<Network v-if="tab === 'flow'" class="size-3" />{{ t(`queue.flow.tabs.${tab}`) }}
						<span v-if="tab === 'flow'" class="rounded px-1 text-[11px] tabular-nums" :class="panelView === 'flow' ? 'bg-zinc-900 text-white' : 'bg-zinc-100 text-zinc-600'">{{ flowTotal + (flow.parent ? 1 : 0) }}</span>
						<span v-if="panelView === tab" class="absolute inset-x-1 -bottom-px h-0.5 rounded-full bg-zinc-900" />
					</button>
				</div>

				<div v-if="flow && panelView === 'flow'" class="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-xs">
					<p v-if="flowTotal" class="mb-3 flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
						<span>{{ t('queue.flow.children', { done: flow.counts.processed + flow.counts.ignored, n: flowTotal }) }}</span>
						<span v-if="flow.counts.unprocessed" class="rounded bg-zinc-100 px-1 text-zinc-600">{{ t('queue.flow.open', { n: flow.counts.unprocessed }) }}</span>
						<span v-if="flow.counts.failed" class="rounded bg-rose-50 px-1 text-rose-700">{{ t('queue.flow.failed', { n: flow.counts.failed }) }}</span>
						<span v-if="flow.counts.ignored" class="rounded bg-amber-50 px-1 text-amber-700" :title="t('queue.flow.ignoredHint')">{{ t('queue.flow.ignored', { n: flow.counts.ignored }) }}</span>
					</p>

					<!-- The tree: parent, this job, its children (by how far they are). -->
					<button v-if="flow.parent" type="button" class="flow-job" :title="t('queue.flow.parent')" @click="openFlowJob(flow.parent)">
						<span class="size-1.5 shrink-0 rounded-full" :class="flow.parent.state === 'unknown' ? 'bg-zinc-200' : TONES[flow.parent.state]" />
						<span class="truncate font-medium text-zinc-800">{{ flow.parent.name ?? t('queue.flow.missing') }}</span>
						<span v-if="flow.parent.queue !== table" class="shrink-0 text-zinc-400">{{ queueName(flow.parent.queue) }}</span>
						<span class="ml-auto shrink-0 font-mono text-[11px] text-zinc-400">#{{ flow.parent.id }}</span>
					</button>
					<div :class="{ branch: flow.parent }">
						<div class="flow-job current">
							<span class="size-1.5 shrink-0 rounded-full" :class="TONES[selected.state]" />
							<span class="truncate font-medium text-zinc-900">{{ selected.name }}</span>
							<span class="shrink-0 text-zinc-400">{{ t('queue.flow.thisJob') }}</span>
							<span class="ml-auto shrink-0 font-mono text-[11px] text-zinc-400">#{{ selected.id }}</span>
						</div>
						<div v-if="childGroups.length" class="branch">
							<template v-for="group in childGroups" :key="group.key">
								<p class="mt-2 mb-0.5 text-[11px] text-zinc-400 first:mt-1">{{ t(`queue.flow.groups.${group.key}`) }} · {{ group.items.length }}</p>
								<button
									v-for="child in group.items"
									:key="`${child.queue}:${child.id}`"
									type="button"
									class="flow-job"
									:title="child.state === 'unknown' ? undefined : t(`queue.dashboard.states.${child.state}`)"
									@click="openFlowJob(child)"
								>
									<span class="size-1.5 shrink-0 rounded-full" :class="child.state === 'unknown' ? 'bg-zinc-200' : TONES[child.state]" />
									<span class="truncate text-zinc-800">{{ child.name ?? t('queue.flow.missing') }}</span>
									<span v-if="child.queue !== table" class="shrink-0 text-zinc-400">{{ queueName(child.queue) }}</span>
									<span class="ml-auto shrink-0 font-mono text-[11px] text-zinc-400">#{{ child.id }}</span>
								</button>
							</template>
							<p v-if="flowTotal > flow.children.length" class="mt-1 text-[11px] text-zinc-400">{{ t('queue.flow.more', { n: flowTotal - flow.children.length }) }}</p>
						</div>
					</div>
				</div>

				<div v-else class="min-h-0 flex-1 overflow-y-auto">
					<dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 px-4 py-3 text-xs">
						<template v-for="fact in facts" :key="fact.label">
							<dt class="text-zinc-500">{{ fact.label }}</dt>
							<dd class="min-w-0 text-zinc-900 tabular-nums" :title="fact.title">
								{{ fact.value }}<span v-if="fact.hint" class="ml-1.5 text-zinc-400">{{ fact.hint }}</span>
							</dd>
						</template>
					</dl>

					<div v-if="selected.failedReason || selected.stacktrace" class="mx-4 mb-3 overflow-hidden rounded-md border border-rose-200 bg-rose-50/60">
						<p class="flex items-start gap-2 px-3 py-2 text-xs text-rose-700" data-selectable><CircleAlert class="mt-px size-3.5 shrink-0" />{{ selected.failedReason ?? t('queue.dashboard.error') }}</p>
						<details v-if="selected.stacktrace" class="border-t border-rose-200 bg-white">
							<summary class="cursor-default px-3 py-1.5 text-[11px] text-zinc-500 hover:text-zinc-800">{{ t('queue.dashboard.stacktrace') }}</summary>
							<UiCodeView :text="selected.stacktrace" language="text" fit :max-height="280" />
						</details>
					</div>

					<section v-for="section in sections" :key="section.key" class="border-t border-zinc-100 px-4 py-3">
						<h3 class="mb-1.5 text-[11px] font-medium text-zinc-500">{{ section.title }}</h3>
						<div class="overflow-hidden rounded-md border border-zinc-200">
							<UiCodeView :text="section.text" :language="section.language" fit :max-height="320" />
						</div>
					</section>
				</div>
			</aside>
		</div>
	</div>
	<QueueLimitsDialog v-if="limitsOpen && queue" :connection="connection" :schema="schema" :table="table" :limits="queue.limits" @changed="emit('changed')" @close="limitsOpen = false" />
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
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md whitespace-nowrap border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40;
	}
	.panel-tab {
		@apply relative flex h-9 items-center gap-1.5 px-2 text-xs text-zinc-500 transition-colors hover:text-zinc-900 aria-selected:font-medium aria-selected:text-zinc-900;
	}
	/* Tree lines: a branch hangs below the row above it. */
	.branch {
		@apply ml-[3px] border-l border-zinc-200 pl-3;
	}
	.flow-job.current {
		@apply bg-zinc-100 hover:bg-zinc-100;
	}
	.flow-job {
		@apply -mx-1.5 flex h-7 w-[calc(100%+0.75rem)] items-center gap-2 rounded-md px-1.5 text-left text-xs hover:bg-zinc-100;
	}
	.action.danger {
		@apply text-rose-600 hover:border-rose-200 hover:text-rose-700;
	}
</style>
