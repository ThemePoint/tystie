<script setup lang="ts">
	import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowDown, ArrowUp, Download, Ellipsis, Lock, Plus, RefreshCw, Search, Send, TriangleAlert, Upload } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { brokerNode, EXCHANGE_PREFIX, QUEUE_PREFIX, type BrokerExchangeRow, type BrokerNodeRow, type BrokerVhostLimits, type BrokerNodeKind, type BrokerQueueRow } from '../../../shared/broker';
	import { formatCount } from '../../format';
	import { useExplorer } from '../../composables/useExplorer';
	import { useTabs } from '../../composables/useTabs';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { cleanError } from '../query/useStatementRunner';
	import UiSelect from '../ui/UiSelect.vue';
	import BrokerConnections from './BrokerConnections.vue';
	import BrokerPolicies from './BrokerPolicies.vue';
	import BrokerShovels from './BrokerShovels.vue';
	import BrokerExchangePanel from './BrokerExchangePanel.vue';
	import BrokerQueuePanel from './BrokerQueuePanel.vue';
	import CreateNodeDialog from './CreateNodeDialog.vue';
	import PublishDialog from './PublishDialog.vue';
	import { formatRate, HEALTH_DOT, healthOf } from './brokerFormat';
	import { useContextMenu } from '../../composables/useContextMenu';
	import { useBrokerDefinitions } from '../../composables/useBrokerDefinitions';

	/**
	 * A RabbitMQ vhost at a glance: every queue (or exchange) in one sortable table with counts and
	 * rates, and the picked one in a panel on the right. The pick is the tab's table (`q:…`/`x:…`), so
	 * the explorer tree and the dashboard follow each other. Refreshes every 5 s while on screen.
	 */
	const props = defineProps<{ connection: Connection; tabKey: string; vhost: string; table: string }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const writable = computed(() => !props.connection.readOnly);

	/** What the tab points at: a queue or exchange opens its panel; a connection, policy or shovel (from the explorer) its tab. */
	const target = computed(() => (props.table ? brokerNode(props.table) : null));
	const selected = computed(() => (target.value && (target.value.kind === 'queue' || target.value.kind === 'exchange') ? { kind: target.value.kind, name: target.value.name } : null));
	type View = 'queue' | 'exchange' | 'connection' | 'policy' | 'link';
	const viewOf = (k: BrokerNodeKind): View => (k === 'shovel' ? 'link' : k);
	const kind = ref<View>(target.value ? viewOf(target.value.kind) : 'queue');
	const nodeKind = computed<'queue' | 'exchange'>(() => (kind.value === 'exchange' ? 'exchange' : 'queue'));
	/** The client connection to open in the Connections tab (picked in the explorer). */
	const focusConnection = computed(() => (target.value?.kind === 'connection' ? target.value.name : null));
	watch(
		target,
		node => {
			if (!node) return;
			kind.value = viewOf(node.kind);
			if (node.kind === 'policy') selectedPolicy.value = node.name;
		},
		{ flush: 'post' },
	);
	const { retarget } = useTabs();
	function pick(nodeKind: 'queue' | 'exchange' | null, name: string = '', vhost: string = props.vhost): void {
		// This tab follows the pick (in whichever pane it sits), instead of a new tab per clicked row.
		retarget(props.tabKey, { connectionId: props.connection.id, schema: vhost, table: nodeKind ? `${nodeKind === 'exchange' ? EXCHANGE_PREFIX : QUEUE_PREFIX}${name}` : '' });
	}

	// Definitions of the vhost as a file, and back (importing writes, so not on read-only connections).
	const { showContextMenu } = useContextMenu();
	const { openDefinitions } = useBrokerDefinitions();
	async function moreMenu(event: MouseEvent): Promise<void> {
		const choice = await showContextMenu(event, [
			{ id: 'export', label: t('broker.definitions.menuExport'), icon: Download },
			{ id: 'import', label: t('broker.definitions.menuImport'), icon: Upload, enabled: writable.value },
		]);
		if (choice === 'export' || choice === 'import') openDefinitions(props.connection.id, props.vhost, choice);
	}

	const vhosts = computed(() => (explorer.schemas.get(props.connection.id) ?? []).map(s => ({ value: s.name, label: s.name })));
	const vhost = computed({ get: () => props.vhost, set: v => pick(null, '', v) });

	// ---- data ----
	const queues = ref<BrokerQueueRow[]>([]);
	const exchanges = ref<BrokerExchangeRow[]>([]);
	const clientCount = ref<number>(0);
	const policyCount = ref<number>(0);
	/** Shovels plus federation links; null hides the tab (neither plugin is enabled). */
	const linkCount = ref<number | null>(null);
	const limits = ref<BrokerVhostLimits>({ maxQueues: null, maxConnections: null });
	const shovelsView = ref<InstanceType<typeof BrokerShovels> | null>(null);
	const version = ref<string>('');
	/** The policy picked in the Policies tab (also set when a queue's panel jumps to its policy). */
	const selectedPolicy = ref<string | null>(target.value?.kind === 'policy' ? target.value.name : null);
	const policiesView = ref<InstanceType<typeof BrokerPolicies> | null>(null);
	function openPolicy(name: string): void {
		kind.value = 'policy';
		selectedPolicy.value = name;
	}
	const nodes = ref<BrokerNodeRow[]>([]);
	const loaded = ref<boolean>(false);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	/** Counts up on every refresh, so the panel reloads with the table. */
	const tick = ref<number>(0);
	async function load(): Promise<void> {
		loading.value = true;
		const vh = props.vhost;
		try {
			const result = await window.api.connections.broker(props.connection.id, { op: 'overview', vhost: vh });
			if (result.op === 'overview' && vh === props.vhost) {
				queues.value = result.queues;
				exchanges.value = result.exchanges;
				clientCount.value = result.connections;
				nodes.value = result.nodes;
				policyCount.value = result.policies ?? 0;
				// `?? …`: a main process from before these fields (not restarted yet) leaves them out.
				linkCount.value = result.links ?? null;
				limits.value = result.limits ?? { maxQueues: null, maxConnections: null };
				if (result.links === null && kind.value === 'link') kind.value = 'queue';
				version.value = result.version;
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
		}, 5000);
	});
	onBeforeUnmount(() => clearInterval(timer));
	watch(
		() => [props.connection.id, props.vhost],
		() => {
			loaded.value = false;
			queues.value = [];
			exchanges.value = [];
			void load();
		},
	);
	/** Something changed the broker: new counts here and in the tree. */
	function changed(): void {
		void load();
		void explorer.refresh(props.connection.id);
	}
	function deleted(): void {
		pick(null);
		changed();
	}

	// ---- the table ----
	type Column = { key: string; label: string; numeric?: boolean; width?: string };
	const columns = computed<Column[]>(() =>
		kind.value === 'queue'
			? [
					{ key: 'name', label: t('broker.dashboard.name') },
					{ key: 'type', label: t('broker.dashboard.type'), width: 'w-20' },
					{ key: 'ready', label: t('broker.stats.ready'), numeric: true, width: 'w-18' },
					{ key: 'unacked', label: t('broker.stats.unacked'), numeric: true, width: 'w-28' },
					{ key: 'consumers', label: t('broker.stats.consumers'), numeric: true, width: 'w-22' },
					{ key: 'inRate', label: t('broker.dashboard.in'), numeric: true, width: 'w-16' },
					{ key: 'outRate', label: t('broker.dashboard.out'), numeric: true, width: 'w-16' },
				]
			: [
					{ key: 'name', label: t('broker.dashboard.name') },
					{ key: 'type', label: t('broker.dashboard.type'), width: 'w-20' },
					{ key: 'bindings', label: t('broker.bindings.title'), numeric: true, width: 'w-24' },
					{ key: 'inRate', label: t('broker.dashboard.in'), numeric: true, width: 'w-16' },
					{ key: 'outRate', label: t('broker.dashboard.routedShort'), numeric: true, width: 'w-24' },
				],
	);
	const sort = ref<{ key: string; desc: boolean }>({ key: 'name', desc: false });
	function sortBy(key: string, numeric?: boolean): void {
		sort.value = sort.value.key === key ? { key, desc: !sort.value.desc } : { key, desc: !!numeric };
	}
	const search = ref<string>('');
	type Row = (BrokerQueueRow | BrokerExchangeRow) & Record<string, unknown>;
	const rows = computed<Row[]>(() => {
		const needle = search.value.trim().toLowerCase();
		const list = (kind.value === 'queue' ? queues.value : exchanges.value) as Row[];
		const { key, desc } = sort.value;
		return list
			.filter(r => !needle || r.name.toLowerCase().includes(needle))
			.sort((a, b) => {
				const x = a[key];
				const y = b[key];
				const order = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
				return (desc ? -order : order) || a.name.localeCompare(b.name);
			});
	});
	/** Raised alarms block every publisher in the cluster until they clear. */
	const alarms = computed(() =>
		nodes.value.flatMap(n => [...(!n.running ? [t('broker.nodes.down', { node: n.name })] : []), ...(n.memoryAlarm ? [t('broker.nodes.memory', { node: n.name })] : []), ...(n.diskAlarm ? [t('broker.nodes.disk', { node: n.name })] : [])]),
	);
	/** A vhost limit that is (nearly) reached: past it the broker refuses new queues or connections with a terse error. */
	const limitWarnings = computed(() => {
		const out: string[] = [];
		const near = (used: number, max: number | null): boolean => max !== null && used >= Math.max(max * 0.9, max - 1);
		if (near(queues.value.length, limits.value.maxQueues)) out.push(t(queues.value.length >= limits.value.maxQueues! ? 'broker.limits.queuesReached' : 'broker.limits.queuesNear', { n: queues.value.length, max: limits.value.maxQueues }));
		if (near(clientCount.value, limits.value.maxConnections))
			out.push(t(clientCount.value >= limits.value.maxConnections! ? 'broker.limits.connectionsReached' : 'broker.limits.connectionsNear', { n: clientCount.value, max: limits.value.maxConnections }));
		return out;
	});
	const memory = computed(() => {
		const n = nodes.value.filter(x => x.memoryLimit);
		if (!n.length) return null;
		return Math.round(Math.max(...n.map(x => x.memoryUsed / x.memoryLimit)) * 100);
	});
	const isSelected = (r: Row): boolean => selected.value?.kind === kind.value && selected.value.name === r.name;

	/** Arrow keys move the pick through the table, Escape lets go of it. */
	function onKey(event: KeyboardEvent): void {
		if (kind.value === 'connection' || kind.value === 'policy' || kind.value === 'link') return;
		if (event.key === 'Escape' && selected.value) return pick(null);
		if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
		event.preventDefault();
		const index = rows.value.findIndex(isSelected);
		const next = rows.value[Math.max(0, Math.min(rows.value.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
		if (next) pick(nodeKind.value, next.name);
	}

	const totals = computed(() => ({
		ready: queues.value.reduce((n, q) => n + q.ready, 0),
		unacked: queues.value.reduce((n, q) => n + q.unacked, 0),
		consumers: queues.value.reduce((n, q) => n + q.consumers, 0),
		waiting: queues.value.filter(q => healthOf(q) === 'waiting').length,
	}));

	// ---- panel ----
	const listArea = ref<HTMLElement | null>(null);
	const panelSize = useSidePanel('brokerNode', listArea, 400);
	const publishing = ref<boolean>(false);
	const creating = ref<boolean>(false);
	function created(nodeKind: 'queue' | 'exchange', name: string): void {
		changed();
		pick(nodeKind, name);
	}
	const exchangeType = computed(() => (selected.value?.kind === 'exchange' ? exchanges.value.find(x => x.name === selected.value?.name)?.type : undefined));
</script>

<template>
	<div ref="root" class="flex h-full min-h-0 flex-col outline-none focus-visible:outline-none" tabindex="-1" @keydown="onKey">
		<!-- When narrow (e.g. with the Copilot open): button labels go first, then the filter shrinks, then the tabs scroll. -->
		<div class="@container flex h-10 shrink-0 items-stretch gap-1 border-b border-zinc-200 pr-2 pl-3">
			<div v-if="vhosts.length > 1" class="flex shrink-0 items-center pr-2">
				<UiSelect v-model="vhost" variant="quiet" :options="vhosts" :label="t('broker.dashboard.vhost')" />
			</div>
			<div class="tab-strip flex min-w-0 items-stretch gap-1 overflow-x-auto">
				<button
					v-for="k in (['queue', 'exchange', 'connection', 'policy', 'link'] as const).filter(k => k !== 'link' || linkCount !== null)"
					:key="k"
					type="button"
					role="tab"
					:aria-selected="kind === k"
					class="relative flex shrink-0 items-center gap-1.5 px-2 text-xs transition-colors"
					:class="kind === k ? 'font-medium text-zinc-900' : 'text-zinc-500 hover:text-zinc-900'"
					@click="kind = k"
				>
					{{ t(`broker.dashboard.tabs.${k}`) }}
					<span class="rounded px-1 text-[11px] font-normal tabular-nums" :class="kind === k ? 'bg-zinc-900 text-white' : 'bg-zinc-100 text-zinc-600'">{{
						k === 'queue' ? queues.length : k === 'exchange' ? exchanges.length : k === 'connection' ? clientCount : k === 'policy' ? policyCount : linkCount
					}}</span>
					<span v-if="kind === k" class="absolute inset-x-1 bottom-0 h-0.5 rounded-full bg-zinc-900" />
				</button>
			</div>
			<div class="ml-auto flex shrink-0 items-center gap-1.5 pl-2">
				<label class="relative flex w-24 items-center @2xl:w-36 @4xl:w-44">
					<Search class="pointer-events-none absolute left-2 size-3.5 text-zinc-400" />
					<input
						v-model="search"
						type="search"
						class="h-7 w-full rounded-md border border-zinc-200 bg-white pr-2 pl-7 text-xs outline-none placeholder:text-zinc-400 focus:border-zinc-400"
						:placeholder="t('broker.dashboard.search')"
						spellcheck="false"
						@keydown.esc.stop="search = ''"
					/>
				</label>
				<button type="button" class="icon-button" :title="`${t('broker.refresh')} · ${t('broker.dashboard.auto')}`" @click="load()"><RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" /></button>
				<button type="button" class="icon-button" :title="t('broker.definitions.more')" :aria-label="t('broker.definitions.more')" aria-haspopup="menu" @click="moreMenu"><Ellipsis class="size-3.5" /></button>
				<button
					v-if="writable && kind !== 'connection'"
					type="button"
					class="action"
					:title="t(kind === 'queue' ? 'broker.create.queueTitle' : kind === 'exchange' ? 'broker.create.exchangeTitle' : kind === 'link' ? 'broker.shovels.newTitle' : 'broker.policies.newTitle')"
					@click="kind === 'policy' ? policiesView?.create() : kind === 'link' ? shovelsView?.create() : (creating = true)"
				>
					<Plus class="size-3.5" /><span class="hidden @3xl:inline">{{
						t(kind === 'queue' ? 'broker.create.queueButton' : kind === 'exchange' ? 'broker.create.exchangeButton' : kind === 'link' ? 'broker.shovels.button' : 'broker.policies.button')
					}}</span>
				</button>
				<button v-if="writable && (kind === 'queue' || kind === 'exchange')" type="button" class="action" :disabled="!selected" :title="selected ? t('broker.publish.open') : t('broker.dashboard.publishHint')" @click="publishing = true"
					><Send class="size-3.5" /><span class="hidden @3xl:inline">{{ t('broker.publish.open') }}</span></button
				>
				<span v-if="!writable" class="flex h-7 items-center gap-1.5 rounded-md bg-zinc-100 px-2 text-xs text-zinc-600" :title="t('broker.dashboard.readOnlyHint')"
					><Lock class="size-3" /><span class="hidden @3xl:inline">{{ t('broker.dashboard.readOnly') }}</span></span
				>
			</div>
		</div>

		<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>

		<p v-for="a in alarms" :key="a" class="flex shrink-0 items-center gap-2 border-b border-zinc-200 bg-danger-soft px-4 py-2 text-xs text-danger"><TriangleAlert class="size-3.5 shrink-0" />{{ a }}</p>

		<p v-for="w in limitWarnings" :key="w" class="flex shrink-0 items-center gap-2 border-b border-zinc-200 bg-amber-50 px-4 py-2 text-xs text-amber-800"><TriangleAlert class="size-3.5 shrink-0" />{{ w }}</p>

		<BrokerShovels v-if="kind === 'link'" ref="shovelsView" :connection="connection" :vhost="vhost" :tick="tick" :search="search" :queues="queues" :exchanges="exchanges" @changed="load" @open="(k, n) => pick(k, n)" />
		<BrokerPolicies
			v-else-if="kind === 'policy'"
			ref="policiesView"
			v-model:selected="selectedPolicy"
			:connection="connection"
			:vhost="vhost"
			:tick="tick"
			:search="search"
			:queues="queues"
			:exchanges="exchanges"
			:version="version"
			@changed="load"
			@open="(k, n) => pick(k, n)"
		/>
		<div v-else ref="listArea" class="flex min-h-0 flex-1">
			<div class="flex min-w-0 flex-1 flex-col">
				<BrokerConnections v-if="kind === 'connection'" :connection="connection" :vhost="vhost" :tick="tick" :search="search" :focus="focusConnection" @changed="load" />
				<div v-else class="min-h-0 flex-1 overflow-auto">
					<!-- A floor for the width, so the name column never shrinks to nothing next to the panel. -->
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
							<tr v-for="r in rows" :key="r.name" class="row" :class="{ selected: isSelected(r) }" :aria-selected="isSelected(r)" @click="pick(nodeKind, r.name)">
								<td>
									<span class="flex min-w-0 items-center gap-2">
										<span v-if="kind === 'queue'" class="size-1.5 shrink-0 rounded-full" :class="HEALTH_DOT[healthOf(r as BrokerQueueRow)]" :title="t(`broker.dashboard.health.${healthOf(r as BrokerQueueRow)}`)" />
										<span class="truncate font-medium text-zinc-900">{{ r.name }}</span>
									</span>
								</td>
								<td class="text-zinc-500">{{ r.type }}</td>
								<template v-if="kind === 'queue'">
									<td class="num" :class="{ zero: !r.ready, 'text-amber-700!': healthOf(r as BrokerQueueRow) === 'waiting' }">{{ formatCount(r.ready as number) }}</td>
									<td class="num" :class="{ zero: !r.unacked }">{{ formatCount(r.unacked as number) }}</td>
									<td class="num" :class="{ zero: !r.consumers }">{{ formatCount(r.consumers as number) }}</td>
								</template>
								<td v-else class="num" :class="{ zero: !r.bindings }">{{ formatCount(r.bindings as number) }}</td>
								<td class="num" :class="{ zero: !r.inRate }">{{ formatRate(r.inRate) }}</td>
								<td class="num" :class="{ zero: !r.outRate }">{{ formatRate(r.outRate) }}</td>
							</tr>
							<tr v-if="loaded && !rows.length">
								<td :colspan="columns.length" class="py-10 text-center text-zinc-400">
									{{ search ? t('broker.dashboard.noMatch') : t(kind === 'queue' ? 'broker.dashboard.noQueues' : 'broker.dashboard.noExchanges') }}
								</td>
							</tr>
						</tbody>
					</table>
				</div>
				<div class="flex h-9 shrink-0 items-center gap-4 overflow-hidden border-t border-zinc-200 px-3 text-[11px] whitespace-nowrap text-zinc-500 tabular-nums">
					<span>{{ t('broker.dashboard.readyN', { n: formatCount(totals.ready) }) }}</span>
					<span>{{ t('broker.dashboard.unackedN', { n: formatCount(totals.unacked) }) }}</span>
					<span>{{ t('broker.dashboard.consumersN', { n: formatCount(totals.consumers) }, totals.consumers) }}</span>
					<span v-if="totals.waiting" class="flex items-center gap-1.5 text-amber-700"><span class="size-1.5 rounded-full bg-amber-500" />{{ t('broker.dashboard.waitingN', { n: totals.waiting }, totals.waiting) }}</span>
					<span v-if="limits.maxQueues !== null" class="shrink-0">{{ t('broker.limits.footer', { n: queues.length, max: limits.maxQueues }) }}</span>
					<span v-if="memory !== null" class="ml-auto shrink-0" :title="nodes.map(n => n.name).join(', ')">{{ t('broker.nodes.memoryUse', { n: memory }) }}</span>
				</div>
			</div>

			<aside v-if="selected && kind !== 'connection'" class="relative flex max-w-[60%] shrink-0 flex-col border-l border-zinc-200" :style="{ width: `${panelSize.width.value}px` }">
				<div class="panel-edge" role="separator" aria-orientation="vertical" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
				<BrokerQueuePanel
					v-if="selected?.kind === 'queue'"
					:connection="connection"
					:vhost="vhost"
					:name="selected.name"
					:tick="tick"
					:queues="queues"
					:exchanges="exchanges"
					@changed="changed"
					@deleted="deleted"
					@close="pick(null)"
					@policy="openPolicy"
				/>
				<BrokerExchangePanel v-else :connection="connection" :vhost="vhost" :name="selected.name" :tick="tick" :queues="queues" :exchanges="exchanges" @changed="changed" @deleted="deleted" @close="pick(null)" @open="(k, n) => pick(k, n)" />
			</aside>
		</div>

		<CreateNodeDialog v-if="creating" :connection="connection" :vhost="vhost" :kind="nodeKind" :queues="queues" :exchanges="exchanges" @close="creating = false" @created="created" />
		<PublishDialog
			v-if="publishing && selected"
			:connection="connection"
			:vhost="vhost"
			:exchange="selected.kind === 'exchange' ? selected.name : ''"
			:routing-key="selected.kind === 'queue' ? selected.name : undefined"
			:exchange-type="exchangeType"
			@close="publishing = false"
			@sent="load"
		/>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	/* The tabs scroll sideways when there is no room, without a visible scrollbar. */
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
	.panel-edge {
		@apply absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-zinc-300/50 active:bg-zinc-400/50;
	}
</style>
