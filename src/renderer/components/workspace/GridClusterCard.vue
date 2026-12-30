<script setup lang="ts">
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RefreshCw } from 'lucide-vue-next';
	import { cleanError } from '../query/useStatementRunner';
	import { formatBytes, formatCount, formatDuration, formatPercent } from '../../format';
	import { CLUSTER_COMMAND } from '../../../shared/gridCommands';
	import type { QueryResult } from '../../../shared/ipc';

	/**
	 * Hazelcast and Apache Ignite: the cluster's members, read with the console's `cluster()` command
	 * (see shared/gridCommands), so read-only connections show it too. Ignite adds heap and CPU per node
	 * and its data regions (the metrics of the node the client is connected to). Hazelcast's client
	 * protocol has no memory figures, the card says so instead of showing empty columns.
	 */
	const props = defineProps<{ connectionId: string; engine: 'hazelcast' | 'ignite' }>();
	const { t } = useI18n();

	/** Heap or data region use from which a line needs attention. */
	const HIGH_SHARE = 0.85;

	type Row = Record<string, string | null>;
	const members = ref<Row[] | null>(null);
	const regions = ref<{ name: string; used: number; max: number }[]>([]);
	const error = ref<string>('');
	const loading = ref<boolean>(false);

	const rowsOf = (r: QueryResult): Row[] => r.rows.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])));
	const REGION_SQL = "select NAME, VALUE from SYS.METRICS where NAME like 'io.dataregion.%.OffheapUsedSize' or NAME like 'io.dataregion.%.MaxSize'";

	async function load(): Promise<void> {
		loading.value = true;
		error.value = '';
		try {
			members.value = rowsOf(await window.api.connections.query(props.connectionId, CLUSTER_COMMAND, 500));
			regions.value = props.engine === 'ignite' ? await loadRegions() : [];
		} catch (err) {
			error.value = cleanError(err);
			members.value = null;
		} finally {
			loading.value = false;
		}
	}
	async function loadRegions(): Promise<{ name: string; used: number; max: number }[]> {
		const result = await window.api.connections.query(props.connectionId, REGION_SQL, 500).catch(() => null);
		if (!result) return [];
		const byName = new Map<string, { name: string; used: number; max: number }>();
		for (const row of rowsOf(result)) {
			const m = /^io\.dataregion\.(.+)\.(OffheapUsedSize|MaxSize)$/.exec(row.NAME ?? '');
			if (!m) continue;
			const region = byName.get(m[1]) ?? byName.set(m[1], { name: m[1], used: 0, max: 0 }).get(m[1])!;
			region[m[2] === 'MaxSize' ? 'max' : 'used'] = Number(row.VALUE) || 0;
		}
		// Ignite's own regions (sysMemPlc, volatileDsMemPlc, metastore …) only while they hold data.
		return [...byName.values()].filter(r => r.used > 0 || !/MemPlc$|^metastore/i.test(r.name)).sort((a, b) => a.name.localeCompare(b.name));
	}
	onMounted(load);

	const num = (value: string | null | undefined): number | null => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
	const heapShare = (row: Row): number | null => {
		const used = num(row.heap_used);
		const max = num(row.heap_max);
		return used !== null && max ? used / max : null;
	};
	const shortVersion = (v: string | null): string => (v ?? '').replace(/#.*$/, '') || '–';
	const versions = computed(() => [...new Set((members.value ?? []).map(m => shortVersion(m.version)))]);

	interface Item {
		key: string;
		text: string;
		tone: 'warn' | 'danger';
	}
	/** What needs attention: a full heap or data region, members on different versions. */
	const attention = computed<Item[]>(() => {
		const items: Item[] = [];
		for (const m of members.value ?? []) {
			const share = heapShare(m);
			if (share !== null && share >= HIGH_SHARE) items.push({ key: `heap-${m.member}`, text: t('gridCluster.attention.heap', { member: m.member ?? '', share: formatPercent(share) }), tone: share >= 0.95 ? 'danger' : 'warn' });
		}
		for (const r of regions.value) {
			const share = r.max ? r.used / r.max : 0;
			if (share >= HIGH_SHARE) items.push({ key: `region-${r.name}`, text: t('gridCluster.attention.region', { region: r.name, share: formatPercent(share) }), tone: share >= 0.95 ? 'danger' : 'warn' });
		}
		if (versions.value.length > 1) items.push({ key: 'versions', text: t('gridCluster.attention.versions', { versions: versions.value.join(', ') }), tone: 'warn' });
		return items;
	});
	const stats = computed(() => {
		const list = members.value ?? [];
		const servers = list.filter(m => m.role === 'data' || m.role === 'server').length;
		return [
			{ label: t('gridCluster.members'), value: formatCount(list.length) },
			{ label: props.engine === 'hazelcast' ? t('gridCluster.dataMembers') : t('gridCluster.serverNodes'), value: formatCount(servers) },
			{ label: props.engine === 'hazelcast' ? t('gridCluster.liteMembers') : t('gridCluster.clientNodes'), value: formatCount(list.length - servers) },
			{ label: t('gridCluster.version'), value: versions.value.join(', ') || '–' },
		];
	});
	const TONE: Record<Item['tone'], string> = { danger: 'bg-rose-500', warn: 'bg-amber-500' };
	const heapText = (row: Row): string => {
		const used = num(row.heap_used);
		const max = num(row.heap_max);
		return used === null ? '–' : max ? `${formatBytes(used)} / ${formatBytes(max)}` : formatBytes(used);
	};
	const cpuText = (row: Row): string => {
		const cpu = num(row.cpu);
		return cpu === null || cpu < 0 ? '–' : formatPercent(cpu);
	};
	const uptimeText = (row: Row): string => {
		const ms = num(row.uptime_ms);
		return ms === null ? '–' : formatDuration(ms);
	};
</script>

<template>
	<section>
		<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
			{{ t('gridCluster.title') }}
			<button type="button" class="ml-auto grid size-6 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" :title="t('gridCluster.refresh')" :disabled="loading" @click="load">
				<RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" />
			</button>
		</h2>
		<p v-if="error" class="flex min-h-9 items-center border-y border-zinc-200 px-1 py-2 text-xs text-zinc-500" data-selectable>{{ t('gridCluster.unavailable') }} {{ error }}</p>
		<div v-else-if="members" class="border-y border-zinc-200 text-xs">
			<ul v-if="attention.length" class="border-b border-zinc-900/[0.06]">
				<li v-for="item in attention" :key="item.key" class="flex min-h-9 items-center gap-2.5 px-1 py-1.5 text-[13px] text-zinc-900"><span class="size-1.5 shrink-0 rounded-full" :class="TONE[item.tone]" />{{ item.text }}</li>
			</ul>
			<dl class="grid grid-cols-2 border-b border-zinc-900/[0.06] lg:grid-cols-4">
				<div v-for="stat in stats" :key="stat.label" class="flex h-8 items-center justify-between gap-2 px-1 pr-4">
					<dt class="text-zinc-500">{{ stat.label }}</dt>
					<dd class="truncate text-zinc-800 tabular-nums">{{ stat.value }}</dd>
				</div>
			</dl>
			<template v-if="engine === 'ignite'">
				<div class="grid h-8 grid-cols-[minmax(0,1fr)_5rem_10rem_4.5rem_6rem] items-center gap-3 border-b border-zinc-200 px-1 text-zinc-500">
					<span>{{ t('gridCluster.node') }}</span><span>{{ t('gridCluster.role') }}</span
					><span class="text-right">Heap</span><span class="text-right">CPU</span><span class="text-right">{{ t('gridCluster.uptime') }}</span>
				</div>
				<div v-for="m in members" :key="m.member ?? ''" class="grid h-8 grid-cols-[minmax(0,1fr)_5rem_10rem_4.5rem_6rem] items-center gap-3 border-b border-zinc-900/[0.06] px-1 last:border-b-0">
					<span class="truncate font-mono text-zinc-800" :title="m.address ?? ''" data-selectable>{{ m.member }}</span>
					<span class="text-zinc-500">{{ m.role }}</span>
					<span class="text-right text-zinc-700 tabular-nums" :class="{ 'text-amber-700': (heapShare(m) ?? 0) >= HIGH_SHARE }">{{ heapText(m) }}</span>
					<span class="text-right text-zinc-700 tabular-nums">{{ cpuText(m) }}</span>
					<span class="text-right text-zinc-700 tabular-nums">{{ uptimeText(m) }}</span>
				</div>
				<template v-if="regions.length">
					<div class="grid h-8 grid-cols-[minmax(0,1fr)_10rem_4.5rem] items-center gap-3 border-y border-zinc-200 px-1 text-zinc-500">
						<span>{{ t('gridCluster.dataRegion') }}</span><span class="text-right">{{ t('gridCluster.offHeap') }}</span
						><span class="text-right">{{ t('gridCluster.used') }}</span>
					</div>
					<div v-for="r in regions" :key="r.name" class="grid h-8 grid-cols-[minmax(0,1fr)_10rem_4.5rem] items-center gap-3 border-b border-zinc-900/[0.06] px-1 last:border-b-0">
						<span class="truncate font-mono text-zinc-800" data-selectable>{{ r.name }}</span>
						<span class="text-right text-zinc-700 tabular-nums">{{ formatBytes(r.used) }} / {{ formatBytes(r.max) }}</span>
						<span class="text-right tabular-nums" :class="r.max && r.used / r.max >= HIGH_SHARE ? 'text-amber-700' : 'text-zinc-700'">{{ r.max ? formatPercent(r.used / r.max) : '–' }}</span>
					</div>
				</template>
			</template>
			<template v-else>
				<div class="grid h-8 grid-cols-[minmax(0,1fr)_10rem_5rem_4rem] items-center gap-3 border-b border-zinc-200 px-1 text-zinc-500">
					<span>{{ t('gridCluster.member') }}</span><span>{{ t('gridCluster.address') }}</span
					><span>{{ t('gridCluster.version') }}</span
					><span>{{ t('gridCluster.role') }}</span>
				</div>
				<div v-for="m in members" :key="m.member ?? ''" class="grid h-8 grid-cols-[minmax(0,1fr)_10rem_5rem_4rem] items-center gap-3 border-b border-zinc-900/[0.06] px-1">
					<span class="truncate font-mono text-zinc-800" data-selectable>{{ m.member }}</span>
					<span class="truncate font-mono text-zinc-700" data-selectable>{{ m.address }}</span>
					<span class="text-zinc-700">{{ shortVersion(m.version) }}</span>
					<span class="text-zinc-500">{{ m.role }}</span>
				</div>
				<p class="flex min-h-8 items-center px-1 py-1.5 text-zinc-400">{{ t('gridCluster.noMemory') }}</p>
			</template>
		</div>
		<p v-else class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">{{ t('gridCluster.loading') }}</p>
	</section>
</template>
