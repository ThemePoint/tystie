<script setup lang="ts">
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RefreshCw } from 'lucide-vue-next';
	import type { BtOverview } from '../../../shared/bigtable';
	import { cleanError } from '../query/useStatementRunner';
	import { formatCount } from '../../format';

	/**
	 * Bigtable on the connection's overview: what needs attention (clusters not ready, autoscaling at its
	 * limit, tables without column families), then each instance with its clusters (location, nodes,
	 * storage, autoscaling) and its number of tables. The emulator has no instance admin API, the card
	 * says so instead of showing empty clusters.
	 */
	const props = defineProps<{ connectionId: string }>();
	const { t } = useI18n();

	const overview = ref<BtOverview | null>(null);
	const error = ref<string>('');
	const loading = ref<boolean>(false);
	async function load(): Promise<void> {
		loading.value = true;
		try {
			const result = await window.api.connections.bigtable(props.connectionId, { op: 'overview' });
			if (result.op === 'overview') overview.value = result.overview;
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading.value = false;
		}
	}
	onMounted(load);

	const TONE = { danger: 'bg-rose-500', warn: 'bg-amber-500', quiet: 'bg-zinc-300' } as const;
	const attention = computed(() => overview.value?.attention ?? []);
	const enumText = (value: string): string => value.replace(/_/g, ' ').toLowerCase();
</script>

<template>
	<section>
		<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
			{{ t('bigtable.overview.title') }}
			<span v-if="overview" class="font-normal text-zinc-400">{{ overview.emulator ? t('bigtable.overview.emulator') : overview.project }}</span>
			<button type="button" class="ml-auto grid size-6 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" :title="t('bigtable.refresh')" @click="load"
				><RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }"
			/></button>
		</h2>
		<p v-if="error" class="border-y border-zinc-200 px-1 py-2 text-xs text-zinc-500" data-selectable>{{ t('connPage.attention.failed', { detail: error }) }}</p>
		<p v-else-if="!overview" class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">{{ t('connPage.loading') }}</p>
		<template v-else>
			<ul v-if="attention.length" class="mb-4 border-y border-zinc-200">
				<li v-for="(item, i) in attention" :key="i" class="flex h-9 items-center gap-3 border-b border-zinc-900/[0.06] px-1 text-xs last:border-b-0">
					<span class="size-1.5 shrink-0 rounded-full" :class="TONE[item.tone]" />
					<span class="min-w-0 truncate text-zinc-900">{{ t(`bigtable.overview.attention.${item.kind}`) }}</span>
					<span class="ml-auto min-w-0 shrink truncate font-mono text-zinc-500" :title="item.detail">{{ item.detail }}</span>
				</li>
			</ul>
			<div v-for="instance in overview.instances" :key="instance.id" class="mb-4">
				<p class="mb-1 flex items-baseline gap-2 text-xs">
					<span class="font-mono font-medium text-zinc-900">{{ instance.id }}</span>
					<span v-if="instance.displayName !== instance.id" class="text-zinc-500">{{ instance.displayName }}</span>
					<span v-if="instance.type" class="text-zinc-400">{{ enumText(instance.type) }}</span>
					<span class="ml-auto text-zinc-500 tabular-nums">{{ t('bigtable.overview.tablesN', { n: formatCount(instance.tables) }, instance.tables) }}</span>
				</p>
				<table v-if="instance.clusters.length" class="w-full border-y border-zinc-200 text-xs">
					<thead>
						<tr class="h-7 text-left text-[11px] text-zinc-500">
							<th class="px-1 font-normal">{{ t('bigtable.overview.cluster') }}</th>
							<th class="px-1 font-normal">{{ t('bigtable.overview.location') }}</th>
							<th class="px-1 font-normal">{{ t('bigtable.overview.state') }}</th>
							<th class="px-1 text-right font-normal">{{ t('bigtable.overview.nodes') }}</th>
							<th class="px-1 font-normal">{{ t('bigtable.overview.storage') }}</th>
							<th class="px-1 font-normal">{{ t('bigtable.overview.autoscaling') }}</th>
						</tr>
					</thead>
					<tbody>
						<tr v-for="c in instance.clusters" :key="c.id" class="h-8 border-t border-zinc-900/[0.06]">
							<td class="px-1 font-mono text-zinc-800">{{ c.id }}</td>
							<td class="px-1 font-mono text-zinc-600">{{ c.location }}</td>
							<td class="px-1" :class="c.state === 'READY' ? 'text-zinc-600' : 'text-amber-700'">{{ enumText(c.state) }}</td>
							<td class="px-1 text-right text-zinc-800 tabular-nums">{{ c.nodes }}</td>
							<td class="px-1 text-zinc-600">{{ c.storage.replace(/^STORAGE_TYPE_/, '') }}</td>
							<td class="px-1 text-zinc-600 tabular-nums">
								{{ c.autoscaling ? t('bigtable.overview.autoscalingValue', { min: c.autoscaling.min, max: c.autoscaling.max, cpu: c.autoscaling.cpuTarget ?? '–' }) : t('bigtable.overview.manual') }}
							</td>
						</tr>
					</tbody>
				</table>
				<p v-else class="flex min-h-8 items-center border-y border-zinc-200 px-1 py-1.5 text-xs text-zinc-400">
					{{ overview.emulator ? t('bigtable.overview.noInstanceApi') : instance.error ? t('connPage.attention.failed', { detail: instance.error }) : t('bigtable.overview.noClusters') }}
				</p>
			</div>
			<p v-if="!overview.instances.length" class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">{{ t('bigtable.overview.noInstances') }}</p>
		</template>
	</section>
</template>
