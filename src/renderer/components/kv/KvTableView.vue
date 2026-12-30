<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import type { KvTable } from '../../../shared/kvStore';
	import { formatCount } from '../../format';
	import { useKvFormat } from './kvFormat';

	/** One table of server numbers (Memcached slabs, etcd members, Consul services, checks, sessions). */
	const props = withDefaults(defineProps<{ table: KvTable; ns?: string }>(), { ns: 'kvstore' });
	const { t } = useI18n();
	const { columnLabel, tableLabel } = useKvFormat(props.ns);
	const numeric = (column: string): boolean => props.table.numeric.includes(column);
	const cell = (value: string | number | null): string => (value === null || value === '' ? '–' : typeof value === 'number' ? formatCount(value) : value);
	/** Health states read at a glance. */
	const tone = (column: string, value: string | number | null): string => {
		if (column === 'status' || column === 'role' || column === 'state')
			return value === 'critical' || value === 'failed' || value === 'crashing' || value === 'down' ? 'text-rose-700' : value === 'warning' || value === 'leaving' || value === 'recovering' ? 'text-amber-700' : 'text-zinc-700';
		if (column === 'critical' && typeof value === 'number' && value > 0) return 'text-rose-700 font-medium';
		if (column === 'warning' && typeof value === 'number' && value > 0) return 'text-amber-700';
		return 'text-zinc-700';
	};
</script>

<template>
	<section>
		<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
			{{ tableLabel(table.id) }}
			<span class="font-normal text-zinc-400 tabular-nums">{{ formatCount(table.rows.length) }}</span>
		</h2>
		<p v-if="table.error" class="flex min-h-9 items-center border-y border-zinc-200 px-1 py-2 text-xs text-zinc-500" data-selectable>{{ t(`${ns}.unavailable`, { detail: table.error }) }}</p>
		<p v-else-if="!table.rows.length" class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">{{ t(`${ns}.noRows`) }}</p>
		<div v-else class="overflow-x-auto border-y border-zinc-200">
			<table class="w-full text-xs">
				<thead class="text-left text-[11px] text-zinc-500">
					<tr>
						<th v-for="column in table.columns" :key="column" class="border-b border-zinc-200 px-2 py-1.5 font-medium whitespace-nowrap" :class="{ 'text-right': numeric(column) }">{{ columnLabel(column) }}</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="(row, i) in table.rows" :key="i" class="border-b border-zinc-900/[0.06] last:border-b-0 hover:bg-zinc-50">
						<td
							v-for="(value, c) in row"
							:key="c"
							class="max-w-96 truncate px-2 py-1.5"
							:class="[numeric(table.columns[c]) ? 'text-right tabular-nums' : c === 0 ? 'font-mono text-zinc-900' : '', tone(table.columns[c], value)]"
							:title="typeof value === 'string' ? value : undefined"
							data-selectable
						>
							{{ cell(value) }}
						</td>
					</tr>
				</tbody>
			</table>
		</div>
	</section>
</template>
