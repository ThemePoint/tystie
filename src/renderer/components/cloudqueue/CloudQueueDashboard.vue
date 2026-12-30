<script setup lang="ts">
	import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowDown, ArrowUp, Info, Lock, RefreshCw, Search } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { cqNode, cqTable, type CloudQueueService, type CqEntityRow, type CqKind, type CqNode } from '../../../shared/cloudQueue';
	import { formatCount } from '../../format';
	import { useExplorer } from '../../composables/useExplorer';
	import { useTabs } from '../../composables/useTabs';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { cleanError } from '../query/useStatementRunner';
	import CloudQueuePanel from './CloudQueuePanel.vue';
	import { countText, VIEWS } from './cloudQueueFormat';

	/**
	 * Amazon SQS, Google Cloud Pub/Sub and Azure Service Bus at a glance, built like the RabbitMQ and
	 * Kafka dashboards: queues, topics and subscriptions in sortable tables with their counts, the
	 * picked one in a panel on the right. The pick is the tab's table (`q:…`/`t:…`/`s:…`), so the
	 * explorer and the dashboard follow each other. Refreshes every 15 s while on screen.
	 */
	const props = defineProps<{ connection: Connection; tabKey: string; schema: string; table: string }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const writable = computed(() => !props.connection.readOnly);
	const service = computed(() => props.connection.engine as CloudQueueService);
	const views = computed<CqKind[]>(() => VIEWS[service.value] ?? ['queue']);

	const selected = computed(() => (props.table ? cqNode(props.table) : null));
	const view = ref<CqKind>(selected.value?.kind ?? views.value[0]!);
	watch(selected, node => node && (view.value = node.kind), { flush: 'post' });
	const { retarget } = useTabs();
	function pick(node: CqNode | null): void {
		// This tab follows the pick, instead of a new tab per clicked row.
		retarget(props.tabKey, { connectionId: props.connection.id, schema: scope.value || props.schema, table: node ? cqTable(node) : '' });
	}

	// ---- data ----
	const entities = ref<CqEntityRow[]>([]);
	const scope = ref<string>(props.schema);
	const truncated = ref<boolean>(false);
	const noCountsWhy = ref<string | null>(null);
	const loaded = ref<boolean>(false);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	/** Counts up on every refresh, so the panel reloads with the table. */
	const tick = ref<number>(0);
	async function load(): Promise<void> {
		loading.value = true;
		const id = props.connection.id;
		try {
			const result = await window.api.connections.cloudQueue(id, { op: 'overview' });
			if (result.op === 'overview' && id === props.connection.id) {
				entities.value = result.entities;
				scope.value = result.scope;
				truncated.value = result.truncated;
				noCountsWhy.value = result.noCountsWhy ?? null;
				loaded.value = true;
				tick.value++;
			}
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	const root = ref<HTMLElement | null>(null);
	let timer: ReturnType<typeof setInterval> | undefined;
	onMounted(() => {
		void load();
		timer = setInterval(() => {
			if (root.value?.offsetParent && !document.hidden && !loading.value) void load();
		}, 15_000);
	});
	onBeforeUnmount(() => clearInterval(timer));
	watch(
		() => props.connection.id,
		() => {
			loaded.value = false;
			entities.value = [];
			void load();
		},
	);
	/** Something changed: new counts here and in the tree. */
	function changed(): void {
		void load();
		void explorer.refresh(props.connection.id);
	}

	// ---- the table ----
	type Key = 'name' | 'topic' | 'active' | 'inFlight' | 'scheduled' | 'deadLetter' | 'deadLetterTarget' | 'subscriptions' | 'shards' | 'consumers' | 'retentionHours' | 'status';
	type Column = { key: Key; label: string; numeric?: boolean; width?: string };
	const columns = computed<Column[]>(() => {
		const s = service.value;
		const name: Column = { key: 'name', label: t('cloudQueue.columns.name') };
		const topic: Column = { key: 'topic', label: t('cloudQueue.columns.topic'), width: 'w-40' };
		const active: Column = { key: 'active', label: t(`cloudQueue.columns.active.${s}`), numeric: true, width: 'w-32' };
		const deadLetter: Column = { key: 'deadLetter', label: t('cloudQueue.columns.deadLetter'), numeric: true, width: 'w-28' };
		if (view.value === 'topic')
			return [
				name,
				{ key: 'subscriptions', label: t('cloudQueue.columns.subscriptions'), numeric: true, width: 'w-28' },
				...(s === 'servicebus' ? [{ key: 'scheduled' as const, label: t('cloudQueue.columns.scheduled.servicebus'), numeric: true, width: 'w-24' }] : []),
			];
		if (s === 'sqs')
			return [
				name,
				active,
				{ key: 'inFlight', label: t('cloudQueue.columns.inFlight'), numeric: true, width: 'w-28' },
				{ key: 'scheduled', label: t('cloudQueue.columns.scheduled.sqs'), numeric: true, width: 'w-22' },
				{ key: 'deadLetterTarget', label: t('cloudQueue.columns.deadLetterTarget.sqs'), width: 'w-40' },
			];
		if (s === 'kinesis')
			return [
				name,
				{ key: 'status', label: t('cloudQueue.columns.status'), width: 'w-28' },
				{ key: 'shards', label: t('cloudQueue.columns.shards'), numeric: true, width: 'w-28' },
				{ key: 'consumers', label: t('cloudQueue.columns.consumers'), numeric: true, width: 'w-24' },
				{ key: 'retentionHours', label: t('cloudQueue.columns.retention'), numeric: true, width: 'w-28' },
			];
		if (s === 'pubsub') return [name, topic, active, { key: 'deadLetterTarget', label: t('cloudQueue.columns.deadLetterTarget.pubsub'), width: 'w-40' }];
		return [name, ...(view.value === 'subscription' ? [topic] : []), active, deadLetter, { key: 'scheduled', label: t('cloudQueue.columns.scheduled.servicebus'), numeric: true, width: 'w-24' }];
	});
	const sort = ref<{ key: Key; desc: boolean }>({ key: 'name', desc: false });
	function sortBy(key: Key, numeric?: boolean): void {
		sort.value = sort.value.key === key ? { key, desc: !sort.value.desc } : { key, desc: !!numeric };
	}
	const search = ref<string>('');
	const ofView = computed(() => entities.value.filter(e => e.kind === view.value));
	const rows = computed<CqEntityRow[]>(() => {
		const needle = search.value.trim().toLowerCase();
		const { key, desc } = sort.value;
		return ofView.value
			.filter(r => !needle || r.name.toLowerCase().includes(needle) || (r.topic ?? '').toLowerCase().includes(needle))
			.sort((a, b) => {
				const x = a[key] as unknown;
				const y = b[key] as unknown;
				// Unknown counts go last either way.
				if ((x === null || x === undefined) !== (y === null || y === undefined)) return x === null || x === undefined ? 1 : -1;
				const order = typeof x === 'number' && typeof y === 'number' ? x - y : String(x ?? '').localeCompare(String(y ?? ''), undefined, { numeric: true });
				return (desc ? -order : order) || a.name.localeCompare(b.name);
			});
	});
	const rowKey = (r: CqEntityRow): string => cqTable(r);
	/** Kinesis retention: whole days as days, else hours. */
	const retentionText = (h: number | null | undefined): string => (h === null || h === undefined ? '—' : h % 24 === 0 ? `${h / 24} d` : `${h} h`);
	const isSelected = (r: CqEntityRow): boolean => !!selected.value && selected.value.kind === r.kind && selected.value.name === r.name && (r.kind !== 'subscription' || selected.value.topic === r.topic);
	const countOf = (k: CqKind): number => entities.value.filter(e => e.kind === k).length;

	/** Arrow keys move the pick through the table, Escape lets go of it. */
	function onKey(event: KeyboardEvent): void {
		if ((event.target as HTMLElement | null)?.closest('input, textarea, select, [contenteditable]')) return;
		if (event.key === 'Escape' && selected.value) return pick(null);
		if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
		event.preventDefault();
		const index = rows.value.findIndex(isSelected);
		const next = rows.value[Math.max(0, Math.min(rows.value.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
		if (next) pick(next);
	}

	const sum = (key: 'active' | 'inFlight' | 'deadLetter'): number | null => {
		const list = ofView.value.map(e => e[key]).filter((n): n is number => n !== null);
		return list.length ? list.reduce((a, b) => a + b, 0) : null;
	};
	const totals = computed(() => ({ active: sum('active'), inFlight: sum('inFlight'), deadLetter: sum('deadLetter') }));
	const openShards = computed(() => {
		const list = ofView.value.map(e => e.shards).filter((n): n is number => typeof n === 'number');
		return list.length ? list.reduce((x, y) => x + y, 0) : null;
	});

	const listArea = ref<HTMLElement | null>(null);
	const panelSize = useSidePanel('cloudQueueNode', listArea, 420);
</script>

<template>
	<div ref="root" class="flex h-full min-h-0 flex-col outline-none focus-visible:outline-none" tabindex="-1" @keydown="onKey">
		<div class="@container flex h-10 shrink-0 items-stretch gap-1 border-b border-zinc-200 pr-2 pl-3">
			<div class="tab-strip flex min-w-0 items-stretch gap-1 overflow-x-auto">
				<button
					v-for="k in views"
					:key="k"
					type="button"
					role="tab"
					:aria-selected="view === k"
					class="relative flex shrink-0 items-center gap-1.5 px-2 text-xs transition-colors"
					:class="view === k ? 'font-medium text-zinc-900' : 'text-zinc-500 hover:text-zinc-900'"
					@click="view = k"
				>
					{{ t(`cloudQueue.tabs.${k}`) }}
					<span class="rounded px-1 text-[11px] font-normal tabular-nums" :class="view === k ? 'bg-zinc-900 text-white' : 'bg-zinc-100 text-zinc-600'">{{ countOf(k) }}</span>
					<span v-if="view === k" class="absolute inset-x-1 bottom-0 h-0.5 rounded-full bg-zinc-900" />
				</button>
			</div>
			<div class="ml-auto flex shrink-0 items-center gap-1.5 pl-2">
				<label class="relative flex w-24 items-center @2xl:w-36 @4xl:w-44">
					<Search class="pointer-events-none absolute left-2 size-3.5 text-zinc-400" />
					<input
						v-model="search"
						type="search"
						class="h-7 w-full rounded-md border border-zinc-200 bg-white pr-2 pl-7 text-xs outline-none placeholder:text-zinc-400 focus:border-zinc-400"
						:placeholder="t('cloudQueue.search')"
						spellcheck="false"
						@keydown.esc.stop="search = ''"
					/>
				</label>
				<button type="button" class="icon-button" :title="`${t('cloudQueue.refresh')} · ${t('cloudQueue.auto')}`" @click="load()"><RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" /></button>
				<span v-if="!writable" class="flex h-7 items-center gap-1.5 rounded-md bg-zinc-100 px-2 text-xs text-zinc-600" :title="t('cloudQueue.readOnlyHint')"
					><Lock class="size-3" /><span class="hidden @3xl:inline">{{ t('cloudQueue.readOnly') }}</span></span
				>
			</div>
		</div>

		<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<p v-if="noCountsWhy && view !== 'topic'" class="flex shrink-0 items-center gap-2 border-b border-zinc-200 bg-zinc-50 px-4 py-2 text-xs text-zinc-600"><Info class="size-3.5 shrink-0" />{{ t(`cloudQueue.why.${noCountsWhy}`) }}</p>

		<div ref="listArea" class="flex min-h-0 flex-1">
			<div class="flex min-w-0 flex-1 flex-col">
				<div class="min-h-0 flex-1 overflow-auto">
					<table class="w-full min-w-[34rem] table-fixed text-xs">
						<thead class="sticky top-0 z-10 bg-white text-[11px] text-zinc-500">
							<tr>
								<th v-for="c in columns" :key="c.key" :class="[c.width, c.numeric ? 'text-right' : 'text-left']" :aria-sort="sort.key === c.key ? (sort.desc ? 'descending' : 'ascending') : undefined">
									<button type="button" class="inline-flex items-center gap-1 hover:text-zinc-900" :class="{ 'text-zinc-900': sort.key === c.key, 'flex-row-reverse': c.numeric }" @click="sortBy(c.key, c.numeric)">
										{{ c.label }}<component :is="sort.desc ? ArrowDown : ArrowUp" v-if="sort.key === c.key" class="size-3" />
									</button>
								</th>
							</tr>
						</thead>
						<tbody>
							<tr v-for="r in rows" :key="rowKey(r)" class="row" :class="{ selected: isSelected(r) }" :aria-selected="isSelected(r)" @click="pick(r)">
								<template v-for="c in columns" :key="c.key">
									<td v-if="c.key === 'name'">
										<span class="flex min-w-0 items-center gap-1.5">
											<span class="truncate font-medium text-zinc-900" :title="r.name">{{ r.name }}</span>
											<span v-for="f in r.flags" :key="f" class="shrink-0 rounded bg-zinc-100 px-1 text-[10px] text-zinc-600">{{ t(`cloudQueue.flags.${f}`) }}</span>
										</span>
									</td>
									<td v-else-if="c.key === 'topic' || c.key === 'deadLetterTarget'" class="truncate text-zinc-500" :title="r[c.key] ?? ''">{{ r[c.key] || '—' }}</td>
									<td v-else-if="c.key === 'status'" class="truncate" :class="r.status && r.status !== 'ACTIVE' ? 'text-amber-700' : 'text-zinc-500'">{{ r.status || '—' }}</td>
									<td v-else-if="c.key === 'retentionHours'" class="num">{{ retentionText(r.retentionHours) }}</td>
									<td v-else class="num" :class="{ zero: !r[c.key], 'text-amber-700!': c.key === 'deadLetter' && !!r.deadLetter }">{{ countText(r[c.key] as number | null) }}</td>
								</template>
							</tr>
							<tr v-if="loaded && !rows.length">
								<td :colspan="columns.length" class="py-10 text-center text-zinc-400">{{ search ? t('cloudQueue.noMatch') : t(`cloudQueue.none.${view}`) }}</td>
							</tr>
						</tbody>
					</table>
				</div>
				<div class="flex h-9 shrink-0 items-center gap-4 overflow-hidden border-t border-zinc-200 px-3 text-[11px] whitespace-nowrap text-zinc-500 tabular-nums">
					<template v-if="view !== 'topic' && view !== 'stream'">
						<span v-if="totals.active !== null">{{ t(`cloudQueue.counts.active.${service}`, { n: formatCount(totals.active) }) }}</span>
						<span v-if="totals.inFlight !== null">{{ t('cloudQueue.counts.inFlight', { n: formatCount(totals.inFlight) }) }}</span>
						<span v-if="totals.deadLetter !== null" :class="{ 'text-amber-700': totals.deadLetter }">{{ t('cloudQueue.counts.deadLetter', { n: formatCount(totals.deadLetter) }) }}</span>
					</template>
					<span v-if="view === 'stream' && openShards !== null">{{ t('cloudQueue.counts.shards', { n: formatCount(openShards) }, openShards) }}</span>
					<span v-if="truncated" class="text-amber-700">{{ t('cloudQueue.truncated') }}</span>
					<span class="ml-auto shrink-0 truncate" :title="t(`cloudQueue.scope.${service}`)">{{ t(`cloudQueue.scope.${service}`) }} {{ scope }}</span>
				</div>
			</div>

			<aside v-if="selected" class="relative flex max-w-[60%] shrink-0 flex-col border-l border-zinc-200" :style="{ width: `${panelSize.width.value}px` }">
				<div class="panel-edge" role="separator" aria-orientation="vertical" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
				<CloudQueuePanel :connection="connection" :service="service" :table="table" :tick="tick" :entities="entities" @changed="changed" @close="pick(null)" @open="pick" />
			</aside>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tab-strip {
		scrollbar-width: none;
	}
	.icon-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900;
	}
	th {
		@apply h-8 border-b border-zinc-200 px-3 font-medium;
	}
	.row {
		@apply h-8 cursor-default border-b border-zinc-100 hover:bg-zinc-50;
	}
	.row.selected {
		@apply bg-zinc-100 hover:bg-zinc-100;
	}
	.row td {
		@apply px-3;
	}
	.num {
		@apply text-right text-zinc-800 tabular-nums;
	}
	.num.zero {
		@apply text-zinc-300;
	}
	.panel-edge {
		@apply absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-zinc-300/50 active:bg-zinc-400/50;
	}
</style>
