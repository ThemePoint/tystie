<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeftRight, ChevronDown } from 'lucide-vue-next';
	import { formatCount } from '../../format';
	import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu';
	import ResultDiff from './ResultDiff.vue';
	import ResultSideBySide from './ResultSideBySide.vue';
	import { diffResults, type DiffMatch } from './resultDiff';
	import { paramsPreview, statementPreview } from './statementPreview';
	import type { StatementOutcome } from './useStatementRunner';

	/**
	 * The Compare tab of a run with several results: two of them side by side as one diff. Rows only in
	 * the first are red, rows only in the second green, differing cells amber. When every result has at
	 * most one row (one id per run), all of them are shown side by side instead.
	 */
	const props = defineProps<{ outcomes: StatementOutcome[] }>();
	const { t } = useI18n();
	const { showContextMenu } = useContextMenu();

	/** Statements of the run that returned rows (index into `outcomes`). */
	const candidates = computed(() => props.outcomes.map((o, i) => ({ o, i })).filter(x => x.o.result && x.o.result.columns.length));
	/** Every result has at most one row: all side by side rather than two as a diff. */
	const single = computed(() => candidates.value.length >= 2 && candidates.value.every(x => x.o.result!.rows.length <= 1));
	const left = ref<number>(-1);
	const right = ref<number>(-1);
	// A new run: the first two results, unless the picked ones still fit.
	watch(
		candidates,
		list => {
			const ok = (i: number): boolean => list.some(x => x.i === i);
			if (!ok(left.value)) left.value = list[0]?.i ?? -1;
			if (!ok(right.value) || right.value === left.value) right.value = list.find(x => x.i !== left.value)?.i ?? -1;
		},
		{ immediate: true },
	);
	const a = computed(() => props.outcomes[left.value]?.result);
	const b = computed(() => props.outcomes[right.value]?.result);
	const label = (i: number): string => {
		const o = props.outcomes[i];
		return `${i + 1} · ${(o?.run !== undefined && paramsPreview(o.params)) || statementPreview(o?.sql ?? '')}`;
	};

	async function pick(event: MouseEvent, side: 'left' | 'right'): Promise<void> {
		const current = side === 'left' ? left.value : right.value;
		const items: ContextMenuItem[] = candidates.value.map(x => ({ id: String(x.i), label: label(x.i), detail: formatCount(x.o.result!.rows.length), checked: x.i === current }));
		const choice = await showContextMenu(event, items);
		if (choice === null || choice === undefined) return;
		if (side === 'left') left.value = Number(choice);
		else right.value = Number(choice);
	}
	const swap = (): void => void ([left.value, right.value] = [right.value, left.value]);

	// ---- pairing rows: a shared id-like column that is unique on both sides, else the position ----
	const shared = computed(() => (a.value && b.value ? b.value.columns.filter(c => a.value!.columns.includes(c)) : []));
	const unique = (rows: (string | null)[][], at: number): boolean => new Set(rows.map(r => r[at])).size === rows.length;
	const guessedKey = computed<string | null>(() => {
		if (!a.value || !b.value) return null;
		const ranked = [...shared.value].sort((x, y) => Number(!/^id$/i.test(x)) - Number(!/^id$/i.test(y)) || Number(!/_id$/i.test(x)) - Number(!/_id$/i.test(y)));
		return ranked.find(c => /(^|_)id$/i.test(c) && unique(a.value!.rows, a.value!.columns.indexOf(c)) && unique(b.value!.rows, b.value!.columns.indexOf(c))) ?? null;
	});
	/** Chosen by the user: key columns, or the position; null: the guess. */
	const chosen = ref<string[] | 'position' | null>(null);
	watch([left, right], () => (chosen.value = null));
	const match = computed<DiffMatch>(() => {
		if (chosen.value === 'position') return { kind: 'position' };
		const columns = chosen.value?.filter(c => shared.value.includes(c)) ?? (guessedKey.value ? [guessedKey.value] : []);
		return columns.length ? { kind: 'columns', columns } : { kind: 'position' };
	});
	const matchLabel = computed(() => (match.value.kind === 'position' ? t('results.diff.matchPosition') : t('results.diff.matchColumns', { columns: match.value.columns.join(', ') })));
	async function matchMenu(event: MouseEvent): Promise<void> {
		const keys = match.value.kind === 'columns' ? match.value.columns : [];
		const items: ContextMenuItem[] = [
			{ id: 'position', label: t('results.diff.matchPosition'), checked: match.value.kind === 'position' },
			{ type: 'separator' },
			{ id: 'columns', label: t('results.diff.columnsMenu'), children: shared.value.slice(0, 200).map(c => ({ id: `col:${c}`, label: c, checked: keys.includes(c) })) },
		];
		const choice = await showContextMenu(event, items);
		if (choice === 'position') chosen.value = 'position';
		else if (choice?.startsWith('col:')) {
			const column = choice.slice(4);
			const next = keys.includes(column) ? keys.filter(c => c !== column) : [...keys, column];
			chosen.value = next.length ? next : 'position';
		}
	}

	const onlyChanges = ref<boolean>(true);
	const diff = computed(() => (a.value && b.value && left.value !== right.value ? diffResults(a.value, b.value, match.value) : null));
	const labels = computed(() => ({ added: t('results.compare.onlyIn', { n: right.value + 1 }), removed: t('results.compare.onlyIn', { n: left.value + 1 }), same: t('results.compare.same') }));
</script>

<template>
	<ResultSideBySide v-if="single" :outcomes="outcomes" />
	<div v-else class="flex h-full min-h-0 flex-col">
		<div class="flex h-9 shrink-0 items-center gap-1.5 border-b border-zinc-200 bg-white pr-2 pl-3 text-xs">
			<button type="button" class="pick" :title="left >= 0 ? outcomes[left]?.sql : undefined" @click="pick($event, 'left')">
				<span class="truncate font-mono">{{ left >= 0 ? label(left) : '–' }}</span>
				<ChevronDown class="size-3.5 shrink-0 text-zinc-400" />
			</button>
			<button type="button" class="tool" :title="t('results.compare.swap')" @click="swap"><ArrowLeftRight class="size-3.5" /></button>
			<button type="button" class="pick" :title="right >= 0 ? outcomes[right]?.sql : undefined" @click="pick($event, 'right')">
				<span class="truncate font-mono">{{ right >= 0 ? label(right) : '–' }}</span>
				<ChevronDown class="size-3.5 shrink-0 text-zinc-400" />
			</button>
			<template v-if="diff">
				<span class="mx-1 h-4 w-px shrink-0 bg-zinc-200" />
				<span class="flex shrink-0 items-center gap-2.5 tabular-nums">
					<span :class="diff.counts.removed ? 'text-rose-600' : 'text-zinc-400'">{{ t('results.compare.onlyInCount', { n: left + 1, count: formatCount(diff.counts.removed) }) }}</span>
					<span :class="diff.counts.added ? 'text-emerald-700' : 'text-zinc-400'">{{ t('results.compare.onlyInCount', { n: right + 1, count: formatCount(diff.counts.added) }) }}</span>
					<span :class="diff.counts.changed ? 'text-amber-700' : 'text-zinc-400'">{{ t('results.compare.different', { n: formatCount(diff.counts.changed) }) }}</span>
					<span class="text-zinc-400">{{ t('results.diff.same', { n: formatCount(diff.counts.same) }) }}</span>
				</span>
				<span class="ml-auto" />
				<label class="flex shrink-0 cursor-default items-center gap-1.5 text-zinc-600">
					<input v-model="onlyChanges" type="checkbox" class="size-3.5 accent-zinc-800" />
					{{ t('results.compare.onlyDifferences') }}
				</label>
				<button type="button" class="flex h-6 min-w-0 shrink items-center gap-1 rounded px-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800" :title="`${t('results.diff.matchBy')}: ${matchLabel}`" @click="matchMenu">
					<span class="truncate">{{ matchLabel }}</span>
				</button>
			</template>
		</div>
		<p v-if="diff && (diff.addedColumns.size || diff.removedColumns.size || diff.duplicateKeys)" class="shrink-0 border-b border-zinc-200 bg-zinc-50 px-3 py-1 text-[11px] text-zinc-500">
			<template v-if="diff.addedColumns.size || diff.removedColumns.size">{{ t('results.diff.columnsChanged', { added: diff.addedColumns.size, removed: diff.removedColumns.size }) }} </template>
			<template v-if="diff.duplicateKeys">{{ t('results.diff.duplicateKeys', { n: formatCount(diff.duplicateKeys) }) }}</template>
		</p>
		<div class="min-h-0 flex-1">
			<ResultDiff v-if="diff" :diff="diff" :only-changes="onlyChanges" :labels="labels" />
			<p v-else class="px-4 py-3 text-xs text-zinc-500">{{ t('results.compare.pickTwo') }}</p>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.pick {
		@apply flex h-7 max-w-72 min-w-0 items-center gap-1 rounded-md border border-zinc-200 px-2 text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50;
	}
	.tool {
		@apply grid size-6 shrink-0 place-items-center rounded text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800;
	}
</style>
