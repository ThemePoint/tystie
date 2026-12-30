<script setup lang="ts">
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RefreshCw } from 'lucide-vue-next';
	import { cleanError } from '../query/useStatementRunner';
	import { formatCount } from '../../format';
	import type { QueryResult } from '../../../shared/ipc';
	import { SPANNER_DATABASES_COMMAND, SPANNER_INSTANCES_COMMAND, SPANNER_UNITS_PER_NODE } from '../../../shared/spanner';

	/**
	 * Google Cloud Spanner: the project's instances (configuration, compute capacity, state) and their
	 * databases (dialect, state, version retention, drop protection), read with the driver's own console
	 * commands (see shared/spanner), so read-only connections show them too.
	 */
	const props = defineProps<{ connectionId: string; emulator: boolean }>();
	const { t } = useI18n();

	type Row = Record<string, string | null>;
	const instances = ref<Row[] | null>(null);
	const databases = ref<Row[]>([]);
	const error = ref<string>('');
	const loading = ref<boolean>(false);

	const rowsOf = (r: QueryResult): Row[] => r.rows.map(row => Object.fromEntries(r.columns.map((c, i) => [c, row[i]])));

	async function load(): Promise<void> {
		loading.value = true;
		error.value = '';
		try {
			const [i, d] = await Promise.all([window.api.connections.query(props.connectionId, SPANNER_INSTANCES_COMMAND, 500), window.api.connections.query(props.connectionId, SPANNER_DATABASES_COMMAND, 2000)]);
			instances.value = rowsOf(i);
			databases.value = rowsOf(d);
		} catch (err) {
			error.value = cleanError(err);
			instances.value = null;
		} finally {
			loading.value = false;
		}
	}
	onMounted(load);

	const num = (value: string | null | undefined): number | null => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
	const capacity = (row: Row): string => {
		const nodes = num(row.nodes);
		const units = num(row.processing_units);
		if (props.emulator && !nodes && !units) return '–';
		if (units !== null && units % SPANNER_UNITS_PER_NODE !== 0) return t('spanner.units', { n: formatCount(units) });
		return t('spanner.nodes', { n: formatCount(nodes ?? (units ?? 0) / SPANNER_UNITS_PER_NODE) }, nodes ?? (units ?? 0) / SPANNER_UNITS_PER_NODE);
	};
	const READY = /^(READY|READY_OPTIMIZING)?$/;

	interface Item {
		key: string;
		text: string;
		tone: 'warn' | 'danger' | 'quiet';
	}
	/** What needs attention: instances or databases not ready, less than one node, databases without drop protection. */
	const attention = computed<Item[]>(() => {
		const items: Item[] = [];
		for (const i of instances.value ?? []) {
			if (!READY.test(i.state ?? '')) items.push({ key: `i-${i.instance}`, text: t('spanner.attention.instanceState', { name: i.instance ?? '', state: (i.state ?? '').toLowerCase() }), tone: 'warn' });
			const units = num(i.processing_units);
			if (!props.emulator && units !== null && units > 0 && units < SPANNER_UNITS_PER_NODE)
				items.push({ key: `s-${i.instance}`, text: t('spanner.attention.smallInstance', { name: i.instance ?? '', units: formatCount(units) }), tone: 'quiet' });
		}
		for (const d of databases.value) if (!READY.test(d.state ?? '')) items.push({ key: `d-${d.schema}`, text: t('spanner.attention.databaseState', { name: d.schema ?? '', state: (d.state ?? '').toLowerCase() }), tone: 'warn' });
		const unprotected = databases.value.filter(d => d.drop_protection !== 'true').length;
		if (!props.emulator && unprotected) items.push({ key: 'drop', text: t('spanner.attention.noDropProtection', { n: unprotected }, unprotected), tone: 'quiet' });
		return items;
	});
	const TONE: Record<Item['tone'], string> = { danger: 'bg-rose-500', warn: 'bg-amber-500', quiet: 'bg-zinc-300' };
</script>

<template>
	<section>
		<h2 class="mb-1.5 flex h-6 items-center gap-2 text-xs font-medium text-zinc-500">
			{{ t('spanner.title') }}
			<button type="button" class="ml-auto grid size-6 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700" :title="t('spanner.refresh')" :disabled="loading" @click="load">
				<RefreshCw class="size-3.5" :class="{ 'animate-spin': loading }" />
			</button>
		</h2>
		<p v-if="error" class="flex min-h-9 items-center border-y border-zinc-200 px-1 py-2 text-xs text-zinc-500" data-selectable>{{ t('spanner.unavailable') }} {{ error }}</p>
		<div v-else-if="instances" class="border-y border-zinc-200 text-xs">
			<ul v-if="attention.length" class="border-b border-zinc-900/[0.06]">
				<li v-for="item in attention" :key="item.key" class="flex min-h-9 items-center gap-2.5 px-1 py-1.5 text-[13px] text-zinc-900"><span class="size-1.5 shrink-0 rounded-full" :class="TONE[item.tone]" />{{ item.text }}</li>
			</ul>
			<p v-if="!instances.length" class="flex h-9 items-center px-1 text-zinc-500">{{ t('spanner.noInstances') }}</p>
			<template v-else>
				<div class="grid h-8 grid-cols-[minmax(0,1fr)_minmax(0,14rem)_9rem_6rem] items-center gap-3 border-b border-zinc-200 px-1 text-zinc-500">
					<span>{{ t('spanner.instance') }}</span><span>{{ t('spanner.config') }}</span
					><span class="text-right">{{ t('spanner.capacity') }}</span
					><span>{{ t('spanner.state') }}</span>
				</div>
				<div v-for="i in instances" :key="i.instance ?? ''" class="grid h-8 grid-cols-[minmax(0,1fr)_minmax(0,14rem)_9rem_6rem] items-center gap-3 border-b border-zinc-900/[0.06] px-1">
					<span class="truncate font-mono text-zinc-800" :title="i.display_name ?? ''" data-selectable>{{ i.instance }}</span>
					<span class="truncate text-zinc-700" :title="i.config ?? ''">{{ i.config || '–' }}</span>
					<span class="text-right text-zinc-700 tabular-nums">{{ capacity(i) }}</span>
					<span class="text-zinc-500">{{ (i.state ?? '').toLowerCase() || '–' }}</span>
				</div>
			</template>
			<template v-if="databases.length">
				<div class="grid h-8 grid-cols-[minmax(0,1fr)_7rem_7rem_7rem] items-center gap-3 border-b border-zinc-200 px-1 text-zinc-500">
					<span>{{ t('spanner.database') }}</span><span>{{ t('spanner.dialect') }}</span
					><span>{{ t('spanner.retention') }}</span
					><span>{{ t('spanner.dropProtection') }}</span>
				</div>
				<div v-for="d in databases" :key="d.schema ?? ''" class="grid h-8 grid-cols-[minmax(0,1fr)_7rem_7rem_7rem] items-center gap-3 border-b border-zinc-900/[0.06] px-1 last:border-b-0">
					<span class="truncate font-mono text-zinc-800" data-selectable>{{ d.schema }}</span>
					<span class="text-zinc-700">{{ d.dialect }}</span>
					<span class="text-zinc-700 tabular-nums">{{ d.version_retention || '–' }}</span>
					<span class="text-zinc-500">{{ d.drop_protection === 'true' ? t('spanner.on') : t('spanner.off') }}</span>
				</div>
			</template>
			<p v-if="emulator" class="flex min-h-8 items-center px-1 py-1.5 text-zinc-400">{{ t('spanner.emulator') }}</p>
		</div>
		<p v-else class="flex h-9 items-center border-y border-zinc-200 px-1 text-xs text-zinc-400">{{ t('spanner.loading') }}</p>
	</section>
</template>
