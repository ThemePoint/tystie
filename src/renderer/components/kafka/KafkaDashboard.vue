<script setup lang="ts">
	import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowDown, ArrowUp, Crown, Lock, Plus, RefreshCw, Search, TriangleAlert } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { KAFKA_SCHEMA, kafkaNode, kafkaTable, type KafkaBrokerRow, type KafkaGroupRow, type KafkaNodeKind, type KafkaTopicRow } from '../../../shared/kafka';
	import { formatBytes, formatCount } from '../../format';
	import { useExplorer } from '../../composables/useExplorer';
	import { useTabs } from '../../composables/useTabs';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { cleanError } from '../query/useStatementRunner';
	import KafkaTopicPanel from './KafkaTopicPanel.vue';
	import KafkaGroupPanel from './KafkaGroupPanel.vue';
	import KafkaCreateTopicDialog from './KafkaCreateTopicDialog.vue';
	import { formatDuration, lagTone } from './kafkaFormat';

	/**
	 * A Kafka cluster at a glance: topics, consumer groups (with their lag up front) and brokers in
	 * sortable tables, the picked topic or group in a panel on the right. The pick is the tab's table
	 * (`t:…`/`g:…`), so the explorer and the dashboard follow each other. Refreshes every 10 s while on screen.
	 */
	const props = defineProps<{ connection: Connection; tabKey: string; table: string }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const writable = computed(() => !props.connection.readOnly);

	type View = 'topic' | 'group' | 'broker';
	const selected = computed(() => (props.table ? kafkaNode(props.table) : null));
	const view = ref<View>(selected.value?.kind ?? 'topic');
	watch(selected, node => node && (view.value = node.kind), { flush: 'post' });
	const { retarget } = useTabs();
	function pick(kind: KafkaNodeKind | null, name: string = ''): void {
		// This tab follows the pick, instead of a new tab per clicked row.
		retarget(props.tabKey, { connectionId: props.connection.id, schema: KAFKA_SCHEMA, table: kind ? kafkaTable(kind, name) : '' });
	}

	// ---- data ----
	const topics = ref<KafkaTopicRow[]>([]);
	const groups = ref<KafkaGroupRow[]>([]);
	const brokers = ref<KafkaBrokerRow[]>([]);
	const clusterId = ref<string>('');
	const groupsError = ref<string | null>(null);
	const loaded = ref<boolean>(false);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	/** Counts up on every refresh, so the panel reloads with the table. */
	const tick = ref<number>(0);
	async function load(): Promise<void> {
		loading.value = true;
		const id = props.connection.id;
		try {
			const result = await window.api.connections.kafka(id, { op: 'overview' });
			if (result.op === 'overview' && id === props.connection.id) {
				topics.value = result.topics;
				groups.value = result.groups;
				brokers.value = result.brokers;
				clusterId.value = result.clusterId;
				groupsError.value = result.groupsError;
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
		}, 10_000);
	});
	onBeforeUnmount(() => clearInterval(timer));
	watch(
		() => props.connection.id,
		() => {
			loaded.value = false;
			void load();
		},
	);
	/** Something changed the cluster: new numbers here and in the tree. */
	function changed(): void {
		void load();
		void explorer.refresh(props.connection.id);
	}
	function deleted(): void {
		pick(null);
		changed();
	}

	// ---- the table ----
	const showInternal = ref<boolean>(false);
	const internalCount = computed(() => topics.value.filter(x => x.internal).length);
	type Column = { key: string; label: string; numeric?: boolean; width?: string };
	const columns = computed<Column[]>(() =>
		view.value === 'topic'
			? [
					{ key: 'name', label: t('kafka.columns.topic') },
					{ key: 'partitions', label: t('kafka.columns.partitions'), numeric: true, width: 'w-24' },
					{ key: 'replication', label: t('kafka.columns.replication'), numeric: true, width: 'w-24' },
					{ key: 'messages', label: t('kafka.columns.messages'), numeric: true, width: 'w-28' },
					{ key: 'bytes', label: t('kafka.columns.size'), numeric: true, width: 'w-22' },
					{ key: 'retentionMs', label: t('kafka.columns.retention'), numeric: true, width: 'w-24' },
				]
			: view.value === 'group'
				? [
						{ key: 'id', label: t('kafka.columns.group') },
						{ key: 'lag', label: t('kafka.columns.lag'), numeric: true, width: 'w-28' },
						{ key: 'state', label: t('kafka.columns.state'), width: 'w-36' },
						{ key: 'members', label: t('kafka.columns.members'), numeric: true, width: 'w-24' },
						{ key: 'topics', label: t('kafka.columns.topics'), width: 'w-48' },
					]
				: [
						{ key: 'nodeId', label: t('kafka.columns.broker'), numeric: true, width: 'w-20' },
						{ key: 'host', label: t('kafka.columns.address') },
						{ key: 'rack', label: t('kafka.columns.rack'), width: 'w-28' },
						{ key: 'leaders', label: t('kafka.columns.leaders'), numeric: true, width: 'w-24' },
						{ key: 'replicas', label: t('kafka.columns.replicas'), numeric: true, width: 'w-24' },
						{ key: 'bytes', label: t('kafka.columns.size'), numeric: true, width: 'w-24' },
					],
	);
	const sorts = ref<Record<View, { key: string; desc: boolean }>>({ topic: { key: 'name', desc: false }, group: { key: 'lag', desc: true }, broker: { key: 'nodeId', desc: false } });
	const sort = computed(() => sorts.value[view.value]);
	function sortBy(key: string, numeric?: boolean): void {
		sorts.value[view.value] = sort.value.key === key ? { key, desc: !sort.value.desc } : { key, desc: !!numeric };
	}
	const search = ref<string>('');
	type Row = Record<string, unknown> & { key: string };
	const rows = computed<Row[]>(() => {
		const needle = search.value.trim().toLowerCase();
		const list: Row[] =
			view.value === 'topic'
				? topics.value.filter(x => showInternal.value || !x.internal || selected.value?.name === x.name).map(x => ({ ...x, key: x.name }))
				: view.value === 'group'
					? groups.value.map(x => ({ ...x, key: x.id }))
					: brokers.value.map(x => ({ ...x, key: String(x.nodeId) }));
		const { key, desc } = sort.value;
		const value = (r: Row): unknown => (key === 'topics' ? (r.topics as string[]).join(',') : key === 'retentionMs' && r.retentionMs === -1 ? Infinity : r[key]);
		return list
			.filter(
				r =>
					!needle ||
					String(r.name ?? r.id ?? r.host)
						.toLowerCase()
						.includes(needle) ||
					(view.value === 'group' && (r.topics as string[]).some(x => x.toLowerCase().includes(needle))),
			)
			.sort((a, b) => {
				const x = value(a);
				const y = value(b);
				// Unknown (null) numbers last, whichever the direction.
				if ((x === null) !== (y === null)) return x === null ? 1 : -1;
				const order = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
				return (desc ? -order : order) || a.key.localeCompare(b.key);
			});
	});
	const isSelected = (r: Row): boolean => !!selected.value && selected.value.kind === view.value && selected.value.name === r.key;

	/** Arrow keys move the pick through the table, Escape lets go of it. */
	function onKey(event: KeyboardEvent): void {
		if (view.value === 'broker' || (event.target as HTMLElement | null)?.closest('input, textarea, select, [contenteditable]')) return;
		if (event.key === 'Escape' && selected.value) return pick(null);
		if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
		event.preventDefault();
		const index = rows.value.findIndex(isSelected);
		const next = rows.value[Math.max(0, Math.min(rows.value.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
		if (next) pick(view.value, next.key);
	}

	const totals = computed(() => {
		const visible = topics.value.filter(x => !x.internal);
		const sized = visible.filter(x => x.bytes !== null);
		const known = groups.value.filter(g => g.lag !== null);
		return {
			messages: visible.reduce((n, x) => n + x.messages, 0),
			bytes: sized.length ? sized.reduce((n, x) => n + (x.bytes ?? 0), 0) : null,
			lag: known.reduce((n, g) => n + (g.lag ?? 0), 0),
			behind: known.filter(g => (g.lag ?? 0) > 0).length,
			offline: topics.value.reduce((n, x) => n + x.offline, 0),
			underReplicated: topics.value.reduce((n, x) => n + x.underReplicated, 0),
		};
	});
	const controller = computed(() => brokers.value.find(b => b.controller));
	const stateTone = (state: string): string => (state === 'Stable' ? 'text-emerald-700' : state === 'Empty' ? 'text-zinc-500' : state === 'Dead' ? 'text-rose-600' : 'text-amber-700');
	const retention = (r: KafkaTopicRow): string => (r.retentionMs === null ? '—' : r.retentionMs < 0 ? t('kafka.forever') : formatDuration(r.retentionMs));

	// ---- panel ----
	const listArea = ref<HTMLElement | null>(null);
	const panelSize = useSidePanel('kafkaNode', listArea, 460);
	const creating = ref<boolean>(false);
	function created(name: string): void {
		changed();
		pick('topic', name);
	}
	const counts = computed<Record<View, number>>(() => ({ topic: topics.value.filter(x => !x.internal).length, group: groups.value.length, broker: brokers.value.length }));
</script>

<template>
	<div ref="root" class="flex h-full min-h-0 flex-col outline-none focus-visible:outline-none" tabindex="-1" @keydown="onKey">
		<div class="@container flex h-10 shrink-0 items-stretch gap-1 border-b border-zinc-200 pr-2 pl-3">
			<div class="tab-strip flex min-w-0 items-stretch gap-1 overflow-x-auto">
				<button
					v-for="k in ['topic', 'group', 'broker'] as const"
					:key="k"
					type="button"
					role="tab"
					:aria-selected="view === k"
					class="relative flex shrink-0 items-center gap-1.5 px-2 text-xs transition-colors"
					:class="view === k ? 'font-medium text-zinc-900' : 'text-zinc-500 hover:text-zinc-900'"
					@click="view = k"
				>
					{{ t(`kafka.tabs.${k}`) }}
					<span class="rounded px-1 text-[11px] font-normal tabular-nums" :class="view === k ? 'bg-zinc-900 text-white' : 'bg-zinc-100 text-zinc-600'">{{ counts[k] }}</span>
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
						:placeholder="t('kafka.search')"
						spellcheck="false"
						@keydown.esc.stop="search = ''"
					/>
				</label>
				<button type="button" class="icon-button" :title="`${t('kafka.refresh')} · ${t('kafka.auto')}`" @click="load()"><RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" /></button>
				<button v-if="writable && view === 'topic'" type="button" class="action" :title="t('kafka.create.title')" @click="creating = true">
					<Plus class="size-3.5" /><span class="hidden @3xl:inline">{{ t('kafka.create.button') }}</span>
				</button>
				<span v-if="!writable" class="flex h-7 items-center gap-1.5 rounded-md bg-zinc-100 px-2 text-xs text-zinc-600" :title="t('kafka.readOnlyHint')"
					><Lock class="size-3" /><span class="hidden @3xl:inline">{{ t('kafka.readOnly') }}</span></span
				>
			</div>
		</div>

		<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<p v-if="totals.offline" class="flex shrink-0 items-center gap-2 border-b border-zinc-200 bg-danger-soft px-4 py-2 text-xs text-danger">
			<TriangleAlert class="size-3.5 shrink-0" />{{ t('kafka.offline', { n: totals.offline }, totals.offline) }}
		</p>
		<p v-else-if="totals.underReplicated" class="flex shrink-0 items-center gap-2 border-b border-zinc-200 bg-amber-50 px-4 py-2 text-xs text-amber-800">
			<TriangleAlert class="size-3.5 shrink-0" />{{ t('kafka.underReplicated', { n: totals.underReplicated }, totals.underReplicated) }}
		</p>
		<p v-if="view === 'group' && groupsError" class="shrink-0 border-b border-zinc-200 bg-amber-50 px-4 py-2 text-xs text-amber-800" data-selectable>{{ t('kafka.groupsError', { message: groupsError }) }}</p>

		<div ref="listArea" class="flex min-h-0 flex-1">
			<div class="flex min-w-0 flex-1 flex-col">
				<div class="min-h-0 flex-1 overflow-auto">
					<table class="w-full min-w-[38rem] table-fixed text-xs">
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
							<template v-if="view === 'topic'">
								<tr v-for="r in rows" :key="r.key" class="row" :class="{ selected: isSelected(r) }" :aria-selected="isSelected(r)" @click="pick('topic', r.key)">
									<td>
										<span class="flex min-w-0 items-center gap-2">
											<span
												class="size-1.5 shrink-0 rounded-full"
												:class="(r.offline as number) ? 'bg-rose-500' : (r.underReplicated as number) ? 'bg-amber-500' : (r.messages as number) ? 'bg-emerald-500' : 'bg-zinc-300'"
												:title="(r.offline as number) ? t('kafka.health.offline') : (r.underReplicated as number) ? t('kafka.health.underReplicated') : t('kafka.health.ok')"
											/>
											<span class="truncate font-medium" :class="r.internal ? 'text-zinc-500' : 'text-zinc-900'">{{ r.key }}</span>
											<span v-if="r.cleanupPolicy && String(r.cleanupPolicy).includes('compact')" class="badge">{{ t('kafka.compact') }}</span>
										</span>
									</td>
									<td class="num">{{ r.partitions }}</td>
									<td class="num">{{ r.replication }}</td>
									<td class="num" :class="{ zero: !r.messages }">{{ formatCount(r.messages as number) }}</td>
									<td class="num" :class="{ zero: !r.bytes }">{{ r.bytes === null ? '—' : formatBytes(r.bytes as number) }}</td>
									<td class="num text-zinc-500!">{{ retention(r as unknown as KafkaTopicRow) }}</td>
								</tr>
							</template>
							<template v-else-if="view === 'group'">
								<tr v-for="r in rows" :key="r.key" class="row" :class="{ selected: isSelected(r) }" :aria-selected="isSelected(r)" @click="pick('group', r.key)">
									<td>
										<span class="flex min-w-0 items-center gap-2">
											<span class="size-1.5 shrink-0 rounded-full" :class="lagTone(r.lag as number | null)" />
											<span class="truncate font-medium text-zinc-900">{{ r.key }}</span>
											<span v-if="r.protocolType && r.protocolType !== 'consumer'" class="badge">{{ r.protocolType }}</span>
										</span>
									</td>
									<td class="num font-semibold" :class="r.lag === null ? 'zero' : (r.lag as number) > 0 ? 'text-amber-800!' : 'zero'">{{ r.lag === null ? '—' : formatCount(r.lag as number) }}</td>
									<td :class="stateTone(r.state as string)">{{ r.state }}</td>
									<td class="num" :class="{ zero: !r.members }">{{ r.members }}</td>
									<td class="truncate text-zinc-500" :title="(r.topics as string[]).join(', ')">{{ (r.topics as string[]).join(', ') || '—' }}</td>
								</tr>
							</template>
							<template v-else>
								<tr v-for="r in rows" :key="r.key" class="row cursor-default!">
									<td class="num">{{ r.nodeId }}</td>
									<td>
										<span class="flex min-w-0 items-center gap-2">
											<span class="truncate font-mono text-zinc-900">{{ r.host }}:{{ r.port }}</span>
											<span v-if="r.controller" class="badge flex items-center gap-1"><Crown class="size-3" />{{ t('kafka.controller') }}</span>
										</span>
									</td>
									<td class="text-zinc-500">{{ r.rack ?? '—' }}</td>
									<td class="num">{{ formatCount(r.leaders as number) }}</td>
									<td class="num">{{ formatCount(r.replicas as number) }}</td>
									<td class="num" :class="{ zero: !r.bytes }">{{ r.bytes === null ? '—' : formatBytes(r.bytes as number) }}</td>
								</tr>
							</template>
							<tr v-if="loaded && !rows.length">
								<td :colspan="columns.length" class="py-10 text-center text-zinc-400">{{ search ? t('kafka.noMatch') : t(`kafka.empty.${view}`) }}</td>
							</tr>
						</tbody>
					</table>
				</div>
				<div class="flex h-9 shrink-0 items-center gap-4 overflow-hidden border-t border-zinc-200 px-3 text-[11px] whitespace-nowrap text-zinc-500 tabular-nums">
					<template v-if="view === 'topic'">
						<span>{{ t('kafka.footer.messages', { n: formatCount(totals.messages) }) }}</span>
						<span v-if="totals.bytes !== null">{{ formatBytes(totals.bytes) }}</span>
						<button v-if="internalCount" type="button" class="ml-auto hover:text-zinc-900" @click="showInternal = !showInternal">
							{{ t(showInternal ? 'kafka.footer.hideInternal' : 'kafka.footer.showInternal', { n: internalCount }, internalCount) }}
						</button>
					</template>
					<template v-else-if="view === 'group'">
						<span class="font-medium text-zinc-700">{{ t('kafka.footer.lag', { n: formatCount(totals.lag) }) }}</span>
						<span v-if="totals.behind" class="flex items-center gap-1.5 text-amber-700"><span class="size-1.5 rounded-full bg-amber-500" />{{ t('kafka.footer.behind', { n: totals.behind }, totals.behind) }}</span>
					</template>
					<template v-else>
						<span v-if="clusterId" class="font-mono" data-selectable>{{ t('kafka.footer.cluster', { id: clusterId }) }}</span>
						<span v-if="controller">{{ t('kafka.footer.controller', { id: controller.nodeId }) }}</span>
					</template>
				</div>
			</div>

			<aside v-if="selected && view === selected.kind" class="relative flex max-w-[65%] shrink-0 flex-col border-l border-zinc-200" :style="{ width: `${panelSize.width.value}px` }">
				<div class="panel-edge" role="separator" aria-orientation="vertical" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
				<KafkaTopicPanel v-if="selected.kind === 'topic'" :connection="connection" :name="selected.name" :tick="tick" @changed="changed" @deleted="deleted" @close="pick(null)" @group="id => pick('group', id)" />
				<KafkaGroupPanel v-else :id="selected.name" :connection="connection" :tick="tick" @changed="changed" @close="pick(null)" @topic="name => pick('topic', name)" />
			</aside>
		</div>

		<KafkaCreateTopicDialog v-if="creating" :connection="connection" :topics="topics" :brokers="brokers.length" @close="creating = false" @created="created" />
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
	.action {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium whitespace-nowrap text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40;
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
	.badge {
		@apply shrink-0 rounded bg-zinc-100 px-1.5 py-px text-[10px] text-zinc-600;
	}
	.panel-edge {
		@apply absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-zinc-300/50 active:bg-zinc-400/50;
	}
</style>
