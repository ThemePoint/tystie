<script setup lang="ts">
	import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RefreshCw, X } from 'lucide-vue-next';
	import '../boards/boardPalette.css';
	import type { CellValue } from '../../../shared/ipc';
	import { PROFILE_DEFAULT_SAMPLE, PROFILE_SAMPLES, type ColumnProfile, type ProfileKind } from '../../../shared/inspect';
	import { formatCount } from '../../format';
	import { cleanError } from '../query/useStatementRunner';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { useEscapeClose } from '../../composables/useEscapeClose';
	import UiSelect from '../ui/UiSelect.vue';
	import { formatStat, profileValues } from './columnProfile';

	/**
	 * A column's profile beside the grid. Tables: aggregate queries on the server (read-only, a row
	 * limit to choose, a timeout). Console results: computed from the rows loaded here.
	 */
	const props = defineProps<{
		column: string;
		kind: ProfileKind;
		type?: string;
		/** A table: profiled on the server, with the page's filter. */
		table?: { connectionId: string; schema: string; table: string; where?: string } | null;
		/** Loaded rows (console results): the column's values; `truncated` when the result has more. */
		values?: () => (CellValue | undefined)[];
		truncated?: boolean;
	}>();
	const emit = defineEmits<{ close: [] }>();
	const { t, locale } = useI18n();

	const SAMPLE_KEY = 'querynook.profileSample';
	const savedSample = localStorage.getItem(SAMPLE_KEY);
	const sample = ref<number>(savedSample !== null && PROFILE_SAMPLES.includes(Number(savedSample) as never) ? Number(savedSample) : PROFILE_DEFAULT_SAMPLE);
	watch(sample, n => localStorage.setItem(SAMPLE_KEY, String(n)));
	const sampleText = computed<string>({ get: () => String(sample.value), set: v => (sample.value = Number(v)) });
	const sampleOptions = computed(() => PROFILE_SAMPLES.map(n => ({ value: String(n), label: n ? t('results.profile.sampleN', { n: formatCount(n) }) : t('results.profile.sampleAll') })));

	const profile = shallowRef<ColumnProfile | null>(null);
	const error = ref<string>('');
	const running = ref<boolean>(false);
	let request: { connectionId: string; requestId: string } | null = null;
	function cancel(): void {
		if (request) void window.api.connections.inspect(request.connectionId, { op: 'cancel', requestId: request.requestId }).catch(() => undefined);
		request = null;
	}
	async function load(): Promise<void> {
		cancel();
		error.value = '';
		if (!props.table) {
			profile.value = props.values ? profileValues(props.values(), props.kind) : null;
			return;
		}
		const mine = { connectionId: props.table.connectionId, requestId: crypto.randomUUID() };
		request = mine;
		running.value = true;
		profile.value = null;
		try {
			const response = await window.api.connections.inspect(mine.connectionId, {
				op: 'profile',
				requestId: mine.requestId,
				schema: props.table.schema,
				table: props.table.table,
				column: props.column,
				kind: props.kind,
				sample: sample.value,
				...(props.table.where?.trim() ? { where: props.table.where } : {}),
			});
			if (request === mine && response.op === 'profile') profile.value = response.profile;
		} catch (err) {
			if (request === mine) error.value = cleanError(err);
		} finally {
			if (request === mine) {
				running.value = false;
				request = null;
			}
		}
	}
	watch(() => [props.column, props.kind, props.table?.table, props.table?.where, sample.value], load, { immediate: true });
	onBeforeUnmount(cancel);

	const p = computed(() => profile.value);
	const nonNull = computed(() => (p.value ? p.value.rows - p.value.nulls : 0));
	const percent = (n: number, of: number): string => (of ? `${((n / of) * 100).toLocaleString(locale.value, { maximumFractionDigits: n && n < of / 1000 ? 2 : 1 })} %` : '–');
	const topMax = computed(() => Math.max(1, ...(p.value?.top.map(v => v.count) ?? [])));
	const histMax = computed(() => Math.max(1, ...(p.value?.histogram?.map(b => b.count) ?? [])));
	/** Every value occurs once: the top list says nothing then. */
	const allDistinct = computed(() => !!p.value && nonNull.value > 0 && p.value.distinct === nonNull.value);
	const note = computed(() => {
		const v = p.value;
		if (!v) return '';
		if (!props.table) return [t('results.profile.loadedNote', { n: formatCount(v.rows) }), props.truncated ? t('results.profile.loadedTruncated') : ''].filter(Boolean).join(' ');
		const base = v.sampled ? t('results.profile.sampledNote', { n: formatCount(v.rows) }) : t('results.profile.fullNote', { n: formatCount(v.rows) });
		return props.table.where?.trim() ? `${base} ${t('results.profile.filteredNote')}` : base;
	});
	const shownValue = (value: string): string => (value === '' ? t('results.profile.emptyString') : value);

	const panel = ref<HTMLElement | null>(null);
	const area = computed(() => panel.value?.parentElement ?? null);
	const panelSize = useSidePanel('profile', area, 340);
	useEscapeClose(panel, () => emit('close'));
</script>

<template>
	<aside ref="panel" class="relative flex h-full shrink-0 flex-col border-l border-zinc-200 bg-white" :style="{ width: `${panelSize.width.value}px` }" data-testid="column-profile">
		<div class="panel-edge" role="separator" aria-orientation="vertical" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
		<header class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 pr-1.5 pl-4">
			<span class="shrink-0 text-xs font-medium text-zinc-700">{{ t('results.profile.title') }}</span>
			<span class="min-w-0 truncate font-mono text-xs text-zinc-500" :title="column">{{ column }}</span>
			<span v-if="type" class="hidden min-w-0 truncate font-mono text-[11px] text-zinc-400 sm:inline">{{ type }}</span>
			<span class="ml-auto" />
			<button v-if="table" type="button" class="tool" :title="t('results.profile.retry')" :disabled="running" @click="load"><RefreshCw class="size-3.5" :class="{ 'animate-spin': running }" /></button>
			<button type="button" class="tool" :title="t('results.profile.close')" @click="emit('close')"><X class="size-4" /></button>
		</header>

		<div class="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-xs" data-selectable>
			<p v-if="error" class="rounded-md bg-danger-soft px-2.5 py-2 text-danger">{{ t('results.profile.failed', { message: error }) }}</p>
			<p v-else-if="running" class="py-2 text-zinc-400">{{ t('results.profile.running') }}</p>
			<template v-else-if="p">
				<dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 tabular-nums">
					<dt class="text-zinc-500">{{ t('results.profile.rows') }}</dt>
					<dd class="text-right text-zinc-800">{{ formatCount(p.rows) }}</dd>
					<dt class="text-zinc-500">{{ t('results.profile.nulls') }}</dt>
					<dd class="text-right text-zinc-800">
						{{ formatCount(p.nulls) }} <span class="text-zinc-400">· {{ percent(p.nulls, p.rows) }}</span>
					</dd>
					<dt class="text-zinc-500">{{ t('results.profile.distinct') }}</dt>
					<dd class="text-right text-zinc-800">
						<span v-if="p.sampled" class="text-zinc-400" :title="note">≈ </span>{{ formatCount(p.distinct) }}
						<span v-if="allDistinct" class="text-zinc-400">· {{ t('results.profile.distinctAll') }}</span>
					</dd>
					<template v-if="kind === 'number' || kind === 'time'">
						<dt class="text-zinc-500">{{ t('results.profile.min') }}</dt>
						<dd class="truncate text-right font-mono text-zinc-800" :title="p.min">{{ formatStat(p.min, kind, locale) }}</dd>
						<dt class="text-zinc-500">{{ t('results.profile.max') }}</dt>
						<dd class="truncate text-right font-mono text-zinc-800" :title="p.max">{{ formatStat(p.max, kind, locale) }}</dd>
						<dt class="text-zinc-500">{{ t('results.profile.avg') }}</dt>
						<dd class="truncate text-right font-mono text-zinc-800" :title="p.avg">{{ formatStat(p.avg, kind, locale) }}</dd>
					</template>
					<template v-if="p.length">
						<dt class="text-zinc-500">{{ t('results.profile.length') }}</dt>
						<dd class="text-right text-zinc-800">
							{{ t('results.profile.lengthValue', { min: formatCount(p.length.min), max: formatCount(p.length.max), avg: p.length.avg.toLocaleString(locale, { maximumFractionDigits: 1 }) }) }}
						</dd>
					</template>
				</dl>
				<!-- NULL share as a thin track: filled part = values present. -->
				<div v-if="p.rows" class="mt-2.5 h-1 overflow-hidden rounded-full bg-zinc-100" :title="`${t('results.profile.nulls')} ${percent(p.nulls, p.rows)}`">
					<div class="h-full rounded-full bg-[var(--series-1)]" :style="{ width: `${(nonNull / p.rows) * 100}%` }" />
				</div>

				<p v-if="nonNull === 0" class="mt-4 text-zinc-400">{{ t('results.profile.empty') }}</p>
				<template v-else>
					<section v-if="p.histogram?.length" class="mt-5">
						<h3 class="mb-2 font-medium text-zinc-700">{{ t('results.profile.distribution') }}</h3>
						<div class="flex h-16 items-end gap-0.5">
							<div v-for="(b, i) in p.histogram" :key="i" class="group relative flex h-full min-w-0 flex-1 items-end" :title="`${b.from} – ${b.to}: ${formatCount(b.count)}`">
								<div class="w-full rounded-t-[3px] bg-[var(--series-1)] opacity-85 group-hover:opacity-100" :style="{ height: b.count ? `${Math.max(2, (b.count / histMax) * 100)}%` : '0' }" />
							</div>
						</div>
						<div class="mt-1 flex justify-between gap-2 font-mono text-[11px] text-zinc-400">
							<span class="truncate">{{ p.histogram[0].from }}</span>
							<span class="truncate">{{ p.histogram[p.histogram.length - 1].to }}</span>
						</div>
					</section>

					<section v-if="p.top.length && !allDistinct" class="mt-5">
						<h3 class="mb-2 font-medium text-zinc-700">{{ t('results.profile.top') }}</h3>
						<ul class="space-y-1">
							<li v-for="item in p.top" :key="item.value" class="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2" :title="`${item.value}: ${formatCount(item.count)}`">
								<span class="truncate font-mono text-zinc-700" :class="item.value === '' ? 'text-zinc-400 italic' : ''">{{ shownValue(item.value) }}</span>
								<span class="h-3.5 min-w-0">
									<span class="block h-full rounded-r-[4px] bg-[var(--series-1)] opacity-85" :style="{ width: `${Math.max(1.5, (item.count / topMax) * 100)}%` }" />
								</span>
								<span class="text-right text-zinc-500 tabular-nums"
									>{{ formatCount(item.count) }} <span class="text-zinc-400">· {{ percent(item.count, p.rows) }}</span></span
								>
							</li>
						</ul>
					</section>
				</template>
			</template>
		</div>

		<footer class="flex shrink-0 items-start gap-2 border-t border-zinc-200 px-4 py-2 text-[11px] text-zinc-500">
			<p class="min-w-0 flex-1 leading-4">
				{{ note }}
				<span v-if="p" class="text-zinc-400">{{ t('results.profile.duration', { ms: formatCount(p.durationMs) }) }}</span>
			</p>
			<span v-if="table" class="flex shrink-0 items-center gap-1 text-zinc-400"
				>{{ t('results.profile.sample') }}<UiSelect v-model="sampleText" :options="sampleOptions" :label="t('results.profile.sample')" variant="quiet" align="right"
			/></span>
		</footer>
	</aside>
</template>

<style scoped>
	@reference '../../style.css';

	.panel-edge {
		@apply absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-zinc-300/50 active:bg-zinc-400/50;
	}
	.tool {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
</style>
