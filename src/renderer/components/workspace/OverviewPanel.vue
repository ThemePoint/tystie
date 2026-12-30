<script setup lang="ts">
	import { computed, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check, ChevronRight } from 'lucide-vue-next';
	import { dialectOf, getCloudProvider, getPlatform, isKvStore } from '../../../shared/platforms';
	import KvOverviewCard from '../kv/KvOverviewCard.vue';
	import SearchOverviewCard from '../search/SearchOverviewCard.vue';
	import { ensureSearchServer, searchServerOf } from '../search/useSearchServer';
	import { ensureKvServer, kvServerOf } from '../kv/useKvServer';
	import { KV_TONE, useKvFormat } from '../kv/kvFormat';
	import { hasPerformance } from '../../../shared/performance';
	import type { Connection, ConnectionProxy } from '../../../shared/ipc';
	import { useExplorer } from '../../composables/useExplorer';
	import { ensureInsights, insightsJump, insightsOf } from '../../composables/useConnectionInsights';
	import { formatBytes, formatCount, formatDuration, formatPercent } from '../../format';
	import { attention, type AttentionItem } from './attention';
	import NotConnected from './NotConnected.vue';
	import SearchClusterCard from './SearchClusterCard.vue';
	import VectorOverviewCard from './VectorOverviewCard.vue';
	import GridClusterCard from './GridClusterCard.vue';
	import LokiStatusCard from './LokiStatusCard.vue';
	import KinesisStreamsCard from './KinesisStreamsCard.vue';
	import BigtableOverviewCard from '../bigtable/BigtableOverviewCard.vue';
	import TrinoClusterCard from './TrinoClusterCard.vue';
	import SpannerInstanceCard from './SpannerInstanceCard.vue';
	import PlatformInfoSections from './PlatformInfoSections.vue';
	import { hasPlatformInfo, type InfoAttention } from '../../../shared/platformInfo';
	import { ensurePlatformInfo, platformInfoOf } from '../../composables/usePlatformInfo';

	/**
	 * The overview: what needs attention right now (each line leads to its cause), the largest tables and
	 * how the connection is made. Reads the session list and the statistics once, on open.
	 */
	const props = defineProps<{ connection: Connection }>();
	const { t, te } = useI18n();
	const { statusOf, sessions, schemas, selectTable } = useExplorer();

	const status = computed(() => statusOf(props.connection.id));
	const session = computed(() => sessions.get(props.connection.id));
	const insights = computed(() => insightsOf(props.connection.id));
	/** Memcached, etcd, Consul: their own server numbers and findings instead of sessions and statistics. */
	const kv = computed(() => isKvStore(props.connection.engine));
	const kvServer = computed(() => kvServerOf(props.connection.id));
	const { attentionLabel } = useKvFormat();
	/** Meilisearch, Typesense, Solr, CouchDB: their findings (failed tasks, replicas down) come with the overview's numbers. */
	const rest = computed(() => dialectOf(props.connection.engine) === 'rest');
	const searchServer = computed(() => searchServerOf(props.connection.id));
	const { attentionLabel: searchLabel } = useKvFormat('searchPlatforms');
	const showsSessions = computed(() => getPlatform(props.connection.engine).kind === 'server' && !kv.value && props.connection.engine !== 'bigtable');
	const showsReport = computed(() => hasPerformance(props.connection.engine));
	/** QuestDB, CrateDB, Materialize, Redpanda, …: their findings (WAL suspended, shards unassigned) and sections. */
	const info = computed(() => hasPlatformInfo(props.connection.engine));
	const platformInfo = computed(() => platformInfoOf(props.connection.id));
	const checks = computed(() => showsSessions.value || showsReport.value || kv.value || rest.value || info.value);

	watch(
		[status, () => props.connection.id],
		() => {
			if (status.value === 'connected' && kv.value) ensureKvServer(props.connection.id, { overview: true });
			else if (status.value === 'connected') ensureInsights(props.connection.id, { sessions: showsSessions.value, report: showsReport.value });
			if (status.value === 'connected' && rest.value) ensureSearchServer(props.connection.id);
			if (status.value === 'connected' && info.value) ensurePlatformInfo(props.connection.id);
		},
		{ immediate: true },
	);

	// ---- needs attention ----

	const items = computed(() => attention(insights.value.sessions, insights.value.report));
	const checking = computed(
		() =>
			(showsSessions.value && !insights.value.sessionsAt && insights.value.loadingSessions) ||
			(showsReport.value && !insights.value.reportAt && insights.value.loadingReport) ||
			(kv.value && !kvServer.value.overviewAt && kvServer.value.loadingOverview) ||
			(rest.value && !searchServer.value.at && searchServer.value.loading) ||
			(info.value && !platformInfo.value.at && platformInfo.value.loading),
	);
	const kvItems = computed(() => (kv.value ? (kvServer.value.overview?.attention ?? []) : []));
	const searchItems = computed(() => (rest.value ? (searchServer.value.overview?.attention ?? []) : []));
	const infoItems = computed(() => (info.value ? (platformInfo.value.info?.attention ?? []) : []));
	const infoLabel = (item: InfoAttention): string => (te(`compat.info.attention.${item.kind}`) ? t(`compat.info.attention.${item.kind}`, { n: formatCount(item.n) }, item.n) : item.kind);
	/** To the section the finding comes from: on this page, or on the sessions tab (loads, streaming jobs). */
	function goInfo(item: InfoAttention): void {
		const section = platformInfo.value.info?.sections.find(s => s.id === item.section);
		if (!section) return;
		if (section.place === 'activity') return void (insightsJump.value = { section: 'activity', sessions: [], anchor: section.id, connectionId: props.connection.id });
		document.querySelector(`[data-info-section="${CSS.escape(section.id)}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
	}
	/** Failed tasks lead to them on the activity tab; the rest to the numbers below. */
	const goSearch = (sessions: string[] | undefined): void => {
		if (sessions?.length) insightsJump.value = { section: 'activity', sessions, connectionId: props.connection.id };
	};
	const goKv = (): void => void (insightsJump.value = { section: 'performance', view: 'server', connectionId: props.connection.id });
	// A server without a session list (main says so) simply has nothing to check there.
	const failures = computed(() =>
		[
			showsSessions.value && !insights.value.sessions ? insights.value.sessionsError : '',
			showsReport.value && !insights.value.report ? insights.value.reportError : '',
			kv.value && !kvServer.value.overview ? kvServer.value.overviewError : '',
			rest.value && !searchServer.value.overview ? searchServer.value.error : '',
			info.value && !platformInfo.value.info ? platformInfo.value.error : '',
		].filter(e => e && !/no session list/i.test(e)),
	);
	const loadedAt = computed(() => {
		const times = [insights.value.sessionsAt, insights.value.reportAt, kv.value ? kvServer.value.overviewAt : null, rest.value ? searchServer.value.at : null, info.value ? platformInfo.value.at : null].filter((d): d is Date => !!d);
		return times.length ? new Date(Math.max(...times.map(d => d.getTime()))) : null;
	});

	function label(item: AttentionItem): string {
		if (item.kind === 'connections' || item.kind === 'cacheHit') return t(`connPage.attention.${item.kind}`);
		return t(`connPage.attention.${item.kind}`, { n: item.n }, item.n);
	}
	function detail(item: AttentionItem): string {
		switch (item.kind) {
			case 'blocked':
				return t('connPage.attention.blockedValue', { time: formatDuration(item.value) });
			case 'longRunning':
			case 'idleInTransaction':
				return t('connPage.attention.longest', { time: formatDuration(item.value) });
			case 'connections':
				return t('connPage.attention.connectionsValue', { used: formatCount(item.n), max: formatCount(item.max ?? 0) });
			case 'cacheHit':
				return formatPercent(item.value ?? 0);
			case 'unusedIndexes':
			case 'duplicateIndexes':
				return item.value === undefined ? '' : formatBytes(item.value);
			case 'deadRows':
				return t('connPage.attention.deadRowsValue', { rows: formatCount(item.value ?? 0), name: item.name ?? '' });
		}
		return '';
	}
	const TONE: Record<AttentionItem['tone'], string> = { danger: 'bg-rose-500', warn: 'bg-amber-500', quiet: 'bg-zinc-300' };
	const go = (item: AttentionItem): void => void (insightsJump.value = { ...item.jump, connectionId: props.connection.id });

	// ---- largest tables ----

	const largest = computed(() =>
		(schemas.get(props.connection.id) ?? [])
			.flatMap(schema => schema.tables.filter(table => table.kind === 'table').map(table => ({ ...table, schema: schema.name })))
			.filter(table => table.sizeBytes > 0)
			.sort((a, b) => b.sizeBytes - a.sizeBytes)
			.slice(0, 8),
	);
	const largestMax = computed(() => largest.value[0]?.sizeBytes || 1);
	const showSchema = computed(() => dialectOf(props.connection.engine) !== 'sqlite');

	// ---- connection details ----

	/** The tunnel in a few words, never credentials. */
	function tunnelOf(proxy: ConnectionProxy): string {
		switch (proxy.kind) {
			case 'ssh':
				return t('connPage.details.tunnelSsh', { host: proxy.host });
			case 'ssm':
				return t('transports.details.ssm', { instance: proxy.instanceId ?? proxy.instanceName ?? '' });
			case 'iap':
				return t('transports.details.iap', { target: proxy.instance ?? proxy.network ?? '' });
			case 'socks5':
				return t('transports.details.socks5', { host: proxy.host });
			case 'http':
				return t('transports.details.http', { host: proxy.host });
			default:
				return t('connPage.details.tunnelKubectl');
		}
	}
	const details = computed(() => {
		const c = props.connection;
		const rows: { label: string; value: string; mono?: boolean }[] = [];
		if (c.filePath) rows.push({ label: t('connPage.details.file'), value: c.filePath, mono: true });
		else if (c.cloud) rows.push({ label: t('connPage.details.instance'), value: getCloudProvider(c.cloud.provider).describe(c.cloud) ?? getCloudProvider(c.cloud.provider).label, mono: true });
		else if (c.host) rows.push({ label: t('connPage.details.host'), value: `${c.host}${c.port ? `:${c.port}` : ''}`, mono: true });
		if (c.user) rows.push({ label: t('connPage.details.user'), value: c.user, mono: true });
		if (c.database) rows.push({ label: t('connPage.details.database'), value: c.database, mono: true });
		if (!c.filePath) rows.push({ label: t('connPage.details.auth'), value: t(`authMethod.${c.auth}`) });
		if (!c.filePath && !c.cloud) rows.push({ label: t('connPage.details.tls'), value: c.tls?.mode ?? t('connPage.details.tlsDefault') });
		if (c.proxy) rows.push({ label: t('connPage.details.tunnel'), value: tunnelOf(c.proxy) });
		if (c.readOnly) rows.push({ label: t('connPage.details.readOnly'), value: t('connPage.details.yes') });
		if (session.value?.serverVersion) rows.push({ label: t('connPage.details.version'), value: session.value.serverVersion });
		return rows;
	});
</script>

<template>
	<div class="h-full overflow-y-auto">
		<div class="flex max-w-6xl flex-col gap-8 px-6 py-5">
			<NotConnected v-if="!checks && status !== 'connected'" class="!min-h-16 border-y border-zinc-200" :status="status" :connection-id="connection.id" />
			<section v-if="checks">
				<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
					{{ t('connPage.attention.title') }}
					<span v-if="loadedAt && status === 'connected'" class="font-normal text-zinc-400 tabular-nums">{{ t('connPage.updated', { time: loadedAt.toLocaleTimeString() }) }}</span>
				</h2>
				<NotConnected v-if="status !== 'connected'" class="!min-h-16 border-y border-zinc-200" :status="status" :connection-id="connection.id" />
				<p v-else-if="checking" class="flex h-9 items-center border-y border-zinc-200 text-xs text-zinc-400">{{ t('connPage.attention.checking') }}</p>
				<ul v-else-if="items.length || failures.length || kvItems.length || searchItems.length || infoItems.length" class="border-y border-zinc-200">
					<li v-for="(item, i) in infoItems" :key="`info${i}`" class="border-b border-zinc-900/[0.06] last:border-b-0">
						<button type="button" class="group flex h-9 w-full items-center gap-3 px-1 text-left hover:bg-zinc-50" :class="{ 'cursor-default': !item.section }" @click="goInfo(item)">
							<span class="size-1.5 shrink-0 rounded-full" :class="TONE[item.tone]" />
							<span class="min-w-0 truncate text-zinc-900">{{ infoLabel(item) }}</span>
							<span class="ml-auto min-w-0 shrink truncate text-xs text-zinc-500 tabular-nums" :title="item.detail" data-selectable>{{ item.detail }}</span>
							<ChevronRight v-if="item.section" class="size-3.5 shrink-0 text-zinc-300 group-hover:text-zinc-500" />
						</button>
					</li>
					<li v-for="(item, i) in searchItems" :key="`search${i}`" class="border-b border-zinc-900/[0.06] last:border-b-0">
						<button type="button" class="group flex h-9 w-full items-center gap-3 px-1 text-left hover:bg-zinc-50" :class="{ 'cursor-default': !item.sessions?.length }" @click="goSearch(item.sessions)">
							<span class="size-1.5 shrink-0 rounded-full" :class="KV_TONE[item.tone]" />
							<span class="min-w-0 truncate text-zinc-900">{{ searchLabel(item) }}</span>
							<span class="ml-auto min-w-0 shrink truncate text-xs text-zinc-500 tabular-nums" :title="item.detail" data-selectable>{{ item.detail }}</span>
							<ChevronRight v-if="item.sessions?.length" class="size-3.5 shrink-0 text-zinc-300 group-hover:text-zinc-500" />
						</button>
					</li>
					<li v-for="(item, i) in kvItems" :key="`kv${i}`" class="border-b border-zinc-900/[0.06] last:border-b-0">
						<button type="button" class="group flex h-9 w-full items-center gap-3 px-1 text-left hover:bg-zinc-50" @click="goKv">
							<span class="size-1.5 shrink-0 rounded-full" :class="KV_TONE[item.tone]" />
							<span class="min-w-0 truncate text-zinc-900">{{ attentionLabel(item) }}</span>
							<span class="ml-auto min-w-0 shrink truncate text-xs text-zinc-500 tabular-nums" :title="item.detail">{{ item.detail }}</span>
							<ChevronRight class="size-3.5 shrink-0 text-zinc-300 group-hover:text-zinc-500" />
						</button>
					</li>
					<li v-for="item in items" :key="item.kind" class="border-b border-zinc-900/[0.06] last:border-b-0">
						<button type="button" class="group flex h-9 w-full items-center gap-3 px-1 text-left hover:bg-zinc-50" @click="go(item)">
							<span class="size-1.5 shrink-0 rounded-full" :class="TONE[item.tone]" />
							<span class="min-w-0 truncate text-zinc-900">{{ label(item) }}</span>
							<span class="ml-auto shrink-0 text-xs text-zinc-500 tabular-nums">{{ detail(item) }}</span>
							<ChevronRight class="size-3.5 shrink-0 text-zinc-300 group-hover:text-zinc-500" />
						</button>
					</li>
					<li v-for="failure in failures" :key="failure" class="flex min-h-9 items-center gap-3 border-b border-zinc-900/[0.06] px-1 py-2 text-xs text-zinc-500 last:border-b-0" data-selectable>
						<span class="size-1.5 shrink-0 rounded-full border border-zinc-300" />
						{{ t('connPage.attention.failed', { detail: failure }) }}
					</li>
				</ul>
				<p v-else class="flex h-9 items-center gap-2 border-y border-zinc-200 px-1 text-zinc-500"><Check class="size-3.5 text-zinc-400" />{{ t('connPage.attention.nothing') }}</p>
			</section>

			<div class="grid grid-cols-1 gap-8" :class="{ 'lg:grid-cols-[minmax(0,1fr)_minmax(16rem,22rem)]': status === 'connected' }">
				<KvOverviewCard v-if="kv && status === 'connected' && kvServer.overview" :overview="kvServer.overview" />
				<p v-else-if="kv && status === 'connected' && kvServer.loadingOverview" class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">{{ t('connPage.loading') }}</p>
				<!-- Vector databases: their collections in place of the largest tables. -->
				<VectorOverviewCard v-else-if="status === 'connected' && dialectOf(connection.engine) === 'vector'" :connection-id="connection.id" />
				<section v-else-if="status === 'connected'">
					<h2 class="mb-1.5 flex h-6 items-center text-xs font-medium text-zinc-500">{{ t('connPage.largest.title') }}</h2>
					<p v-if="!largest.length" class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">{{ t('connPage.largest.none') }}</p>
					<ol v-else class="border-y border-zinc-200">
						<li v-for="(table, n) in largest" :key="`${table.schema}.${table.name}`" class="border-b border-zinc-900/[0.06] last:border-b-0">
							<button
								type="button"
								class="grid h-8 w-full grid-cols-[1.25rem_minmax(0,16rem)_minmax(3rem,1fr)_4.5rem] items-center gap-3 px-1 text-left text-xs hover:bg-zinc-50"
								:title="t('connPage.largest.rows', { n: formatCount(table.rowEstimate) })"
								@click="selectTable({ connectionId: connection.id, schema: table.schema, table: table.name })"
							>
								<span class="text-right font-mono text-[11px] text-zinc-400 tabular-nums">{{ n + 1 }}</span>
								<span class="truncate font-mono text-zinc-800"
									><span v-if="showSchema" class="text-zinc-400">{{ table.schema }}.</span>{{ table.name }}</span
								>
								<span class="h-1 rounded-full bg-zinc-100"
									><span class="block h-full rounded-full" :class="n === 0 ? 'bg-zinc-500' : 'bg-zinc-300'" :style="{ width: `${Math.max(1.5, (table.sizeBytes / largestMax) * 100)}%` }"
								/></span>
								<span class="text-right text-zinc-600 tabular-nums">{{ formatBytes(table.sizeBytes) }}</span>
							</button>
						</li>
					</ol>
				</section>

				<section :class="{ 'max-w-xl': status !== 'connected' }">
					<h2 class="mb-1.5 flex h-6 items-center text-xs font-medium text-zinc-500">{{ t('connPage.details.title') }}</h2>
					<dl class="border-y border-zinc-200 text-xs">
						<div v-for="row in details" :key="row.label" class="grid min-h-8 grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-3 border-b border-zinc-900/[0.06] px-1 py-1.5 last:border-b-0">
							<dt class="text-zinc-500">{{ row.label }}</dt>
							<dd class="break-words text-zinc-800" :class="{ 'font-mono': row.mono }" data-selectable>{{ row.value }}</dd>
						</div>
					</dl>
				</section>
			</div>

			<SearchClusterCard v-if="status === 'connected' && dialectOf(connection.engine) === 'opensearch'" :connection-id="connection.id" />
			<SearchOverviewCard v-if="status === 'connected' && rest" :connection-id="connection.id" />
			<GridClusterCard v-if="status === 'connected' && (connection.engine === 'hazelcast' || connection.engine === 'ignite')" :connection-id="connection.id" :engine="connection.engine" />
			<LokiStatusCard v-if="status === 'connected' && connection.engine === 'loki'" :connection-id="connection.id" />
			<KinesisStreamsCard v-if="status === 'connected' && connection.engine === 'kinesis'" :connection-id="connection.id" />
			<BigtableOverviewCard v-if="status === 'connected' && connection.engine === 'bigtable'" :connection-id="connection.id" />
			<TrinoClusterCard v-if="status === 'connected' && (connection.engine === 'trino' || connection.engine === 'presto')" :connection-id="connection.id" />
			<PlatformInfoSections v-if="info" :connection-id="connection.id" place="overview" />
			<SpannerInstanceCard v-if="status === 'connected' && connection.engine === 'spanner'" :connection-id="connection.id" :emulator="connection.auth === 'none'" />
		</div>
	</div>
</template>
