<script setup lang="ts">
	import type { KvOverview } from '../../../shared/kvStore';
	import { useKvFormat } from './kvFormat';
	import KvTableView from './KvTableView.vue';

	/** The overview's server numbers of a key/value connection, and its table (etcd members, Consul services). */
	defineProps<{ overview: KvOverview }>();
	const { metricLabel, metricValue, metricShare } = useKvFormat();
</script>

<template>
	<div class="flex flex-col gap-8">
		<dl class="grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] border-y border-zinc-200">
			<div v-for="m in overview.metrics" :key="m.id" class="flex min-h-14 flex-col justify-center gap-1 border-b border-zinc-900/[0.06] px-1 py-2">
				<dt class="text-[11px] text-zinc-500">{{ metricLabel(m) }}</dt>
				<dd class="truncate text-[13px] text-zinc-900 tabular-nums" :title="metricValue(m)" data-selectable>{{ metricValue(m) }}</dd>
				<span v-if="metricShare(m) !== null" class="mr-4 h-1 rounded-full bg-zinc-100"
					><span class="block h-full rounded-full" :class="metricShare(m)! > 0.9 ? 'bg-amber-500' : 'bg-zinc-400'" :style="{ width: `${Math.max(1.5, metricShare(m)! * 100)}%` }"
				/></span>
			</div>
		</dl>
		<KvTableView v-for="table in overview.tables" :key="table.id" :table="table" />
	</div>
</template>
