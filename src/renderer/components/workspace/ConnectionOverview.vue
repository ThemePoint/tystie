<script setup lang="ts">
	import { dialectOf, getPlatform, hasQueries, isKvStore, isSqlPlatform } from '../../../shared/platforms';
	import { computed, watch, watchEffect } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Plug, RefreshCw, SquareTerminal, Unplug, X } from 'lucide-vue-next';
	import EngineBadge from '../ui/EngineBadge.vue';
	import StatusDot from '../ui/StatusDot.vue';
	import OverviewPanel from './OverviewPanel.vue';
	import ActivityView from './ActivityView.vue';
	import PerformanceView from './PerformanceView.vue';
	import KvStatsView from '../kv/KvStatsView.vue';
	import { forgetKvServer, kvServerOf, loadKvOverview, loadKvStats } from '../kv/useKvServer';
	import ConnectionLogs from '../logs/ConnectionLogs.vue';
	import { sectionsFor } from './sections';
	import { shortVersion } from './connectionDetails';
	import { useView } from '../../composables/useView';
	import type { Connection } from '../../../shared/ipc';
	import { useExplorer } from '../../composables/useExplorer';
	import { useQueryDocs } from '../../composables/useQueryDocs';
	import { forgetInsights, insightsJump, insightsOf, loadReport, loadSessions } from '../../composables/useConnectionInsights';
	import { hasPerformance } from '../../../shared/performance';
	import { hasPlatformInfo } from '../../../shared/platformInfo';
	import { forgetPlatformInfo, loadPlatformInfo, platformInfoOf } from '../../composables/usePlatformInfo';

	/**
	 * A connection's page: a slim bar (name, platform, version, status, console, connect) like the table and
	 * console pages, then four tabs: overview, sessions, statistics, logs.
	 */
	const props = defineProps<{ connection: Connection }>();
	const { t } = useI18n();
	const { openConsole } = useQueryDocs();
	const { statusOf, sessions, connect, disconnect } = useExplorer();

	const { connectionSection } = useView();
	const sections = computed(() => sectionsFor(props.connection.engine));
	// A platform without the remembered section (or the removed "settings") starts on the overview.
	watchEffect(() => {
		if (!sections.value.some(s => s.id === connectionSection.value)) connectionSection.value = 'overview';
	});

	const status = computed(() => statusOf(props.connection.id));
	const session = computed(() => sessions.get(props.connection.id));
	const platform = computed(() => getPlatform(props.connection.engine));
	const version = computed(() => shortVersion(session.value?.serverVersion));

	// Numbers of a closed connection are stale.
	watch(
		status,
		(next, previous) => {
			if (previous === 'connected' && next !== 'connected') {
				forgetInsights(props.connection.id);
				forgetKvServer(props.connection.id);
				forgetPlatformInfo(props.connection.id);
			}
		},
		{ flush: 'sync' },
	);

	// The overview's "Needs attention" list switches tabs; the tab itself reads the rest of the jump.
	watch(insightsJump, jump => {
		if (jump && jump.connectionId === props.connection.id) connectionSection.value = jump.section;
	});

	const insights = computed(() => insightsOf(props.connection.id));
	const kv = computed(() => isKvStore(props.connection.engine));
	const showsSessions = computed(() => getPlatform(props.connection.engine).kind === 'server' && !kv.value && props.connection.engine !== 'bigtable');
	/** QuestDB, CrateDB, Materialize, Redpanda, …: their own sections on the overview and the sessions tab. */
	const info = computed(() => hasPlatformInfo(props.connection.engine));
	const refreshing = computed(
		() =>
			(info.value && connectionSection.value !== 'performance' && platformInfoOf(props.connection.id).loading) ||
			(kv.value
				? connectionSection.value === 'performance'
					? kvServerOf(props.connection.id).loadingStats
					: kvServerOf(props.connection.id).loadingOverview
				: connectionSection.value === 'activity'
					? insights.value.loadingSessions
					: connectionSection.value === 'performance'
						? insights.value.loadingReport
						: insights.value.loadingSessions || insights.value.loadingReport),
	);
	const canRefresh = computed(() => status.value === 'connected' && connectionSection.value !== 'logs');
	function refresh(): void {
		const id = props.connection.id;
		if (kv.value) return void (connectionSection.value === 'performance' ? loadKvStats(id) : loadKvOverview(id));
		if (info.value && connectionSection.value !== 'performance') void loadPlatformInfo(id);
		if (connectionSection.value !== 'performance' && showsSessions.value) void loadSessions(id);
		if (connectionSection.value !== 'activity' && hasPerformance(props.connection.engine)) void loadReport(id);
	}
	/** Small counts next to the tab names: sessions that wait. */
	const waiting = computed(() => (insights.value.sessions ?? []).filter(s => s.blockedBy.length).length);
	const consoleLabel = computed(() =>
		t(
			dialectOf(props.connection.engine) === 'opensearch' || dialectOf(props.connection.engine) === 'vector' || dialectOf(props.connection.engine) === 'rest'
				? 'overview.searchConsole'
				: isSqlPlatform(props.connection.engine)
					? 'overview.sqlEditor'
					: 'overview.shell',
		),
	);
</script>

<template>
	<div class="flex h-full flex-col">
		<div class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 pr-2 pl-3">
			<EngineBadge :engine="connection.engine" class="mr-0.5" />
			<p class="flex min-w-0 items-center gap-1.5 text-zinc-500">
				<span class="truncate font-medium text-zinc-900" data-selectable>{{ connection.name }}</span>
				<span class="text-zinc-300">/</span>
				<span class="shrink-0">{{ platform.label }}</span>
				<template v-if="version">
					<span class="text-zinc-300">·</span>
					<span class="truncate font-mono text-xs text-zinc-400 tabular-nums" :title="session?.serverVersion" data-selectable>{{ version }}</span>
				</template>
			</p>
			<span class="ml-auto" />
			<span class="flex shrink-0 items-center gap-1.5 px-1 text-xs text-zinc-500">
				<StatusDot :status="status" :detail="status === 'error' ? session?.error : null" />
				<template v-if="status === 'connected'">{{ t('status.connectedLatency', { ms: session?.latencyMs }) }}</template>
				<template v-else-if="status === 'connecting'">{{ t('status.connecting') }}</template>
				<template v-else-if="status === 'error'">{{ t('logs.attempt.fail') }}</template>
				<template v-else>{{ t('status.disconnected') }}</template>
			</span>
			<button v-if="canRefresh" type="button" class="tool" :title="t('connPage.refresh')" :disabled="refreshing" @click="refresh"><RefreshCw class="size-4" :class="{ 'animate-spin': refreshing }" /></button>
			<span class="mx-1 h-4 w-px bg-zinc-200" />
			<button v-if="hasQueries(connection.engine)" type="button" class="labeled" :disabled="status !== 'connected'" @click="openConsole(connection.id, t('query.consoleName'))"><SquareTerminal class="size-3.5" />{{ consoleLabel }}</button>
			<button v-if="status === 'connected'" type="button" class="labeled" @click="disconnect(connection.id)"><Unplug class="size-3.5" />{{ t('overview.disconnect') }}</button>
			<!-- Looks like the disabled connect button. On hover it offers to stop the attempt. -->
			<button v-else-if="status === 'connecting'" type="button" class="primary group relative opacity-50 hover:opacity-100" :title="t('overview.cancelConnectHint')" @click="disconnect(connection.id)">
				<span class="inline-flex items-center gap-1.5 group-hover:invisible"><Plug class="size-3.5" />{{ t('status.connecting') }}</span>
				<span class="invisible absolute inset-0 inline-flex items-center justify-center gap-1.5 group-hover:visible"><X class="size-3.5" />{{ t('overview.cancelConnect') }}</span>
			</button>
			<button v-else type="button" class="primary" @click="connect(connection.id)"><Plug class="size-3.5" />{{ t('overview.connect') }}</button>
		</div>

		<nav class="flex h-9 shrink-0 items-stretch gap-4 border-b border-zinc-200 px-4 text-xs" :aria-label="connection.name">
			<button
				v-for="section in sections"
				:key="section.id"
				type="button"
				class="-mb-px inline-flex items-center gap-1.5 border-b-2 outline-none transition-colors focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-zinc-400"
				:class="connectionSection === section.id ? 'border-zinc-900 text-zinc-900' : 'border-transparent text-zinc-500 hover:text-zinc-800'"
				:aria-current="connectionSection === section.id ? 'page' : undefined"
				@click="connectionSection = section.id"
			>
				{{ t(`connPage.tabs.${section.id}`) }}
				<span v-if="section.id === 'activity' && waiting" class="font-mono text-[11px] text-rose-700 tabular-nums">{{ waiting }}</span>
			</button>
		</nav>

		<div class="min-h-0 flex-1">
			<OverviewPanel v-if="connectionSection === 'overview'" :connection="connection" />
			<ActivityView v-else-if="connectionSection === 'activity'" :connection="connection" />
			<KvStatsView v-else-if="connectionSection === 'performance' && kv" :connection="connection" />
			<PerformanceView v-else-if="connectionSection === 'performance'" :connection="connection" />
			<div v-else class="h-full overflow-y-auto px-5 py-4">
				<ConnectionLogs :connection-id="connection.id" />
			</div>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.labeled {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium whitespace-nowrap text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.primary {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-zinc-900 px-2.5 text-xs font-medium whitespace-nowrap text-white transition-colors hover:bg-zinc-800 disabled:opacity-50;
	}
</style>
