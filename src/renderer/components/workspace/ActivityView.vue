<script setup lang="ts">
	import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { CircleStop, Search, X, XCircle } from 'lucide-vue-next';
	import { dialectOf } from '../../../shared/platforms';
	import type { ActivitySession, Connection } from '../../../shared/ipc';
	import { isProtected } from '../../composables/useEnvironments';
	import { useExplorer } from '../../composables/useExplorer';
	import { useConfirm } from '../../composables/useConfirm';
	import { useQueryDocs } from '../../composables/useQueryDocs';
	import { refreshHeld, useHeldTransactions } from '../../composables/useHeldTransactions';
	import { insightsJump, insightsOf, loadSessions } from '../../composables/useConnectionInsights';
	import { formatDateTime, formatDuration } from '../../format';
	import { cleanError } from '../query/useStatementRunner';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiCodeView from '../ui/UiCodeView.vue';
	import NotConnected from './NotConnected.vue';
	import { LONG_MS, isIdle, isLongRunning } from './attention';
	import PlatformInfoSections from './PlatformInfoSections.vue';
	import { hasPlatformInfo } from '../../../shared/platformInfo';
	import { platformInfoOf } from '../../composables/usePlatformInfo';

	/**
	 * Sessions on the server: who waits for whom (as a tree, root blocker on top), what runs long, what is
	 * idle in a transaction, and which sessions tystie opened itself. A session can be stopped from here.
	 */
	const props = defineProps<{ connection: Connection }>();
	const { t } = useI18n();
	const { statusOf, selectDocument } = useExplorer();
	const { confirm } = useConfirm();
	const docs = useQueryDocs();
	const { held } = useHeldTransactions();
	const status = computed(() => statusOf(props.connection.id));
	const insights = computed(() => insightsOf(props.connection.id));
	const sessions = computed(() => insights.value.sessions ?? []);
	/** SQL Server can only end a whole session. */
	const canCancel = computed(() => dialectOf(props.connection.engine) !== 'sqlserver');
	/** StarRocks' and Doris' loads, RisingWave's streaming jobs: above the sessions. */
	const infoHere = computed(() => hasPlatformInfo(props.connection.engine) && (platformInfoOf(props.connection.id).info?.sections ?? []).some(s => s.place === 'activity'));

	const actionError = ref<string>('');
	const search = ref<string>('');
	const hideIdle = ref<boolean>(false);
	const onlyOwn = ref<boolean>(false);
	const selectedId = ref<string | null>(null);

	// ---- loading: once on open (unless just loaded), then on request or every 2 or 5 s while shown ----

	const auto = ref<0 | 2000 | 5000>(0);
	const AUTO_STEPS = [0, 2000, 5000] as const;
	const visible = ref<boolean>(document.visibilityState === 'visible');
	const onVisibility = (): void => void (visible.value = document.visibilityState === 'visible');
	let timer: ReturnType<typeof setInterval> | undefined;
	watch(
		[status, auto, visible, () => props.connection.id],
		() => {
			clearInterval(timer);
			if (status.value !== 'connected') return;
			const at = insights.value.sessionsAt;
			if (!at || Date.now() - at.getTime() > 10_000) void loadSessions(props.connection.id);
			if (auto.value && visible.value) timer = setInterval(() => void loadSessions(props.connection.id), auto.value);
		},
		{ immediate: true },
	);
	onMounted(() => {
		document.addEventListener('visibilitychange', onVisibility);
		void refreshHeld();
	});
	onBeforeUnmount(() => {
		clearInterval(timer);
		document.removeEventListener('visibilitychange', onVisibility);
		clearTimeout(highlightTimer);
	});

	// ---- tystie's own sessions ----

	/** Held console transactions on this connection, by the server's session id. */
	const consoleOf = computed(() => {
		const map = new Map<string, { key: string; name: string }>();
		for (const tx of held.values()) {
			if (tx.connectionId !== props.connection.id || !tx.serverPid) continue;
			const [kind, id] = [tx.key.slice(0, tx.key.indexOf(':')), tx.key.slice(tx.key.indexOf(':') + 1)];
			const name = kind === 'file' ? docs.files.value.find(f => f.id === id)?.name : docs.consoles.value.find(c => c.id === id)?.name;
			map.set(tx.serverPid, { key: tx.key, name: name ?? tx.key });
		}
		return map;
	});
	const isOwn = (s: ActivitySession): boolean => s.application === 'tystie' || consoleOf.value.has(s.id);
	function openOwn(s: ActivitySession): void {
		const own = consoleOf.value.get(s.id);
		if (!own) return;
		const colon = own.key.indexOf(':');
		selectDocument({ kind: own.key.slice(0, colon) === 'file' ? 'file' : 'console', id: own.key.slice(colon + 1), connectionId: props.connection.id });
	}

	// ---- blocking chains ----

	const byId = computed(() => new Map(sessions.value.map(s => [s.id, s])));
	/** Sessions blocked by the given one. */
	const waitersOf = computed(() => {
		const map = new Map<string, ActivitySession[]>();
		for (const s of sessions.value) {
			if (!s.blockedBy.length) continue;
			// Under the blocker that is itself blocked, so a chain reads top to bottom.
			const parent = s.blockedBy.find(id => byId.value.get(id)?.blockedBy.length) ?? s.blockedBy[0];
			map.set(parent, [...(map.get(parent) ?? []), s]);
		}
		return map;
	});
	type ChainRow = { id: string; session: ActivitySession | null; depth: number; blocks: number };
	const chains = computed<ChainRow[]>(() => {
		const blockedIds = new Set(sessions.value.filter(s => s.blockedBy.length).map(s => s.id));
		if (!blockedIds.size) return [];
		const roots = [...waitersOf.value.keys()].filter(id => !blockedIds.has(id));
		// A cycle (deadlock until the server breaks it) has no root: start anywhere.
		if (!roots.length) roots.push([...blockedIds][0]);
		const out: ChainRow[] = [];
		const seen = new Set<string>();
		const walk = (id: string, depth: number): void => {
			if (seen.has(id)) return;
			seen.add(id);
			const waiters = waitersOf.value.get(id) ?? [];
			out.push({ id, session: byId.value.get(id) ?? null, depth, blocks: sessions.value.filter(s => s.blockedBy.includes(id)).length });
			for (const w of [...waiters].sort((a, b) => (b.lock?.waitMs ?? 0) - (a.lock?.waitMs ?? 0))) walk(w.id, depth + 1);
		};
		for (const root of roots) walk(root, 0);
		return out;
	});

	// ---- the list ----

	const isIdleTx = (s: ActivitySession): boolean => (s.idleInTransactionMs ?? 0) >= LONG_MS;
	const shown = computed(() => {
		const q = search.value.trim().toLowerCase();
		return sessions.value.filter(s => (!hideIdle.value || !isIdle(s)) && (!onlyOwn.value || isOwn(s)) && (!q || [s.id, s.user, s.client, s.database, s.application, s.state, s.query].some(v => v.toLowerCase().includes(q))));
	});
	const activeCount = computed(() => sessions.value.filter(s => !isIdle(s)).length);
	const blocking = computed(() => new Set(sessions.value.flatMap(s => s.blockedBy)));
	const marker = (s: ActivitySession): string => (s.blockedBy.length ? 'bg-rose-500' : isLongRunning(s) || isIdleTx(s) ? 'bg-amber-500' : '');
	/** Idle in a transaction: for how long; idle: nothing; else how long the statement runs. */
	const durationOf = (s: ActivitySession): number | null => s.idleInTransactionMs ?? (isIdle(s) ? null : s.durationMs);
	const lockText = (s: ActivitySession): string => (s.lock ? t('connPage.sessions.lockOn', { mode: s.lock.mode || '?', relation: s.lock.relation || '?' }) : '');

	// ---- marks from the overview's "Needs attention" ----

	const highlight = ref<Set<string>>(new Set());
	let highlightTimer: ReturnType<typeof setTimeout> | undefined;
	const list = ref<HTMLElement | null>(null);
	watch(
		insightsJump,
		async jump => {
			if (!jump || jump.connectionId !== props.connection.id || jump.section !== 'activity') return;
			insightsJump.value = null;
			if (jump.anchor) {
				await nextTick();
				list.value?.querySelector(`[data-info-section="${CSS.escape(jump.anchor)}"]`)?.scrollIntoView({ block: 'start' });
				return;
			}
			highlight.value = new Set(jump.sessions);
			search.value = '';
			onlyOwn.value = false;
			if (jump.sessions.some(id => byId.value.get(id) && isIdle(byId.value.get(id)!))) hideIdle.value = false;
			clearTimeout(highlightTimer);
			highlightTimer = setTimeout(() => (highlight.value = new Set()), 4000);
			await nextTick();
			list.value?.querySelector('[data-marked="true"]')?.scrollIntoView({ block: 'nearest' });
		},
		{ immediate: true },
	);

	// ---- details panel ----

	const selected = computed(() => (selectedId.value ? (byId.value.get(selectedId.value) ?? null) : null));
	watch(selected, s => {
		if (!s && selectedId.value && insights.value.sessions) selectedId.value = null;
	});
	const select = (id: string): void => void (selectedId.value = selectedId.value === id ? null : id);

	// ---- stop ----

	async function stop(session: ActivitySession, cancel: boolean): Promise<void> {
		const production = isProtected(props.connection);
		const ok = await confirm({
			title: t(cancel ? 'connPage.sessions.cancelTitle' : 'connPage.sessions.terminateTitle', { id: session.id }),
			message: [t(cancel ? 'connPage.sessions.cancelMessage' : 'connPage.sessions.terminateMessage'), production ? t('connPage.sessions.protected') : ''].filter(Boolean).join(' '),
			detail: session.query ? session.query.slice(0, 300) : undefined,
			confirmLabel: t(cancel ? 'connPage.sessions.cancel' : 'connPage.sessions.terminate'),
			cancelLabel: t('connPage.sessions.keep'),
			destructive: true,
			...(production ? { typeToConfirm: props.connection.name, typeLabel: t('connPage.sessions.typeName', { name: props.connection.name }) } : {}),
		});
		if (!ok) return;
		try {
			await window.api.connections.terminate(props.connection.id, session.id, cancel);
			actionError.value = '';
		} catch (err) {
			actionError.value = cleanError(err);
		}
		await loadSessions(props.connection.id);
	}
	const canStop = (s: ActivitySession | null): s is ActivitySession => !!s;
	const cols = 'grid-cols-[0.5rem_5.5rem_minmax(5rem,8rem)_minmax(6rem,10rem)_minmax(6rem,11rem)_5.5rem_minmax(8rem,1fr)_3.75rem]';
</script>

<template>
	<NotConnected v-if="status !== 'connected'" :status="status" :connection-id="connection.id" />
	<div v-else class="flex h-full">
		<div class="flex min-w-0 flex-1 flex-col">
			<div class="flex h-10 shrink-0 items-center gap-3 overflow-hidden border-b border-zinc-200 pr-2 pl-4 text-xs whitespace-nowrap">
				<span class="shrink-0 text-zinc-500 tabular-nums">{{ t('connPage.sessions.summary', { active: activeCount, total: sessions.length }) }}</span>
				<span class="ml-auto" />
				<label class="flex h-7 w-52 min-w-28 shrink items-center gap-2 rounded-md border border-zinc-200 bg-white px-2 focus-within:border-zinc-400">
					<Search class="size-3.5 shrink-0 text-zinc-400" />
					<input v-model="search" class="min-w-0 flex-1 bg-transparent outline-none placeholder:text-zinc-400" :placeholder="t('connPage.sessions.search')" />
				</label>
				<label class="flex shrink-0 cursor-pointer items-center gap-1.5 text-zinc-600"><UiCheckbox v-model="hideIdle" />{{ t('connPage.sessions.hideIdle') }}</label>
				<label class="flex shrink-0 cursor-pointer items-center gap-1.5 text-zinc-600"><UiCheckbox v-model="onlyOwn" />{{ t('connPage.sessions.onlyOwn') }}</label>
				<span class="flex shrink-0 items-center gap-1.5 text-zinc-500" :title="t('connPage.sessions.autoHint')">
					<span :class="{ hidden: selected }">{{ t('connPage.sessions.auto') }}</span>
					<span class="flex h-7 items-center rounded-md bg-zinc-100 p-0.5" role="radiogroup" :aria-label="t('connPage.sessions.autoHint')">
						<button v-for="step in AUTO_STEPS" :key="step" type="button" role="radio" class="segment" :class="{ active: auto === step }" :aria-checked="auto === step" @click="auto = step">
							{{ step ? `${step / 1000} s` : t('connPage.sessions.autoOff') }}
						</button>
					</span>
				</span>
			</div>
			<p v-if="insights.sessionsError || actionError" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 text-xs text-danger" data-selectable>{{ actionError || insights.sessionsError }}</p>

			<div ref="list" class="min-h-0 flex-1 overflow-auto text-xs">
				<div v-if="hasPlatformInfo(connection.engine)" class="flex flex-col gap-6 px-4" :class="{ 'border-b border-zinc-200 py-4': infoHere }">
					<PlatformInfoSections :connection-id="connection.id" place="activity" />
				</div>
				<template v-if="chains.length">
					<h3 class="flex h-8 items-center border-b border-zinc-200 px-4 font-medium text-zinc-500">{{ t('connPage.sessions.chains') }}</h3>
					<div
						v-for="row in chains"
						:key="`chain-${row.id}`"
						class="group grid h-8 cursor-default items-center gap-3 border-b border-zinc-900/[0.06] pr-2 pl-4"
						:class="[cols, selectedId === row.id ? 'bg-zinc-100' : 'hover:bg-zinc-50']"
						@click="row.session && select(row.id)"
					>
						<span class="size-1.5 rounded-full" :class="row.depth ? 'bg-rose-500' : 'bg-zinc-900'" />
						<span class="flex items-center font-mono text-zinc-800 tabular-nums" :style="{ paddingLeft: `${row.depth * 14}px` }"><span v-if="row.depth" class="mr-1 text-zinc-300">└</span>{{ row.id }}</span>
						<span class="truncate text-zinc-700">{{ row.session?.user ?? '' }}</span>
						<span class="truncate text-zinc-500">
							<span v-if="row.session && isOwn(row.session)" class="own">{{ consoleOf.get(row.id)?.name ?? t('connPage.sessions.own') }}</span>
							<template v-else>{{ row.session?.application || '' }}</template>
						</span>
						<span class="truncate" :class="row.depth ? 'text-rose-700' : 'text-zinc-700'" :title="row.session ? lockText(row.session) : ''">
							<template v-if="row.depth && row.session?.lock">{{ lockText(row.session) }}</template>
							<template v-else-if="row.depth">{{ row.session?.state }}</template>
							<template v-else>{{ t('connPage.sessions.blocks', { n: row.blocks }, row.blocks) }}</template>
						</span>
						<span class="text-right font-mono tabular-nums" :class="row.depth ? 'text-rose-700' : 'text-zinc-600'">
							{{ row.depth ? formatDuration(row.session?.lock?.waitMs ?? row.session?.durationMs) : row.session ? formatDuration(durationOf(row.session)) : '' }}
						</span>
						<span class="truncate font-mono text-zinc-700" :title="row.session?.query">{{ row.session?.query || (row.session ? row.session.state : '') }}</span>
						<span class="flex justify-end gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
							<button v-if="canCancel && row.session?.query && !isIdle(row.session)" type="button" class="tool" :title="t('connPage.sessions.cancel')" @click.stop="stop(row.session, true)"><CircleStop class="size-3.5" /></button>
							<button v-if="canStop(row.session)" type="button" class="tool danger" :title="t('connPage.sessions.terminate')" @click.stop="stop(row.session, false)"><XCircle class="size-3.5" /></button>
						</span>
					</div>
					<h3 class="mt-4 flex h-8 items-center border-y border-zinc-200 px-4 font-medium text-zinc-500">{{ t('connPage.sessions.all') }}</h3>
				</template>

				<div class="sticky top-0 z-10 grid h-8 items-center gap-3 border-b border-zinc-200 bg-white pr-2 pl-4 text-zinc-500" :class="cols">
					<span />
					<span>{{ t('connPage.sessions.session') }}</span>
					<span>{{ t('connPage.sessions.user') }}</span>
					<span>{{ t('connPage.sessions.application') }}</span>
					<span>{{ t('connPage.sessions.state') }}</span>
					<span class="text-right">{{ t('connPage.sessions.duration') }}</span>
					<span>{{ t('connPage.sessions.statement') }}</span>
					<span />
				</div>
				<p v-if="!insights.sessionsAt && insights.loadingSessions" class="flex h-8 items-center px-4 text-zinc-400">{{ t('connPage.loading') }}</p>
				<p v-else-if="!shown.length" class="flex h-8 items-center px-4 text-zinc-400">{{ sessions.length ? t('connPage.sessions.noneFiltered') : t('connPage.sessions.none') }}</p>
				<div
					v-for="s in shown"
					:key="s.id"
					class="group grid h-8 cursor-default items-center gap-3 border-b border-zinc-900/[0.06] pr-2 pl-4 transition-colors duration-700"
					:class="[cols, highlight.has(s.id) ? 'bg-amber-50' : selectedId === s.id ? 'bg-zinc-100' : 'hover:bg-zinc-50']"
					:data-marked="highlight.has(s.id) ? 'true' : undefined"
					@click="select(s.id)"
				>
					<span class="size-1.5 rounded-full" :class="marker(s)" />
					<span class="truncate font-mono text-zinc-800 tabular-nums" :title="s.id" data-selectable>{{ s.id }}</span>
					<span class="truncate text-zinc-700" :title="s.user">{{ s.user || '–' }}</span>
					<span class="flex min-w-0 items-center gap-1.5 text-zinc-500">
						<button v-if="consoleOf.has(s.id)" type="button" class="own own-link" :title="t('connPage.sessions.ownConsole', { name: consoleOf.get(s.id)?.name })" @click.stop="openOwn(s)">{{ consoleOf.get(s.id)?.name }}</button>
						<span v-else-if="isOwn(s)" class="own" :title="t('connPage.sessions.ownHint')">{{ t('connPage.sessions.own') }}</span>
						<span v-else class="truncate" :title="[s.application, s.client].filter(Boolean).join(' · ')">{{ s.application || s.client }}</span>
					</span>
					<span class="truncate" :class="s.blockedBy.length ? 'text-rose-700' : isIdleTx(s) ? 'text-amber-700' : 'text-zinc-600'" :title="[s.state, s.wait !== s.state ? s.wait : ''].filter(Boolean).join(' · ')">
						{{ s.blockedBy.length && s.lock ? lockText(s) : s.state }}
					</span>
					<span class="text-right font-mono tabular-nums" :class="s.blockedBy.length ? 'text-rose-700' : isLongRunning(s) || isIdleTx(s) ? 'text-amber-700' : 'text-zinc-600'">{{
						durationOf(s) === null ? '' : formatDuration(durationOf(s))
					}}</span>
					<span class="truncate font-mono text-zinc-700" :title="s.query">{{ s.query }}</span>
					<span class="flex justify-end gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
						<button v-if="canCancel && s.query && !isIdle(s)" type="button" class="tool" :title="t('connPage.sessions.cancel')" @click.stop="stop(s, true)"><CircleStop class="size-3.5" /></button>
						<button type="button" class="tool danger" :title="t('connPage.sessions.terminate')" @click.stop="stop(s, false)"><XCircle class="size-3.5" /></button>
					</span>
				</div>
			</div>
		</div>

		<aside v-if="selected" class="flex w-[22rem] shrink-0 flex-col border-l border-zinc-200 text-xs">
			<div class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 pr-2 pl-4">
				<span class="size-1.5 rounded-full" :class="marker(selected) || 'bg-zinc-300'" />
				<span class="font-medium text-zinc-900"
					>{{ t('connPage.sessions.session') }} <span class="font-mono tabular-nums" data-selectable>{{ selected.id }}</span></span
				>
				<button v-if="consoleOf.has(selected.id)" type="button" class="own own-link" @click="openOwn(selected)">{{ consoleOf.get(selected.id)?.name }}</button>
				<span v-else-if="isOwn(selected)" class="own">{{ t('connPage.sessions.own') }}</span>
				<button type="button" class="tool ml-auto" :title="t('connPage.close')" @click="selectedId = null"><X class="size-4" /></button>
			</div>
			<div class="min-h-0 flex-1 overflow-y-auto">
				<dl class="border-b border-zinc-200">
					<div
						v-for="row in [
							{ label: t('connPage.sessions.user'), value: selected.user },
							{ label: t('connPage.sessions.application'), value: selected.application },
							{ label: t('connPage.sessions.client'), value: selected.client },
							{ label: t('connPage.sessions.database'), value: selected.database },
							{ label: t('connPage.sessions.state'), value: selected.state },
							{ label: t('connPage.sessions.wait'), value: selected.wait !== selected.state ? selected.wait : '' },
							{ label: t('connPage.sessions.started'), value: selected.startedAt ? formatDateTime(selected.startedAt) : '' },
							{ label: t('connPage.sessions.duration'), value: durationOf(selected) === null ? '' : formatDuration(durationOf(selected)) },
						].filter(r => r.value)"
						:key="row.label"
						class="grid min-h-8 grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-3 border-b border-zinc-900/[0.06] px-4 py-1.5 last:border-b-0"
					>
						<dt class="text-zinc-500">{{ row.label }}</dt>
						<dd class="break-words text-zinc-800" data-selectable>{{ row.value }}</dd>
					</div>
					<div v-if="selected.lock" class="grid min-h-8 grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-3 border-t border-zinc-900/[0.06] px-4 py-1.5">
						<dt class="text-zinc-500">{{ t('connPage.sessions.lock') }}</dt>
						<dd class="break-words text-rose-700" data-selectable>{{ lockText(selected) }} · {{ t('connPage.sessions.waits', { time: formatDuration(selected.lock.waitMs) }) }}</dd>
					</div>
					<div v-if="selected.blockedBy.length" class="grid min-h-8 grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-3 border-t border-zinc-900/[0.06] px-4 py-1.5">
						<dt class="text-zinc-500">{{ t('connPage.sessions.blockedBy') }}</dt>
						<dd class="flex flex-wrap gap-1.5">
							<button v-for="id in selected.blockedBy" :key="id" type="button" class="font-mono text-zinc-800 underline decoration-zinc-300 underline-offset-2 hover:decoration-zinc-600" @click="selectedId = id">{{ id }}</button>
						</dd>
					</div>
					<div v-if="blocking.has(selected.id)" class="grid min-h-8 grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-3 border-t border-zinc-900/[0.06] px-4 py-1.5">
						<dt class="text-zinc-500">{{ t('connPage.sessions.blocking') }}</dt>
						<dd class="flex flex-wrap gap-1.5">
							<button
								v-for="w in sessions.filter(x => x.blockedBy.includes(selected!.id))"
								:key="w.id"
								type="button"
								class="font-mono text-zinc-800 underline decoration-zinc-300 underline-offset-2 hover:decoration-zinc-600"
								@click="selectedId = w.id"
								>{{ w.id }}</button
							>
						</dd>
					</div>
				</dl>
				<div class="px-4 pt-3 pb-4">
					<p class="mb-1.5 text-zinc-500">{{ t('connPage.sessions.statement') }}</p>
					<div v-if="selected.query" class="overflow-hidden rounded-md border border-zinc-200"><UiCodeView :text="selected.query" language="sql" :engine="connection.engine" fit :max-height="320" /></div>
					<p v-else class="text-zinc-400">{{ t('connPage.sessions.noStatement') }}</p>
				</div>
			</div>
			<div class="flex shrink-0 flex-wrap items-center gap-2 border-t border-zinc-200 px-4 py-2.5">
				<button v-if="canCancel && selected.query && !isIdle(selected)" type="button" class="labeled" @click="stop(selected, true)"><CircleStop class="size-3.5" />{{ t('connPage.sessions.cancel') }}</button>
				<button type="button" class="labeled danger" @click="stop(selected, false)"><XCircle class="size-3.5" />{{ t('connPage.sessions.terminate') }}</button>
				<span v-if="!canCancel" class="text-[11px] text-zinc-400">{{ t('connPage.sessions.sqlServerOnlyEnd') }}</span>
			</div>
		</aside>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-6 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900;
	}
	.tool.danger {
		@apply hover:bg-rose-50 hover:text-rose-700;
	}
	.labeled {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md border border-zinc-200 px-2 font-medium text-zinc-700 transition-colors hover:bg-zinc-50 hover:text-zinc-900;
	}
	.labeled.danger {
		@apply hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700;
	}
	.segment {
		@apply h-6 rounded px-2 text-zinc-500 tabular-nums transition-colors hover:text-zinc-900;
	}
	.segment.active {
		@apply bg-white text-zinc-900 shadow-xs;
	}
	.own {
		@apply inline-flex h-[18px] max-w-full shrink-0 items-center truncate rounded border border-zinc-200 px-1.5 font-mono text-[11px] text-zinc-600;
	}
	.own-link {
		@apply hover:border-zinc-400 hover:text-zinc-900;
	}
</style>
