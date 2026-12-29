<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { GitCompareArrows } from 'lucide-vue-next';
	import { COMPARE_TAB, OUTPUT_TAB, type StatementOutcome } from './useStatementRunner';
	import { paramsPreview, statementPreview as preview } from './statementPreview';

	/** `output`: the Output tab comes first; `unseen`: statements it logged since it was last shown, `unseenErrors` of them failed. */
	const props = defineProps<{ outcomes: StatementOutcome[]; output?: boolean; unseen?: number; unseenErrors?: number }>();
	const active = defineModel<number>({ required: true });
	const { t } = useI18n();

	/** Two or more statements returned rows: they can be compared. */
	const comparable = computed(() => props.outcomes.filter(o => o.result && o.result.columns.length).length >= 2);
</script>

<template>
	<div class="flex h-8 shrink-0 items-end overflow-x-auto border-b border-zinc-200 bg-zinc-50 [scrollbar-width:none]" role="tablist">
		<button
			v-if="output"
			type="button"
			role="tab"
			:aria-selected="active === OUTPUT_TAB"
			class="-mb-px flex h-8 shrink-0 items-center gap-1.5 border-r border-zinc-200 px-3 text-xs transition-colors"
			:class="active === OUTPUT_TAB ? 'border-b border-b-white bg-white text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800'"
			@click="active = OUTPUT_TAB"
		>
			{{ t('query.output.tab') }}
			<span
				v-if="active !== OUTPUT_TAB && unseen"
				class="min-w-4 rounded-full px-1 text-center text-[10px] leading-4 font-medium tabular-nums"
				:class="unseenErrors ? 'bg-danger-soft text-danger' : 'bg-zinc-200/80 text-zinc-600'"
				:title="unseenErrors ? t('query.output.unseenErrors', { n: unseenErrors }, unseenErrors) : t('query.output.unseen', { n: unseen }, unseen)"
				>{{ unseenErrors || unseen }}</span
			>
		</button>
		<button
			v-for="(outcome, i) in outcomes"
			:key="i"
			type="button"
			role="tab"
			:aria-selected="i === active"
			class="-mb-px flex h-8 max-w-64 min-w-0 shrink-0 items-center gap-1.5 border-r border-zinc-200 px-3 text-xs transition-colors"
			:class="i === active ? 'border-b border-b-white bg-white text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800'"
			:title="outcome.sql"
			@click="active = i"
		>
			<span class="shrink-0 tabular-nums" :class="outcome.error ? 'text-danger' : 'text-zinc-400'">{{ i + 1 }}</span>
			<span v-if="outcome.run !== undefined" class="truncate font-mono">{{ paramsPreview(outcome.params) || preview(outcome.sql) }}</span>
			<span v-else class="truncate font-mono">{{ preview(outcome.sql) }}</span>
			<span v-if="outcome.error" class="shrink-0 text-danger">{{ t('query.failed') }}</span>
			<span v-else-if="outcome.result && outcome.result.columns.length" class="shrink-0 text-zinc-400 tabular-nums">{{ outcome.result.rows.length }}</span>
		</button>
		<button
			v-if="comparable"
			type="button"
			role="tab"
			:aria-selected="active === COMPARE_TAB"
			class="-mb-px flex h-8 shrink-0 items-center gap-1.5 border-r border-zinc-200 px-3 text-xs transition-colors"
			:class="active === COMPARE_TAB ? 'border-b border-b-white bg-white text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800'"
			:title="t('results.compare.hint')"
			data-testid="compare-tab"
			@click="active = COMPARE_TAB"
		>
			<GitCompareArrows class="size-3.5 text-zinc-400" />
			{{ t('results.compare.action') }}
		</button>
	</div>
</template>
