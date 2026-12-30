<script setup lang="ts">
	import { computed, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { SquareTerminal } from 'lucide-vue-next';
	import type { InfoSection, InfoStat, InfoTable, InfoTone, InfoValue } from '../../../shared/platformInfo';
	import { useExplorer } from '../../composables/useExplorer';
	import { useQueryDocs } from '../../composables/useQueryDocs';
	import { ensurePlatformInfo, platformInfoOf } from '../../composables/usePlatformInfo';
	import { formatBytes, formatCount } from '../../format';

	/**
	 * What a product adds to the connection page (QuestDB's tables and WAL, CrateDB's health and nodes,
	 * Materialize's clusters and sources, Redpanda's brokers, …): the sections its driver reads, each
	 * with a status line, a few numbers and a table. `place` picks the overview's or the sessions tab's.
	 * A section that could not be read shows why, the others still show.
	 */
	const props = defineProps<{ connectionId: string; place: 'overview' | 'activity' }>();
	const { t, te } = useI18n();
	const { statusOf } = useExplorer();
	const docs = useQueryDocs();

	const status = computed(() => statusOf(props.connectionId));
	const entry = computed(() => platformInfoOf(props.connectionId));
	const sections = computed(() => (entry.value.info?.sections ?? []).filter(s => (s.place ?? 'overview') === props.place));

	watch(
		[status, () => props.connectionId],
		() => {
			if (status.value === 'connected') ensurePlatformInfo(props.connectionId);
		},
		{ immediate: true },
	);

	/** A key the driver sends, translated when the texts know it, else as written. */
	const label = (group: string, key: string): string => (te(`compat.info.${group}.${key}`) ? t(`compat.info.${group}.${key}`) : key);

	function show(value: InfoValue, format?: InfoStat['format'] | NonNullable<InfoTable['formats']>[number]): string {
		if (value === null || value === '') return '–';
		if (typeof value === 'boolean') return value ? '✓' : '–';
		if (typeof value === 'number' && format === 'bytes') return formatBytes(value);
		if (typeof value === 'number') return formatCount(value);
		return value;
	}
	const isNumber = (value: InfoValue, format?: string): boolean => typeof value === 'number' || format === 'count' || format === 'bytes';

	const DOT: Record<InfoTone, string> = { danger: 'bg-rose-500', warn: 'bg-amber-500', quiet: 'bg-zinc-300' };
	const TEXT: Record<InfoTone, string> = { danger: 'text-rose-700', warn: 'text-amber-700', quiet: 'text-zinc-800' };

	/** ParadeDB's search example and the like: into a new console, nothing runs by itself. */
	const openSql = (sql: InfoValue): void => {
		if (typeof sql === 'string' && sql.trim()) void docs.newConsole(props.connectionId, t('compat.consoleName'), `${sql.replace(/\s+$/, '')}\n`);
	};
	const statusText = (s: NonNullable<InfoSection['status']>): string => label('status', s.text);
</script>

<template>
	<template v-if="status === 'connected'">
		<p v-if="!entry.info && entry.error && place === 'overview'" class="flex min-h-9 items-center border-y border-zinc-200 px-1 py-2 text-xs text-zinc-500" data-selectable>{{ t('compat.unavailable', { detail: entry.error }) }}</p>
		<p v-else-if="!entry.info && entry.loading && place === 'overview'" class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">{{ t('compat.loading') }}</p>
		<section v-for="section in sections" :key="section.id" :data-info-section="section.id" class="scroll-mt-4">
			<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">{{ label('section', section.title) }}</h2>
			<div class="border-y border-zinc-200 text-xs">
				<p v-if="section.error" class="flex min-h-9 items-center px-1 py-2 text-zinc-500" data-selectable>{{ t('compat.sectionFailed', { detail: section.error }) }}</p>
				<template v-else>
					<p v-if="section.status" class="flex h-9 items-center gap-2.5 border-b border-zinc-900/[0.06] px-1 text-[13px] last:border-b-0" :class="TEXT[section.status.tone]">
						<span class="size-1.5 shrink-0 rounded-full" :class="section.status.tone === 'quiet' ? 'bg-emerald-500' : DOT[section.status.tone]" />{{ statusText(section.status) }}
					</p>
					<dl v-if="section.stats?.length" class="grid grid-cols-2 border-b border-zinc-900/[0.06] last:border-b-0 lg:grid-cols-4">
						<div v-for="stat in section.stats" :key="stat.label" class="flex h-8 min-w-0 items-center justify-between gap-2 px-1 pr-4">
							<dt class="truncate text-zinc-500">{{ label('stat', stat.label) }}</dt>
							<dd class="truncate tabular-nums" :class="TEXT[stat.tone ?? 'quiet']" data-selectable>{{ show(stat.value, stat.format) }}</dd>
						</div>
					</dl>
					<template v-if="section.table">
						<p v-if="!section.table.rows.length" class="flex h-8 items-center px-1 text-zinc-400">{{ t('compat.noRows') }}</p>
						<div v-else class="overflow-x-auto">
							<table class="w-full table-auto border-collapse">
								<thead>
									<tr class="h-8 border-b border-zinc-200 text-left text-zinc-500">
										<th
											v-for="(column, c) in section.table.columns"
											:key="column"
											class="px-1 pr-3 font-normal whitespace-nowrap"
											:class="{ 'text-right': section.table.formats?.[c] === 'count' || section.table.formats?.[c] === 'bytes' }"
										>
											{{ label('col', column) }}
										</th>
									</tr>
								</thead>
								<tbody>
									<tr v-for="(row, r) in section.table.rows" :key="r" class="h-8 border-b border-zinc-900/[0.06] last:border-b-0">
										<td
											v-for="(value, c) in row"
											:key="c"
											class="max-w-[24rem] truncate px-1 pr-3"
											:class="[
												isNumber(value, section.table.formats?.[c]) ? 'text-right text-zinc-700 tabular-nums' : 'text-zinc-700',
												{ 'font-mono text-zinc-800': section.table.formats?.[c] === 'mono' || section.table.formats?.[c] === 'sql' },
											]"
											:title="typeof value === 'string' ? value : undefined"
											data-selectable
										>
											<span v-if="section.table.formats?.[c] === 'sql' && value" class="flex min-w-0 items-center gap-1.5">
												<span class="min-w-0 truncate">{{ value }}</span>
												<button type="button" class="tool" :title="t('compat.openConsole')" :aria-label="t('compat.openConsole')" @click="openSql(value)"><SquareTerminal class="size-3.5" /></button>
											</span>
											<template v-else>{{ show(value, section.table.formats?.[c]) }}</template>
										</td>
									</tr>
								</tbody>
							</table>
						</div>
						<p v-if="section.table.truncated" class="flex h-8 items-center border-t border-zinc-900/[0.06] px-1 text-zinc-400">{{ t('compat.truncated', { n: formatCount(section.table.rows.length) }) }}</p>
					</template>
				</template>
			</div>
		</section>
	</template>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-6 shrink-0 place-items-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-900;
	}
</style>
