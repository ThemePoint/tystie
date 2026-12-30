<script setup lang="ts">
	import { RefreshCw } from 'lucide-vue-next';
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { useKvFormat } from '../kv/kvFormat';
	import KvTableView from '../kv/KvTableView.vue';
	import { loadSearchOverview, searchServerOf } from './useSearchServer';

	/** The overview's server numbers of a search engine (Meilisearch, Typesense, Solr, CouchDB) and its tables. */
	const props = defineProps<{ connectionId: string }>();
	const { t } = useI18n();
	const { metricLabel, metricValue, metricShare } = useKvFormat('searchPlatforms');
	const server = computed(() => searchServerOf(props.connectionId));
</script>

<template>
	<section class="flex flex-col gap-8">
		<div>
			<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
				{{ t('searchPlatforms.server') }}
				<button type="button" class="tool ml-auto" :title="t('searchPlatforms.refresh')" :disabled="server.loading" @click="loadSearchOverview(connectionId)"><RefreshCw class="size-3.5" :class="{ 'animate-spin': server.loading }" /></button>
			</h2>
			<p v-if="server.error && !server.overview" class="flex min-h-9 items-center border-y border-zinc-200 px-1 py-2 text-xs text-zinc-500" data-selectable>{{ t('searchPlatforms.unavailable', { detail: server.error }) }}</p>
			<p v-else-if="!server.overview" class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">{{ t('searchPlatforms.loading') }}</p>
			<dl v-else class="grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] border-y border-zinc-200">
				<div v-for="m in server.overview.metrics" :key="m.id" class="flex min-h-14 flex-col justify-center gap-1 border-b border-zinc-900/[0.06] px-1 py-2">
					<dt class="text-[11px] text-zinc-500">{{ metricLabel(m) }}</dt>
					<dd class="truncate text-[13px] text-zinc-900 tabular-nums" :title="metricValue(m)" data-selectable>{{ metricValue(m) }}</dd>
					<span v-if="metricShare(m) !== null" class="mr-4 h-1 rounded-full bg-zinc-100"
						><span class="block h-full rounded-full" :class="metricShare(m)! > 0.9 ? 'bg-amber-500' : 'bg-zinc-400'" :style="{ width: `${Math.max(1.5, metricShare(m)! * 100)}%` }"
					/></span>
				</div>
			</dl>
		</div>
		<template v-if="server.overview">
			<KvTableView v-for="table in server.overview.tables" :key="table.id" :table="table" ns="searchPlatforms" />
		</template>
	</section>
</template>
