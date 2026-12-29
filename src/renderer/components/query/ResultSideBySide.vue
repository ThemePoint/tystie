<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { CellValue } from '../../../shared/ipc';
	import { formatCount } from '../../format';
	import { paramsPreview, statementPreview } from './statementPreview';
	import type { StatementOutcome } from './useStatementRunner';

	/**
	 * Results of one row each, all side by side: one column per result, one line per field. Lines whose
	 * values differ are marked, the values that differ from the most common one in amber.
	 */
	const props = defineProps<{ outcomes: StatementOutcome[] }>();
	const { t } = useI18n();

	const runs = computed(() => props.outcomes.map((o, i) => ({ o, i })).filter(x => x.o.result && x.o.result.columns.length));
	const label = (o: StatementOutcome, i: number): string => (o.run !== undefined && paramsPreview(o.params)) || `${i + 1} · ${statementPreview(o.sql)}`;
	/** Every column of any result, in the order first seen. */
	const fields = computed(() => [...new Set(runs.value.flatMap(r => r.o.result!.columns))]);

	/** undefined: the result has no row or not this column. */
	const valueOf = (o: StatementOutcome, field: string): CellValue | undefined => {
		const result = o.result!;
		const at = result.columns.indexOf(field);
		return at < 0 || !result.rows.length ? undefined : result.rows[0][at];
	};
	const key = (v: CellValue | undefined): string => (v === undefined ? '\u0001' : v === null ? '\u0000' : v);

	const lines = computed(() =>
		fields.value.map(field => {
			const values = runs.value.map(r => valueOf(r.o, field));
			const counts = new Map<string, number>();
			for (const v of values) counts.set(key(v), (counts.get(key(v)) ?? 0) + 1);
			const common = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
			return { field, values, differs: counts.size > 1, odd: values.map(v => counts.size > 1 && key(v) !== common) };
		}),
	);
	const differing = computed(() => lines.value.filter(l => l.differs).length);
	const onlyDifferences = ref<boolean>(false);
	const shown = computed(() => (onlyDifferences.value ? lines.value.filter(l => l.differs) : lines.value));
	const empty = computed(() => runs.value.filter(r => !r.o.result!.rows.length).length);
</script>

<template>
	<div class="flex h-full min-h-0 flex-col">
		<div class="flex h-9 shrink-0 items-center gap-2.5 border-b border-zinc-200 bg-white pr-2 pl-3 text-xs tabular-nums">
			<span class="text-zinc-700">{{ t('results.compare.sideBySide', { n: runs.length }) }}</span>
			<span :class="differing ? 'text-amber-700' : 'text-zinc-400'">{{ t('results.compare.fieldsDiffer', { n: formatCount(differing) }, differing) }}</span>
			<span v-if="empty" class="text-zinc-400">{{ t('results.compare.noRowCount', { n: empty }, empty) }}</span>
			<span class="ml-auto" />
			<label class="flex shrink-0 cursor-default items-center gap-1.5 text-zinc-600">
				<input v-model="onlyDifferences" type="checkbox" class="size-3.5 accent-zinc-800" />
				{{ t('results.compare.onlyDifferences') }}
			</label>
		</div>
		<div class="min-h-0 flex-1 overflow-auto" data-selectable>
			<table class="border-separate border-spacing-0 font-mono text-xs">
				<thead>
					<tr>
						<th class="sticky top-0 left-0 z-20 h-8 border-r border-b border-zinc-200 bg-zinc-50 px-3 text-left font-sans font-medium text-zinc-500">{{ t('results.compare.field') }}</th>
						<th v-for="r in runs" :key="r.i" class="sticky top-0 z-10 h-8 max-w-64 min-w-32 truncate border-r border-b border-zinc-200 bg-zinc-50 px-3 text-left font-medium text-zinc-700" :title="r.o.sql">{{ label(r.o, r.i) }}</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="line in shown" :key="line.field">
						<th class="sticky left-0 z-10 h-7 border-r border-b border-zinc-100 bg-white px-3 text-left font-normal whitespace-nowrap" :class="line.differs ? 'text-zinc-900' : 'text-zinc-500'">
							<span class="mr-1.5 inline-block size-1.5 rounded-full align-middle" :class="line.differs ? 'bg-amber-500' : 'bg-transparent'" />{{ line.field }}
						</th>
						<td v-for="(value, k) in line.values" :key="k" class="h-7 max-w-64 truncate border-r border-b border-zinc-100 px-3" :class="line.odd[k] ? 'bg-amber-50 text-amber-800' : 'text-zinc-800'" :title="value ?? undefined">
							<span v-if="value === undefined" class="font-sans text-zinc-300">–</span>
							<span v-else-if="value === null" class="text-zinc-400 italic">NULL</span>
							<template v-else>{{ value }}</template>
						</td>
					</tr>
				</tbody>
			</table>
			<p v-if="!shown.length" class="px-4 py-3 font-sans text-xs text-zinc-500">{{ t('results.compare.allEqual') }}</p>
		</div>
	</div>
</template>
