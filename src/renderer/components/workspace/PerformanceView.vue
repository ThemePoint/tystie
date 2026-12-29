<script setup lang="ts">
	import { computed, nextTick, reactive, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Gauge, Sparkle, SquareTerminal, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { baseOf, dialectOf, getPlatform } from '../../../shared/platforms';
	import { PERF_TIMEOUT_MS, sectionRows, type DuplicateIndex, type IndexStat, type MissingIndexHint, type PerfMetric, type StatementSort, type StatementStat, type TableHealth } from '../../../shared/performance';
	import { useExplorer } from '../../composables/useExplorer';
	import { useQueryDocs } from '../../composables/useQueryDocs';
	import { useCopilot } from '../../composables/useCopilot';
	import { ensureInsights, insightsJump, insightsOf, sortStatements, type StatsView } from '../../composables/useConnectionInsights';
	import { formatBytes, formatCount, formatDateTime, formatDuration, formatPercent } from '../../format';
	import UiCodeView from '../ui/UiCodeView.vue';
	import NotConnected from './NotConnected.vue';
	import PerformanceSection from './PerformanceSection.vue';
	import SortHead from './SortHead.vue';
	import { CACHE_HIT_MIN, CONNECTIONS_MAX_SHARE, deadShare, hasManyDead } from './attention';
	import { shortVersion } from './connectionDetails';

	/**
	 * Read-only findings from the server's statistics, in four lists: queries, indexes, tables, server.
	 * A statement opens on the right with its full text, its numbers and what can be done with it.
	 */
	const props = defineProps<{ connection: Connection }>();
	const { t } = useI18n();
	const { statusOf, sessions } = useExplorer();
	const docs = useQueryDocs();
	const copilot = useCopilot();
	const status = computed(() => statusOf(props.connection.id));
	const insights = computed(() => insightsOf(props.connection.id));
	const report = computed(() => insights.value.report);
	const family = computed(() => report.value?.family ?? 'postgres');
	const engineLabel = computed(() => getPlatform(props.connection.engine).label);
	const seconds = PERF_TIMEOUT_MS / 1000;

	watch(
		[status, () => props.connection.id],
		() => {
			if (status.value === 'connected') ensureInsights(props.connection.id, { sessions: false, report: true });
		},
		{ immediate: true },
	);

	// ---- the four lists ----

	const view = ref<StatsView>('statements');
	/** The statement shown in the panel on the right. */
	const selectedId = ref<string | null>(null);
	const views = computed(() => {
		const r = report.value;
		if (!r) return [] as { id: StatsView; count: number | null }[];
		const out: { id: StatsView; count: number | null }[] = [];
		if (r.statements) out.push({ id: 'statements', count: 'rows' in r.statements ? r.statements.rows.length : null });
		if (r.missingIndexes || r.unusedIndexes || r.duplicateIndexes) out.push({ id: 'indexes', count: sectionRows(r.missingIndexes).length + sectionRows(r.unusedIndexes).length + sectionRows(r.duplicateIndexes).length });
		if (r.tables) out.push({ id: 'tables', count: 'rows' in r.tables ? r.tables.rows.length : null });
		out.push({ id: 'server', count: null });
		return out;
	});
	watch(views, list => {
		if (list.length && !list.some(v => v.id === view.value)) view.value = list[0].id;
	});

	const body = ref<HTMLElement | null>(null);
	watch(
		insightsJump,
		async jump => {
			if (!jump || jump.connectionId !== props.connection.id || jump.section !== 'performance') return;
			insightsJump.value = null;
			view.value = jump.view;
			selectedId.value = null;
			await nextTick();
			if (jump.anchor) body.value?.querySelector(`[data-anchor="${jump.anchor}"]`)?.scrollIntoView({ block: 'start' });
			else body.value?.scrollTo(0, 0);
		},
		{ immediate: true },
	);

	// ---- numbers ----

	const metric = (id: PerfMetric['id']): PerfMetric | undefined => sectionRows(report.value?.metrics).find(m => m.id === id);
	const size = (bytes: number | null | undefined): string => (bytes === null || bytes === undefined ? '–' : formatBytes(bytes));
	const qualified = (schema: string, table: string): string => (schema ? `${schema}.${table}` : table);

	// ---- client-side sorting of the index and table lists ----

	type Dir = 'asc' | 'desc';
	const sorts = reactive<Record<'missing' | 'unused' | 'duplicate' | 'tables', { key: string; dir: Dir }>>({
		missing: { key: 'main', dir: 'desc' },
		unused: { key: 'size', dir: 'desc' },
		duplicate: { key: 'size', dir: 'desc' },
		tables: { key: 'dead', dir: 'desc' },
	});
	function toggle(list: keyof typeof sorts, key: string): void {
		const s = sorts[list];
		if (s.key === key) s.dir = s.dir === 'desc' ? 'asc' : 'desc';
		else Object.assign(s, { key, dir: ['table', 'index'].includes(key) ? 'asc' : 'desc' });
	}
	function sorted<T>(rows: T[], list: keyof typeof sorts, get: Record<string, (r: T) => string | number | null | undefined>): T[] {
		const { key, dir } = sorts[list];
		const pick = get[key];
		if (!pick) return rows;
		const sign = dir === 'asc' ? 1 : -1;
		return [...rows].sort((a, b) => {
			const x = pick(a);
			const y = pick(b);
			if (x === y) return 0;
			if (x === null || x === undefined) return 1;
			if (y === null || y === undefined) return -1;
			return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * sign;
		});
	}
	const head = (list: keyof typeof sorts, key: string): { active: boolean; dir: Dir } => ({ active: sorts[list].key === key, dir: sorts[list].dir });

	const missing = computed(() =>
		sorted(sectionRows(report.value?.missingIndexes), 'missing', {
			table: m => qualified(m.schema, m.table),
			main: m => (family.value === 'sqlserver' ? (m.impact ?? 0) * (m.uses ?? 0) : (m.seqScans ?? 0) * (m.rowsPerScan ?? 0)),
			seq: m => m.seqScans,
			idx: m => m.idxScans,
			perScan: m => m.rowsPerScan,
			size: m => m.sizeBytes,
			impact: m => m.impact,
			uses: m => m.uses,
		}),
	);
	const unused = computed(() => sorted(sectionRows(report.value?.unusedIndexes), 'unused', { table: i => qualified(i.schema, i.table), index: i => i.index, writes: i => i.writes, size: i => i.sizeBytes }));
	const duplicates = computed(() => sorted(sectionRows(report.value?.duplicateIndexes), 'duplicate', { table: d => qualified(d.schema, d.table), index: d => d.index, size: d => d.sizeBytes }));
	const tables = computed(() =>
		sorted(sectionRows(report.value?.tables), 'tables', {
			table: r => qualified(r.schema, r.table),
			live: r => r.liveRows,
			dead: r => r.deadRows,
			bloat: r => r.bloatBytes,
			vacuum: r => latest(r.lastVacuum, r.lastAutovacuum).at,
			analyze: r => latest(r.lastAnalyze, r.lastAutoanalyze).at,
		}),
	);

	// ---- statements ----

	const statements = computed(() => sectionRows(report.value?.statements));
	const totalTime = computed(() => statements.value.reduce((sum, s) => sum + s.totalMs, 0) || 1);
	/** The last column: disk blocks (PostgreSQL), pages (SQL Server) or rows examined (MySQL, CockroachDB). */
	const readColumn = computed(() => (family.value === 'postgres' ? { label: 'readBlocks', hint: 'readBlocksHint' } : family.value === 'sqlserver' ? { label: 'readPages', hint: 'readPagesHint' } : { label: 'examined', hint: 'examinedHint' }));
	const readValue = (s: StatementStat): number | null => s.readBlocks ?? s.examined ?? null;
	const hiddenText = (s: StatementStat): boolean => s.query === '<insufficient privilege>';
	const statementColumns: StatementSort[] = ['calls', 'total', 'mean', 'rows', 'read'];
	const statementLabel = (c: StatementSort): string => t(`performance.statements.${c === 'read' ? readColumn.value.label : c}`);

	const selected = computed(() => (selectedId.value ? (statements.value.find(s => s.id === selectedId.value) ?? null) : null));
	watch(selected, s => {
		if (!s) selectedId.value = null;
	});
	const select = (id: string): void => void (selectedId.value = selectedId.value === id ? null : id);

	/**
	 * EXPLAIN for a grouped statement: PostgreSQL 16 plans one with $1 placeholders (GENERIC_PLAN); a
	 * statement without placeholders can be explained anywhere EXPLAIN exists. Otherwise none is offered.
	 */
	const explainSql = computed(() => {
		const s = selected.value;
		if (!s || hiddenText(s)) return null;
		const sql = s.query.trim().replace(/;\s*$/, '');
		if (!/^(select|with|insert|update|delete|merge|values|table)\b/i.test(sql)) return null;
		const dialect = dialectOf(props.connection.engine);
		if (dialect === 'sqlserver') return null;
		const placeholders = dialect === 'postgres' ? /\$\d+/.test(sql) : /\?/.test(sql);
		if (!placeholders) return `explain ${sql}`;
		const major = Number(shortVersion(sessions.get(props.connection.id)?.serverVersion).split('.')[0]) || 0;
		return family.value === 'postgres' && baseOf(props.connection.engine) === 'postgres' && major >= 16 ? `explain (generic_plan) ${sql}` : null;
	});

	// ---- copilot and console ----

	/** Opens the copilot on a new conversation with the question; asks right away when it is set up, else leaves it in the composer. */
	function ask(question: string, sql?: string): void {
		const fence = '```';
		const prompt = [t('performance.ask.intro', { connection: props.connection.name, engine: engineLabel.value }), question, sql ? `${fence}sql\n${sql.trim()}\n${fence}` : '', t('performance.ask.readOnly')].filter(Boolean).join('\n\n');
		copilot.ask(prompt);
	}
	const openInConsole = (sql: string): void => void docs.newConsole(props.connection.id, t('performance.consoleName'), `${sql.trim()}\n`);
	const askStatement = (s: StatementStat): void =>
		ask(t('performance.ask.statement', { calls: formatCount(s.calls), mean: formatDuration(s.meanMs), total: formatDuration(s.totalMs), rows: formatCount(s.rows) }), hiddenText(s) ? undefined : s.query);
	const askUnused = (i: IndexStat): void => ask(t('performance.ask.unused', { index: i.index, table: qualified(i.schema, i.table), size: size(i.sizeBytes) }), i.definition);
	const relation = (d: DuplicateIndex): string => t(d.kind === 'exact' ? 'performance.indexes.exact' : 'performance.indexes.prefix', { other: d.coveredBy });
	const askDuplicate = (d: DuplicateIndex): void => ask(t('performance.ask.duplicate', { index: d.index, table: qualified(d.schema, d.table), relation: relation(d) }), d.definition);
	const askMissing = (m: MissingIndexHint): void =>
		ask(
			family.value === 'sqlserver'
				? t('performance.ask.missingSqlserver', {
						table: qualified(m.schema, m.table),
						equality: m.equality || '–',
						inequality: m.inequality || '–',
						include: m.include || '–',
						impact: Math.round(m.impact ?? 0),
						uses: formatCount(m.uses ?? 0),
					})
				: t('performance.ask.missing', {
						table: qualified(m.schema, m.table),
						scans: t('performance.indexes.seqScans', { seq: formatCount(m.seqScans ?? 0), idx: formatCount(m.idxScans ?? 0) }),
						perScan: t('performance.indexes.rowsPerScan', { rows: formatCount(m.rowsPerScan ?? 0) }),
					}),
		);

	// ---- tables ----

	const latest = (manual: string | null, auto: string | null): { at: string | null; auto: boolean } => {
		if (!manual && !auto) return { at: null, auto: false };
		if (!manual) return { at: auto, auto: true };
		if (!auto) return { at: manual, auto: false };
		return manual >= auto ? { at: manual, auto: false } : { at: auto, auto: true };
	};
	const when = (at: { at: string | null; auto: boolean }): string => (at.at ? `${formatDateTime(at.at)}${at.auto ? ` · ${t('performance.tables.auto')}` : ''}` : t('performance.tables.never'));
	const notAnalyzed = (r: TableHealth): boolean => r.liveRows > 0 && !r.lastAnalyze && !r.lastAutoanalyze;
	const askTable = (r: TableHealth): void =>
		ask(
			t('performance.ask.table', {
				table: qualified(r.schema, r.table),
				dead: formatCount(r.deadRows),
				live: formatCount(r.liveRows),
				vacuum: when(latest(r.lastVacuum, r.lastAutovacuum)),
				analyze: when(latest(r.lastAnalyze, r.lastAutoanalyze)),
			}),
		);

	// ---- server ----

	const connectionsHigh = computed(() => {
		const m = metric('connections');
		return !!m?.max && m.value / m.max > CONNECTIONS_MAX_SHARE;
	});

	const statementCols = 'grid-cols-[minmax(14rem,1fr)_5rem_5.5rem_5.5rem_5rem_5rem]';
	const missingCols = computed(() => (family.value === 'sqlserver' ? 'grid-cols-[minmax(9rem,14rem)_minmax(6rem,1fr)_minmax(5rem,0.7fr)_minmax(5rem,0.7fr)_4.5rem_4.5rem_1.75rem]' : 'grid-cols-[minmax(10rem,1fr)_6rem_6rem_7rem_5.5rem_1.75rem]'));
	const unusedCols = 'grid-cols-[minmax(9rem,14rem)_minmax(8rem,14rem)_minmax(0,1fr)_5.5rem_5.5rem_1.75rem]';
	const duplicateCols = 'grid-cols-[minmax(9rem,14rem)_minmax(8rem,14rem)_minmax(0,1fr)_5.5rem_1.75rem]';
	const tableCols = 'grid-cols-[minmax(10rem,1fr)_6rem_7.5rem_6rem_minmax(8rem,11rem)_minmax(8rem,11rem)_1.75rem]';
</script>

<template>
	<NotConnected v-if="status !== 'connected'" :status="status" :connection-id="connection.id" />
	<div v-else class="flex h-full text-xs">
		<nav class="flex w-40 shrink-0 flex-col gap-px border-r border-zinc-200 p-2" :aria-label="t('connPage.tabs.performance')">
			<button
				v-for="v in views"
				:key="v.id"
				type="button"
				class="flex h-7 items-center gap-2 rounded-md px-2.5 text-left transition-colors"
				:class="view === v.id ? 'bg-zinc-100 font-medium text-zinc-900' : 'text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900'"
				:aria-current="view === v.id ? 'page' : undefined"
				@click="view = v.id"
			>
				{{ t(`connPage.stats.nav.${v.id}`) }}
				<span v-if="v.count" class="ml-auto font-mono text-[11px] font-normal text-zinc-400 tabular-nums">{{ v.count }}</span>
			</button>
			<p v-if="!report && insights.loadingReport" class="px-2.5 py-1.5 text-zinc-400">{{ t('performance.loading') }}</p>
		</nav>

		<div class="flex min-w-0 flex-1 flex-col">
			<p v-if="insights.reportError" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 text-danger" data-selectable>{{ insights.reportError }}</p>
			<div v-if="report" ref="body" class="min-h-0 flex-1 overflow-auto">
				<!-- ---- queries ---- -->
				<template v-if="view === 'statements'">
					<PerformanceSection :section="report.statements" :family="family" :empty="t('performance.statements.none')">
						<div class="min-w-[44rem]" :class="{ 'opacity-60': insights.sorting }">
							<div class="sticky top-0 z-10 grid h-8 items-center gap-3 border-b border-zinc-200 bg-white px-4 text-zinc-500" :class="statementCols" :title="t('connPage.stats.statementsHint')">
								<span>{{ t('performance.statements.statement') }}</span>
								<SortHead
									v-for="c in statementColumns"
									:key="c"
									right
									:label="statementLabel(c)"
									:active="insights.sort === c"
									dir="desc"
									:title="c === 'read' ? t(`performance.statements.${readColumn.hint}`) : undefined"
									@sort="sortStatements(connection.id, c)"
								/>
							</div>
							<div
								v-for="s in statements"
								:key="s.id"
								class="grid h-8 cursor-default items-center gap-3 border-b border-zinc-900/[0.06] px-4"
								:class="[statementCols, selectedId === s.id ? 'bg-zinc-100' : 'hover:bg-zinc-50']"
								@click="select(s.id)"
							>
								<span v-if="hiddenText(s)" class="truncate text-zinc-400">{{ t('connPage.stats.hidden') }}</span>
								<span v-else class="truncate font-mono text-zinc-700" :title="s.query">{{ s.query }}</span>
								<span class="text-right font-mono text-zinc-600 tabular-nums">{{ formatCount(s.calls) }}</span>
								<span class="text-right font-mono text-zinc-800 tabular-nums">{{ formatDuration(s.totalMs) }}</span>
								<span class="text-right font-mono text-zinc-600 tabular-nums">{{ formatDuration(s.meanMs) }}</span>
								<span class="text-right font-mono text-zinc-600 tabular-nums">{{ formatCount(s.rows) }}</span>
								<span class="text-right font-mono text-zinc-600 tabular-nums">{{ readValue(s) === null ? '–' : formatCount(readValue(s) ?? 0) }}</span>
							</div>
						</div>
					</PerformanceSection>
				</template>

				<!-- ---- indexes ---- -->
				<template v-else-if="view === 'indexes'">
					<section v-if="report.missingIndexes" data-anchor="missing">
						<h3 class="flex h-8 items-center gap-2 border-b border-zinc-200 px-4 font-medium text-zinc-700" :title="t(family === 'sqlserver' ? 'performance.indexes.missingHintSqlserver' : 'performance.indexes.missingHint')">
							{{ t('connPage.stats.missing') }}<span class="font-mono text-[11px] font-normal text-zinc-400 tabular-nums">{{ missing.length || '' }}</span>
						</h3>
						<PerformanceSection :section="report.missingIndexes" :family="family" :empty="t('performance.indexes.missingNone')">
							<div class="grid h-8 items-center gap-3 border-b border-zinc-200 px-4 text-zinc-500" :class="missingCols">
								<SortHead :label="t('performance.indexes.table')" v-bind="head('missing', 'table')" @sort="toggle('missing', 'table')" />
								<template v-if="family === 'sqlserver'">
									<span>{{ t('performance.indexes.equality') }}</span>
									<span>{{ t('performance.indexes.inequality') }}</span>
									<span>{{ t('performance.indexes.include') }}</span>
									<SortHead right :label="t('connPage.stats.columns.impact')" v-bind="head('missing', 'impact')" @sort="toggle('missing', 'impact')" />
									<SortHead right :label="t('connPage.stats.columns.uses')" v-bind="head('missing', 'uses')" @sort="toggle('missing', 'uses')" />
								</template>
								<template v-else>
									<SortHead right :label="t('connPage.stats.columns.fullScans')" v-bind="head('missing', 'seq')" @sort="toggle('missing', 'seq')" />
									<SortHead right :label="t('connPage.stats.columns.indexScans')" v-bind="head('missing', 'idx')" @sort="toggle('missing', 'idx')" />
									<SortHead right :label="t('connPage.stats.columns.rowsPerScan')" v-bind="head('missing', 'perScan')" @sort="toggle('missing', 'perScan')" />
									<SortHead right :label="t('performance.indexes.size')" v-bind="head('missing', 'size')" @sort="toggle('missing', 'size')" />
								</template>
								<span />
							</div>
							<div v-for="(m, n) in missing" :key="`${m.schema}.${m.table}.${n}`" class="group grid h-8 items-center gap-3 border-b border-zinc-900/[0.06] px-4 hover:bg-zinc-50" :class="missingCols">
								<span class="truncate font-mono text-zinc-800" :title="qualified(m.schema, m.table)" data-selectable>{{ qualified(m.schema, m.table) }}</span>
								<template v-if="family === 'sqlserver'">
									<span class="truncate font-mono text-zinc-700" :title="m.equality" data-selectable>{{ m.equality || '–' }}</span>
									<span class="truncate font-mono text-zinc-700" :title="m.inequality" data-selectable>{{ m.inequality || '–' }}</span>
									<span class="truncate font-mono text-zinc-500" :title="m.include" data-selectable>{{ m.include || '–' }}</span>
									<span class="text-right font-mono text-zinc-600 tabular-nums">{{ t('connPage.stats.impactValue', { n: Math.round(m.impact ?? 0) }) }}</span>
									<span class="text-right font-mono text-zinc-600 tabular-nums">{{ formatCount(m.uses ?? 0) }}</span>
								</template>
								<template v-else>
									<span class="text-right font-mono text-zinc-600 tabular-nums">{{ formatCount(m.seqScans ?? 0) }}</span>
									<span class="text-right font-mono text-zinc-600 tabular-nums">{{ formatCount(m.idxScans ?? 0) }}</span>
									<span class="text-right font-mono text-zinc-600 tabular-nums">{{ formatCount(m.rowsPerScan ?? 0) }}</span>
									<span class="text-right font-mono text-zinc-600 tabular-nums">{{ size(m.sizeBytes) }}</span>
								</template>
								<button type="button" class="tool" :title="t('performance.actions.copilot')" @click="askMissing(m)"><Sparkle class="size-3.5" /></button>
							</div>
						</PerformanceSection>
					</section>

					<section v-if="report.unusedIndexes" data-anchor="unused" :class="{ 'mt-5': report.missingIndexes }">
						<h3 class="flex h-8 items-center gap-2 border-y border-zinc-200 px-4 font-medium text-zinc-700" :class="{ 'border-t-0': !report.missingIndexes }" :title="t('performance.indexes.unusedHint')">
							{{ t('connPage.stats.unused') }}<span class="font-mono text-[11px] font-normal text-zinc-400 tabular-nums">{{ unused.length || '' }}</span>
						</h3>
						<PerformanceSection :section="report.unusedIndexes" :family="family" :empty="t('performance.indexes.unusedNone')">
							<div class="grid h-8 items-center gap-3 border-b border-zinc-200 px-4 text-zinc-500" :class="unusedCols">
								<SortHead :label="t('performance.indexes.table')" v-bind="head('unused', 'table')" @sort="toggle('unused', 'table')" />
								<SortHead :label="t('performance.indexes.index')" v-bind="head('unused', 'index')" @sort="toggle('unused', 'index')" />
								<span>{{ t('connPage.stats.columns.definition') }}</span>
								<SortHead v-if="family === 'sqlserver'" right :label="t('connPage.stats.columns.writes')" v-bind="head('unused', 'writes')" @sort="toggle('unused', 'writes')" />
								<span v-else />
								<SortHead right :label="t('performance.indexes.size')" v-bind="head('unused', 'size')" @sort="toggle('unused', 'size')" />
								<span />
							</div>
							<div v-for="i in unused" :key="`${i.schema}.${i.table}.${i.index}`" class="group grid h-8 items-center gap-3 border-b border-zinc-900/[0.06] px-4 hover:bg-zinc-50" :class="unusedCols">
								<span class="truncate font-mono text-zinc-500" :title="qualified(i.schema, i.table)" data-selectable>{{ qualified(i.schema, i.table) }}</span>
								<span class="truncate font-mono text-zinc-800" :title="i.index" data-selectable>{{ i.index }}</span>
								<span class="truncate font-mono text-zinc-400" :title="i.definition" data-selectable>{{ i.definition }}</span>
								<span class="text-right font-mono text-zinc-600 tabular-nums">{{ i.writes === null || i.writes === undefined ? '' : formatCount(i.writes) }}</span>
								<span class="text-right font-mono text-zinc-600 tabular-nums">{{ size(i.sizeBytes) }}</span>
								<button type="button" class="tool" :title="t('performance.actions.copilot')" @click="askUnused(i)"><Sparkle class="size-3.5" /></button>
							</div>
						</PerformanceSection>
					</section>

					<section v-if="report.duplicateIndexes" data-anchor="duplicate" class="mt-5">
						<h3 class="flex h-8 items-center gap-2 border-y border-zinc-200 px-4 font-medium text-zinc-700" :title="t('performance.indexes.duplicateHint')">
							{{ t('connPage.stats.duplicate') }}<span class="font-mono text-[11px] font-normal text-zinc-400 tabular-nums">{{ duplicates.length || '' }}</span>
						</h3>
						<PerformanceSection :section="report.duplicateIndexes" :family="family" :empty="t('performance.indexes.duplicateNone')">
							<div class="grid h-8 items-center gap-3 border-b border-zinc-200 px-4 text-zinc-500" :class="duplicateCols">
								<SortHead :label="t('performance.indexes.table')" v-bind="head('duplicate', 'table')" @sort="toggle('duplicate', 'table')" />
								<SortHead :label="t('performance.indexes.index')" v-bind="head('duplicate', 'index')" @sort="toggle('duplicate', 'index')" />
								<span>{{ t('connPage.stats.columns.covers') }}</span>
								<SortHead right :label="t('performance.indexes.size')" v-bind="head('duplicate', 'size')" @sort="toggle('duplicate', 'size')" />
								<span />
							</div>
							<div v-for="d in duplicates" :key="`${d.schema}.${d.table}.${d.index}`" class="group grid h-8 items-center gap-3 border-b border-zinc-900/[0.06] px-4 hover:bg-zinc-50" :class="duplicateCols">
								<span class="truncate font-mono text-zinc-500" :title="qualified(d.schema, d.table)" data-selectable>{{ qualified(d.schema, d.table) }}</span>
								<span class="truncate font-mono text-zinc-800" :title="d.definition || d.index" data-selectable>{{ d.index }}</span>
								<span class="truncate text-zinc-600" :title="relation(d)"
									><span class="font-mono text-zinc-800">{{ d.coveredBy }}</span> · {{ t(d.kind === 'exact' ? 'connPage.stats.exact' : 'connPage.stats.prefix') }}</span
								>
								<span class="text-right font-mono text-zinc-600 tabular-nums">{{ size(d.sizeBytes) }}</span>
								<button type="button" class="tool" :title="t('performance.actions.copilot')" @click="askDuplicate(d)"><Sparkle class="size-3.5" /></button>
							</div>
						</PerformanceSection>
					</section>
				</template>

				<!-- ---- tables ---- -->
				<template v-else-if="view === 'tables'">
					<PerformanceSection :section="report.tables" :family="family" :empty="t('performance.tables.none')">
						<div class="min-w-[50rem]">
							<div class="sticky top-0 z-10 grid h-8 items-center gap-3 border-b border-zinc-200 bg-white px-4 text-zinc-500" :class="tableCols" :title="t('connPage.stats.tablesHint')">
								<SortHead :label="t('performance.tables.table')" v-bind="head('tables', 'table')" @sort="toggle('tables', 'table')" />
								<SortHead right :label="t('performance.tables.live')" v-bind="head('tables', 'live')" @sort="toggle('tables', 'live')" />
								<SortHead right :label="t('performance.tables.dead')" v-bind="head('tables', 'dead')" @sort="toggle('tables', 'dead')" />
								<SortHead right :label="t('performance.tables.bloat')" :title="t('performance.tables.bloatHint')" v-bind="head('tables', 'bloat')" @sort="toggle('tables', 'bloat')" />
								<SortHead :label="t('performance.tables.vacuum')" v-bind="head('tables', 'vacuum')" @sort="toggle('tables', 'vacuum')" />
								<SortHead :label="t('performance.tables.analyze')" v-bind="head('tables', 'analyze')" @sort="toggle('tables', 'analyze')" />
								<span />
							</div>
							<div v-for="r in tables" :key="`${r.schema}.${r.table}`" class="group grid h-8 items-center gap-3 border-b border-zinc-900/[0.06] px-4 hover:bg-zinc-50" :class="tableCols">
								<span class="truncate font-mono text-zinc-800" :title="qualified(r.schema, r.table)" data-selectable>{{ qualified(r.schema, r.table) }}</span>
								<span class="text-right font-mono text-zinc-600 tabular-nums">{{ formatCount(r.liveRows) }}</span>
								<span class="text-right font-mono tabular-nums" :class="hasManyDead(r) ? 'text-amber-700' : 'text-zinc-600'" :title="hasManyDead(r) ? t('performance.tables.manyDead') : undefined"
									>{{ formatCount(r.deadRows) }}<span v-if="r.deadRows" class="text-zinc-400"> · {{ Math.round(deadShare(r) * 100) }} %</span></span
								>
								<span class="text-right font-mono text-zinc-600 tabular-nums">{{ size(r.bloatBytes) }}</span>
								<span class="truncate text-zinc-600 tabular-nums">{{ when(latest(r.lastVacuum, r.lastAutovacuum)) }}</span>
								<span class="truncate tabular-nums" :class="notAnalyzed(r) ? 'text-amber-700' : 'text-zinc-600'">{{ when(latest(r.lastAnalyze, r.lastAutoanalyze)) }}</span>
								<button type="button" class="tool" :title="t('performance.actions.copilot')" @click="askTable(r)"><Sparkle class="size-3.5" /></button>
							</div>
						</div>
					</PerformanceSection>
				</template>

				<!-- ---- server ---- -->
				<template v-else>
					<PerformanceSection :section="report.metrics" :family="family" :empty="t('performance.notAvailable')">
						<dl class="max-w-xl border-b border-zinc-200">
							<div v-if="metric('cacheHit')" class="grid min-h-8 grid-cols-[10rem_9rem_minmax(0,1fr)] items-center gap-3 border-b border-zinc-900/[0.06] px-4 py-1.5">
								<dt class="text-zinc-500">{{ t('performance.metrics.cacheHit') }}</dt>
								<dd class="text-right font-mono tabular-nums" :class="(metric('cacheHit')?.value ?? 1) < CACHE_HIT_MIN ? 'text-amber-700' : 'text-zinc-900'">{{ formatPercent(metric('cacheHit')?.value ?? 0) }}</dd>
								<dd class="text-[11px] leading-snug text-zinc-400">{{ t('performance.metrics.cacheHitHint') }}</dd>
							</div>
							<div v-if="metric('connections')" class="grid min-h-8 grid-cols-[10rem_9rem_minmax(0,1fr)] items-center gap-3 border-b border-zinc-900/[0.06] px-4 py-1.5">
								<dt class="text-zinc-500">{{ t('performance.metrics.connections') }}</dt>
								<dd class="text-right font-mono tabular-nums" :class="connectionsHigh ? 'text-amber-700' : 'text-zinc-900'">
									{{
										metric('connections')?.max
											? t('performance.metrics.connectionsOf', { used: formatCount(metric('connections')?.value ?? 0), max: formatCount(metric('connections')?.max ?? 0) })
											: formatCount(metric('connections')?.value ?? 0)
									}}
								</dd>
								<dd class="text-[11px] leading-snug text-zinc-400">{{ t('performance.metrics.connectionsHint') }}</dd>
							</div>
							<div v-if="metric('statsSince')" class="grid min-h-8 grid-cols-[10rem_9rem_minmax(0,1fr)] items-center gap-3 px-4 py-1.5">
								<dt class="text-zinc-500">{{ t('performance.metrics.statsSince') }}</dt>
								<dd class="text-right font-mono whitespace-nowrap text-zinc-900 tabular-nums">{{ formatDateTime(new Date(metric('statsSince')?.value ?? 0).toISOString()) }}</dd>
								<dd class="text-[11px] leading-snug text-zinc-400">{{ t('performance.metrics.statsSinceHint') }}</dd>
							</div>
						</dl>
					</PerformanceSection>
					<p class="px-4 py-3 text-[11px] text-zinc-400">{{ t('performance.readOnlyNote', { seconds }) }}</p>
					<p v-if="insights.reportAt" class="px-4 text-[11px] text-zinc-400 tabular-nums">{{ t('connPage.updated', { time: insights.reportAt.toLocaleTimeString() }) }}</p>
				</template>
			</div>
		</div>

		<aside v-if="selected && view === 'statements'" class="flex w-[24rem] shrink-0 flex-col border-l border-zinc-200">
			<div class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 pr-2 pl-4">
				<span class="font-medium text-zinc-900">{{ t('connPage.stats.detail.title') }}</span>
				<span v-if="selected.database" class="truncate font-mono text-zinc-400">{{ selected.database }}</span>
				<button type="button" class="tool ml-auto" :title="t('connPage.close')" @click="selectedId = null"><X class="size-4" /></button>
			</div>
			<div class="min-h-0 flex-1 overflow-y-auto">
				<div class="px-4 pt-3 pb-3">
					<p v-if="hiddenText(selected)" class="text-zinc-500">{{ t('connPage.stats.detail.hiddenText') }}</p>
					<div v-else class="overflow-hidden rounded-md border border-zinc-200"><UiCodeView :text="selected.query" language="sql" :engine="connection.engine" fit :max-height="360" /></div>
				</div>
				<dl class="border-y border-zinc-200">
					<div
						v-for="row in [
							{ label: t('performance.statements.calls'), value: formatCount(selected.calls) },
							{ label: t('performance.statements.total'), value: formatDuration(selected.totalMs) },
							{ label: t('connPage.stats.detail.share'), value: formatPercent(selected.totalMs / totalTime) },
							{ label: t('performance.statements.mean'), value: formatDuration(selected.meanMs) },
							{ label: t('performance.statements.rows'), value: formatCount(selected.rows) },
							{ label: statementLabel('read'), value: readValue(selected) === null ? '' : formatCount(readValue(selected) ?? 0) },
							{ label: t('connPage.stats.detail.cacheHits'), value: selected.hitBlocks === null ? '' : formatCount(selected.hitBlocks) },
						].filter(r => r.value)"
						:key="row.label"
						class="grid h-8 grid-cols-[minmax(0,1fr)_8rem] items-center gap-3 border-b border-zinc-900/[0.06] px-4 last:border-b-0"
					>
						<dt class="text-zinc-500">{{ row.label }}</dt>
						<dd class="text-right font-mono text-zinc-800 tabular-nums">{{ row.value }}</dd>
					</div>
				</dl>
			</div>
			<div class="flex shrink-0 flex-wrap items-center gap-2 border-t border-zinc-200 px-4 py-2.5">
				<button v-if="!hiddenText(selected)" type="button" class="labeled" @click="openInConsole(selected.query)"><SquareTerminal class="size-3.5" />{{ t('connPage.stats.detail.console') }}</button>
				<button v-if="explainSql" type="button" class="labeled" :title="t('connPage.stats.detail.explainHint')" @click="openInConsole(explainSql)"><Gauge class="size-3.5" />{{ t('connPage.stats.detail.explain') }}</button>
				<button type="button" class="labeled" @click="askStatement(selected)"><Sparkle class="size-3.5" />{{ t('connPage.stats.detail.copilot') }}</button>
			</div>
		</aside>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-6 place-items-center rounded-md text-zinc-400 opacity-0 transition hover:bg-zinc-100 hover:text-zinc-900 group-hover:opacity-100;
	}
	aside .tool {
		@apply size-7 text-zinc-500 opacity-100;
	}
	.labeled {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md border border-zinc-200 px-2 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900;
	}
</style>
