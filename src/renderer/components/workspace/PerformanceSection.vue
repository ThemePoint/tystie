<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Copy } from 'lucide-vue-next';
	import { PERF_TIMEOUT_MS, type PerfSection, type PerformanceReport } from '../../../shared/performance';
	import { copyToClipboard } from '../../composables/useClipboard';

	/**
	 * One list of the statistics tab: its rows (default slot), or a quiet note why there are none
	 * (privileges, timeout, pg_stat_statements missing, performance_schema off) with how to enable it.
	 */
	const props = defineProps<{ section: PerfSection<unknown> | undefined; family: PerformanceReport['family']; empty: string }>();
	const { t } = useI18n();

	const rows = computed(() => (props.section && 'rows' in props.section ? props.section.rows : null));
	const problem = computed(() => (props.section && 'unavailable' in props.section ? props.section : null));
	const seconds = PERF_TIMEOUT_MS / 1000;
	const preloadSql = "shared_preload_libraries = 'pg_stat_statements'";
	const createSql = 'CREATE EXTENSION pg_stat_statements';
</script>

<template>
	<div v-if="problem?.unavailable === 'extension'" class="flex max-w-3xl flex-col gap-2 px-4 py-3 text-xs text-zinc-600">
		<p class="font-medium text-zinc-800">{{ t('performance.extension.title') }}</p>
		<p>{{ t('performance.extension.body') }}</p>
		<ol class="flex list-decimal flex-col gap-2 pl-4">
			<li v-if="problem.extension && !problem.extension.available">{{ t('performance.extension.notAvailable') }}</li>
			<li v-if="!problem.extension || problem.extension.preloaded !== true">
				{{ t(problem.extension?.preloaded === null ? 'performance.extension.preloadUnknown' : 'performance.extension.preload') }}
				<span class="mt-1 flex items-center gap-1.5">
					<code class="rounded border border-zinc-200 px-1.5 py-0.5 font-mono text-zinc-800" data-selectable>{{ preloadSql }}</code>
					<button type="button" class="grid size-6 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" :title="t('performance.extension.copy')" @click="copyToClipboard(preloadSql)"
						><Copy class="size-3.5"
					/></button>
				</span>
			</li>
			<li v-if="!problem.extension?.created">
				{{ t('performance.extension.create') }}
				<span class="mt-1 flex items-center gap-1.5">
					<code class="rounded border border-zinc-200 px-1.5 py-0.5 font-mono text-zinc-800" data-selectable>{{ createSql }}</code>
					<button type="button" class="grid size-6 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" :title="t('performance.extension.copy')" @click="copyToClipboard(createSql)"
						><Copy class="size-3.5"
					/></button>
				</span>
			</li>
		</ol>
		<p class="text-zinc-500">{{ t('performance.extension.done') }}</p>
	</div>
	<p v-else-if="problem" class="max-w-3xl px-4 py-3 text-xs text-zinc-600" data-selectable>
		<template v-if="problem.unavailable === 'privilege'">{{ t('performance.unavailable.privilege', { detail: t(`performance.unavailable.privilegeHint.${family}`) }) }}</template>
		<template v-else-if="problem.unavailable === 'timeout'">{{ t('performance.unavailable.timeout', { seconds }) }}</template>
		<template v-else-if="problem.unavailable === 'disabled'">{{ t('performance.unavailable.disabledMysql') }}</template>
		<template v-else>{{ t('performance.unavailable.failed', { detail: problem.message }) }}</template>
		<span v-if="problem.unavailable === 'privilege' && problem.message" class="mt-1 block font-mono text-[11px] text-zinc-400">{{ problem.message }}</span>
	</p>
	<template v-else-if="rows">
		<p v-if="!rows.length" class="flex h-8 items-center px-4 text-xs text-zinc-400">{{ empty }}</p>
		<slot v-else />
	</template>
</template>
