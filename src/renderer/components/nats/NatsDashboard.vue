<script setup lang="ts">
	import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowDown, ArrowUp, Lock, MessageSquareReply, RefreshCw, Search, Send } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { NATS_SCHEMA, natsNode, natsTable, type NatsAccountInfo, type NatsKvRow, type NatsNodeKind, type NatsObjectStoreRow, type NatsServerInfo, type NatsStreamRow } from '../../../shared/nats';
	import { formatBytes, formatCount } from '../../format';
	import { useExplorer } from '../../composables/useExplorer';
	import { useTabs } from '../../composables/useTabs';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { cleanError } from '../query/useStatementRunner';
	import { formatStamp } from '../kafka/kafkaFormat';
	import NatsCoreView from './NatsCoreView.vue';
	import NatsKvPanel from './NatsKvPanel.vue';
	import NatsObjectPanel from './NatsObjectPanel.vue';
	import NatsSendDialog from './NatsSendDialog.vue';
	import NatsStreamPanel from './NatsStreamPanel.vue';
	import { ageText } from './natsFormat';

	/**
	 * A NATS server at a glance: JetStream streams, key/value buckets and object stores in sortable
	 * tables (the picked one in a panel on the right), and the server with its live subscription. The
	 * pick is the tab's table (`s:…`, `k:…`, `o:…`, `@core`), so the explorer and the dashboard follow
	 * each other. Refreshes every 10 s while on screen.
	 */
	const props = defineProps<{ connection: Connection; tabKey: string; table: string }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const writable = computed(() => !props.connection.readOnly);

	type View = NatsNodeKind;
	const selected = computed(() => (props.table ? natsNode(props.table) : null));
	const view = ref<View>(selected.value?.kind ?? 'stream');
	watch(selected, node => node && (view.value = node.kind), { flush: 'post' });
	const { retarget } = useTabs();
	function pick(kind: NatsNodeKind | null, name: string = ''): void {
		retarget(props.tabKey, { connectionId: props.connection.id, schema: NATS_SCHEMA, table: kind ? natsTable(kind, name) : '' });
	}
	function show(kind: View): void {
		view.value = kind;
		if (kind === 'core') pick('core');
	}

	// ---- data ----
	const server = ref<NatsServerInfo | null>(null);
	const account = ref<NatsAccountInfo | null>(null);
	const streams = ref<NatsStreamRow[]>([]);
	const kv = ref<NatsKvRow[]>([]);
	const objects = ref<NatsObjectStoreRow[]>([]);
	const jetstreamError = ref<string | null>(null);
	const loaded = ref<boolean>(false);
	const loading = ref<boolean>(false);
	const error = ref<string>('');
	const tick = ref<number>(0);
	async function load(): Promise<void> {
		loading.value = true;
		const id = props.connection.id;
		try {
			const result = await window.api.connections.nats(id, { op: 'overview' });
			if (result.op === 'overview' && id === props.connection.id) {
				server.value = result.server;
				account.value = result.account;
				streams.value = result.streams;
				kv.value = result.kv;
				objects.value = result.objects;
				jetstreamError.value = result.jetstreamError;
				// Without JetStream only the server view has something to show.
				if (!loaded.value && !result.server.jetstream && !selected.value) view.value = 'core';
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
	function changed(): void {
		void load();
		void explorer.refresh(props.connection.id);
	}

	// ---- the table ----
	const showBacking = ref<boolean>(false);
	const backingCount = computed(() => streams.value.filter(s => s.backing).length);
	type Column = { key: string; label: string; numeric?: boolean; width?: string };
	const columns = computed<Column[]>(() =>
		view.value === 'stream'
			? [
					{ key: 'name', label: t('nats.columns.stream') },
					{ key: 'subjects', label: t('nats.columns.subjects'), width: 'w-44' },
					{ key: 'messages', label: t('nats.columns.messages'), numeric: true, width: 'w-28' },
					{ key: 'bytes', label: t('nats.columns.size'), numeric: true, width: 'w-22' },
					{ key: 'consumers', label: t('nats.columns.consumers'), numeric: true, width: 'w-24' },
					{ key: 'lastTs', label: t('nats.columns.last'), numeric: true, width: 'w-40' },
				]
			: view.value === 'kv'
				? [
						{ key: 'bucket', label: t('nats.columns.bucket') },
						{ key: 'values', label: t('nats.columns.values'), numeric: true, width: 'w-28' },
						{ key: 'bytes', label: t('nats.columns.size'), numeric: true, width: 'w-22' },
						{ key: 'history', label: t('nats.columns.history'), numeric: true, width: 'w-22' },
						{ key: 'ttlMs', label: t('nats.columns.ttl'), numeric: true, width: 'w-24' },
						{ key: 'storage', label: t('nats.columns.storage'), width: 'w-24' },
					]
				: [
						{ key: 'bucket', label: t('nats.columns.bucket') },
						{ key: 'description', label: t('nats.columns.description'), width: 'w-56' },
						{ key: 'bytes', label: t('nats.columns.size'), numeric: true, width: 'w-24' },
						{ key: 'ttlMs', label: t('nats.columns.ttl'), numeric: true, width: 'w-24' },
						{ key: 'storage', label: t('nats.columns.storage'), width: 'w-24' },
					],
	);
	type Sortable = Exclude<View, 'core'>;
	const sorts = ref<Record<Sortable, { key: string; desc: boolean }>>({ stream: { key: 'name', desc: false }, kv: { key: 'bucket', desc: false }, object: { key: 'bucket', desc: false } });
	const sort = computed(() => sorts.value[view.value === 'core' ? 'stream' : view.value]);
	function sortBy(key: string, numeric?: boolean): void {
		if (view.value === 'core') return;
		sorts.value[view.value] = sort.value.key === key ? { key, desc: !sort.value.desc } : { key, desc: !!numeric };
	}
	const search = ref<string>('');
	type Row = Record<string, unknown> & { key: string };
	const rows = computed<Row[]>(() => {
		const needle = search.value.trim().toLowerCase();
		const list: Row[] =
			view.value === 'stream'
				? streams.value.filter(s => showBacking.value || !s.backing || selected.value?.name === s.name).map(s => ({ ...s, key: s.name }))
				: view.value === 'kv'
					? kv.value.map(b => ({ ...b, key: b.bucket }))
					: view.value === 'object'
						? objects.value.map(b => ({ ...b, key: b.bucket }))
						: [];
		const { key, desc } = sort.value;
		const value = (r: Row): unknown => (key === 'subjects' ? (r.subjects as string[]).join(',') : key === 'ttlMs' && r.ttlMs === 0 ? Infinity : r[key]);
		return list
			.filter(r => !needle || r.key.toLowerCase().includes(needle) || (view.value === 'stream' && (r.subjects as string[]).some(s => s.toLowerCase().includes(needle))))
			.sort((a, b) => {
				const x = value(a);
				const y = value(b);
				if ((x === null) !== (y === null)) return x === null ? 1 : -1;
				const order = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
				return (desc ? -order : order) || a.key.localeCompare(b.key);
			});
	});
	const isSelected = (r: Row): boolean => !!selected.value && selected.value.kind === view.value && selected.value.name === r.key;

	function onKey(event: KeyboardEvent): void {
		if (view.value === 'core' || (event.target as HTMLElement | null)?.closest('input, textarea, select, [contenteditable]')) return;
		if (event.key === 'Escape' && selected.value) return pick(null);
		if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
		event.preventDefault();
		const index = rows.value.findIndex(isSelected);
		const next = rows.value[Math.max(0, Math.min(rows.value.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))];
		if (next) pick(view.value, next.key);
	}

	const totals = computed(() => {
		const own = streams.value.filter(s => !s.backing);
		return { messages: own.reduce((n, s) => n + s.messages, 0), bytes: own.reduce((n, s) => n + s.bytes, 0), values: kv.value.reduce((n, b) => n + b.values, 0) };
	});
	const counts = computed<Record<View, number | null>>(() => ({ stream: streams.value.filter(s => !s.backing).length, kv: kv.value.length, object: objects.value.length, core: null }));
	const jetstreamOff = computed(() => loaded.value && !!server.value && !server.value.jetstream);

	// ---- panel ----
	const listArea = ref<HTMLElement | null>(null);
	const panelSize = useSidePanel('natsNode', listArea, 480);
	const sending = ref<'publish' | 'request' | null>(null);
</script>

<template>
	<div ref="root" class="flex h-full min-h-0 flex-col outline-none focus-visible:outline-none" tabindex="-1" @keydown="onKey">
		<div class="@container flex h-10 shrink-0 items-stretch gap-1 border-b border-zinc-200 pr-2 pl-3">
			<div class="tab-strip flex min-w-0 items-stretch gap-1 overflow-x-auto">
				<button
					v-for="k in ['stream', 'kv', 'object', 'core'] as const"
					:key="k"
					type="button"
					role="tab"
					:aria-selected="view === k"
					class="relative flex shrink-0 items-center gap-1.5 px-2 text-xs transition-colors"
					:class="view === k ? 'font-medium text-zinc-900' : 'text-zinc-500 hover:text-zinc-900'"
					@click="show(k)"
				>
					{{ t(`nats.tabs.${k}`) }}
					<span v-if="counts[k] !== null" class="rounded px-1 text-[11px] font-normal tabular-nums" :class="view === k ? 'bg-zinc-900 text-white' : 'bg-zinc-100 text-zinc-600'">{{ counts[k] }}</span>
					<span v-if="view === k" class="absolute inset-x-1 bottom-0 h-0.5 rounded-full bg-zinc-900" />
				</button>
			</div>
			<div class="ml-auto flex shrink-0 items-center gap-1.5 pl-2">
				<label v-if="view !== 'core'" class="relative flex w-24 items-center @2xl:w-36 @4xl:w-44">
					<Search class="pointer-events-none absolute left-2 size-3.5 text-zinc-400" />
					<input
						v-model="search"
						type="search"
						class="h-7 w-full rounded-md border border-zinc-200 bg-white pr-2 pl-7 text-xs outline-none placeholder:text-zinc-400 focus:border-zinc-400"
						:placeholder="t('nats.search')"
						spellcheck="false"
						@keydown.esc.stop="search = ''"
					/>
				</label>
				<button type="button" class="icon-button" :title="`${t('nats.refresh')} · ${t('nats.auto')}`" @click="load()"><RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" /></button>
				<template v-if="writable">
					<button type="button" class="action" :title="t('nats.send.publishTitle')" @click="sending = 'publish'"
						><Send class="size-3.5" /><span class="hidden @3xl:inline">{{ t('nats.send.publish') }}</span></button
					>
					<button type="button" class="action" :title="t('nats.send.requestTitle')" @click="sending = 'request'">
						<MessageSquareReply class="size-3.5" /><span class="hidden @3xl:inline">{{ t('nats.send.request') }}</span>
					</button>
				</template>
				<span v-else class="flex h-7 items-center gap-1.5 rounded-md bg-zinc-100 px-2 text-xs text-zinc-600" :title="t('nats.readOnlyHint')"
					><Lock class="size-3" /><span class="hidden @3xl:inline">{{ t('nats.readOnly') }}</span></span
				>
			</div>
		</div>

		<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<p v-if="view !== 'core' && jetstreamOff" class="shrink-0 border-b border-zinc-200 bg-amber-50 px-4 py-2 text-xs text-amber-800">{{ t('nats.jetstreamOff') }}</p>
		<p v-else-if="view !== 'core' && jetstreamError" class="shrink-0 border-b border-zinc-200 bg-amber-50 px-4 py-2 text-xs text-amber-800" data-selectable>{{ t('nats.jetstreamError', { message: jetstreamError }) }}</p>

		<NatsCoreView v-if="view === 'core'" :connection="connection" :server="server" :account="account" :tick="tick" class="min-h-0 flex-1" />
		<div v-else ref="listArea" class="flex min-h-0 flex-1">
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
							<template v-if="view === 'stream'">
								<tr v-for="r in rows" :key="r.key" class="row" :class="{ selected: isSelected(r) }" :aria-selected="isSelected(r)" @click="pick('stream', r.key)">
									<td>
										<span class="flex min-w-0 items-center gap-2">
											<span class="size-1.5 shrink-0 rounded-full" :class="(r.messages as number) ? 'bg-emerald-500' : 'bg-zinc-300'" />
											<span class="truncate font-medium" :class="r.backing ? 'text-zinc-500' : 'text-zinc-900'">{{ r.key }}</span>
											<span v-if="r.storage === 'memory'" class="badge">{{ t('nats.memory') }}</span>
											<span v-if="r.retention !== 'limits'" class="badge">{{ t(`nats.retention.${r.retention}`) }}</span>
											<span v-if="r.sealed" class="badge">{{ t('nats.sealed') }}</span>
										</span>
									</td>
									<td class="truncate font-mono text-zinc-500" :title="(r.subjects as string[]).join(', ')">{{ (r.subjects as string[]).join(', ') || '—' }}</td>
									<td class="num" :class="{ zero: !r.messages }">{{ formatCount(r.messages as number) }}</td>
									<td class="num" :class="{ zero: !r.bytes }">{{ formatBytes(r.bytes as number) }}</td>
									<td class="num" :class="{ zero: !r.consumers }">{{ r.consumers }}</td>
									<td class="num text-zinc-500!">{{ r.lastTs ? formatStamp(r.lastTs as number) : '—' }}</td>
								</tr>
							</template>
							<template v-else-if="view === 'kv'">
								<tr v-for="r in rows" :key="r.key" class="row" :class="{ selected: isSelected(r) }" :aria-selected="isSelected(r)" @click="pick('kv', r.key)">
									<td>
										<span class="flex min-w-0 items-center gap-2">
											<span class="truncate font-medium text-zinc-900">{{ r.key }}</span>
											<span v-if="(r.replicas as number) > 1" class="badge">R{{ r.replicas }}</span>
										</span>
									</td>
									<td class="num" :class="{ zero: !r.values }">{{ formatCount(r.values as number) }}</td>
									<td class="num" :class="{ zero: !r.bytes }">{{ formatBytes(r.bytes as number) }}</td>
									<td class="num">{{ r.history }}</td>
									<td class="num text-zinc-500!">{{ ageText(r.ttlMs as number, t('nats.forever')) }}</td>
									<td class="text-zinc-500">{{ t(`nats.storage.${r.storage}`) }}</td>
								</tr>
							</template>
							<template v-else>
								<tr v-for="r in rows" :key="r.key" class="row" :class="{ selected: isSelected(r) }" :aria-selected="isSelected(r)" @click="pick('object', r.key)">
									<td>
										<span class="flex min-w-0 items-center gap-2">
											<span class="truncate font-medium text-zinc-900">{{ r.key }}</span>
											<span v-if="r.sealed" class="badge">{{ t('nats.sealed') }}</span>
										</span>
									</td>
									<td class="truncate text-zinc-500" :title="String(r.description)">{{ r.description || '—' }}</td>
									<td class="num" :class="{ zero: !r.bytes }">{{ formatBytes(r.bytes as number) }}</td>
									<td class="num text-zinc-500!">{{ ageText(r.ttlMs as number, t('nats.forever')) }}</td>
									<td class="text-zinc-500">{{ t(`nats.storage.${r.storage}`) }}</td>
								</tr>
							</template>
							<tr v-if="loaded && !rows.length && !jetstreamOff">
								<td :colspan="columns.length" class="py-10 text-center text-zinc-400">{{ search ? t('nats.noMatch') : t(`nats.empty.${view}`) }}</td>
							</tr>
						</tbody>
					</table>
				</div>
				<div class="flex h-9 shrink-0 items-center gap-4 overflow-hidden border-t border-zinc-200 px-3 text-[11px] whitespace-nowrap text-zinc-500 tabular-nums">
					<template v-if="view === 'stream'">
						<span>{{ t('nats.footer.messages', { n: formatCount(totals.messages) }) }}</span>
						<span>{{ formatBytes(totals.bytes) }}</span>
						<span v-if="account">{{ t('nats.footer.account', { storage: formatBytes(account.storage), memory: formatBytes(account.memory) }) }}</span>
						<button v-if="backingCount" type="button" class="ml-auto hover:text-zinc-900" @click="showBacking = !showBacking">
							{{ t(showBacking ? 'nats.footer.hideBacking' : 'nats.footer.showBacking', { n: backingCount }, backingCount) }}
						</button>
					</template>
					<span v-else-if="view === 'kv'">{{ t('nats.footer.values', { n: formatCount(totals.values) }) }}</span>
					<span v-else>{{ formatBytes(objects.reduce((n, o) => n + o.bytes, 0)) }}</span>
				</div>
			</div>

			<aside v-if="selected && selected.kind !== 'core' && view === selected.kind" class="relative flex max-w-[65%] shrink-0 flex-col border-l border-zinc-200" :style="{ width: `${panelSize.width.value}px` }">
				<div class="panel-edge" role="separator" aria-orientation="vertical" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
				<NatsStreamPanel v-if="selected.kind === 'stream'" :connection="connection" :name="selected.name" :tick="tick" @changed="changed" @close="pick(null)" />
				<NatsKvPanel v-else-if="selected.kind === 'kv'" :connection="connection" :bucket="selected.name" :row="kv.find(b => b.bucket === selected!.name) ?? null" @changed="changed" @close="pick(null)" />
				<NatsObjectPanel v-else :connection="connection" :bucket="selected.name" :row="objects.find(b => b.bucket === selected!.name) ?? null" :tick="tick" @close="pick(null)" />
			</aside>
		</div>

		<NatsSendDialog v-if="sending" :connection="connection" :mode="sending" :jetstream-on="!!server?.jetstream" @close="sending = null" @sent="changed" />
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
