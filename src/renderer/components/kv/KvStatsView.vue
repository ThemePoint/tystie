<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Search } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { useExplorer } from '../../composables/useExplorer';
	import NotConnected from '../workspace/NotConnected.vue';
	import KvTableView from './KvTableView.vue';
	import { ensureKvServer, kvServerOf } from './useKvServer';
	import { insightsJump } from '../../composables/useConnectionInsights';

	/**
	 * The statistics tab of a key/value connection: Memcached's slab classes, etcd's members and alarms,
	 * Consul's nodes, services, checks and sessions, then every raw number the server reports.
	 */
	const props = defineProps<{ connection: Connection }>();
	const { t } = useI18n();
	const { statusOf } = useExplorer();
	const status = computed(() => statusOf(props.connection.id));
	const server = computed(() => kvServerOf(props.connection.id));
	watch(
		[status, () => props.connection.id],
		() => {
			if (status.value === 'connected') ensureKvServer(props.connection.id, { stats: true });
		},
		{ immediate: true },
	);
	// A jump from the overview's list lands here: nothing more to pick, so it is cleared.
	watch(
		insightsJump,
		jump => {
			if (jump?.connectionId === props.connection.id) insightsJump.value = null;
		},
		{ immediate: true },
	);
	const filter = ref<string>('');
	const raw = computed(() => (server.value.stats?.raw ?? []).filter(([k, v]) => !filter.value.trim() || `${k} ${v}`.toLowerCase().includes(filter.value.trim().toLowerCase())));
</script>

<template>
	<div class="h-full overflow-y-auto">
		<div class="flex max-w-6xl flex-col gap-8 px-6 py-5">
			<NotConnected v-if="status !== 'connected'" class="!min-h-16 border-y border-zinc-200" :status="status" :connection-id="connection.id" />
			<p v-else-if="server.statsError && !server.stats" class="border-y border-zinc-200 bg-danger-soft px-2 py-2 font-mono text-xs text-danger" data-selectable>{{ server.statsError }}</p>
			<p v-else-if="!server.stats" class="flex h-9 items-center border-y border-zinc-200 text-xs text-zinc-400">{{ t('connPage.loading') }}</p>
			<template v-else>
				<p v-if="server.statsAt" class="-mb-6 text-xs text-zinc-400 tabular-nums">{{ t('connPage.updated', { time: server.statsAt.toLocaleTimeString() }) }}</p>
				<KvTableView v-for="table in server.stats.tables" :key="table.id" :table="table" />
				<section v-if="server.stats.raw.length">
					<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
						{{ t('kvstore.raw') }}
						<label class="ml-auto flex h-6 w-56 items-center gap-1.5 rounded-md border border-zinc-200 px-2 font-normal">
							<Search class="size-3 shrink-0 text-zinc-400" />
							<input
								v-model="filter"
								class="min-w-0 flex-1 bg-transparent text-xs text-zinc-900 outline-none placeholder:text-zinc-400"
								:placeholder="t('kvstore.filterNumbers')"
								:aria-label="t('kvstore.filterNumbers')"
								spellcheck="false"
							/>
						</label>
					</h2>
					<dl class="grid grid-cols-1 border-y border-zinc-200 text-xs md:grid-cols-2">
						<div v-for="[k, v] in raw" :key="k" class="grid min-h-7 grid-cols-[minmax(0,14rem)_minmax(0,1fr)] items-center gap-3 border-b border-zinc-900/[0.06] px-1 py-1">
							<dt class="truncate font-mono text-zinc-500" :title="k">{{ k }}</dt>
							<dd class="truncate font-mono text-zinc-800 tabular-nums" :title="v" data-selectable>{{ v }}</dd>
						</div>
					</dl>
				</section>
			</template>
		</div>
	</div>
</template>
