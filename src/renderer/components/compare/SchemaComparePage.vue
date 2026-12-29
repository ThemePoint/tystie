<script setup lang="ts">
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeftRight, GitCompareArrows, RefreshCw } from 'lucide-vue-next';
	import type { CatalogColumn, Connection } from '../../../shared/ipc';
	import { useExplorer } from '../../composables/useExplorer';
	import EnvironmentBadge from '../ui/EnvironmentBadge.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { cleanError } from '../query/useStatementRunner';
	import { compareSchemas, type ColumnChange, type TableDiff } from './compare';

	/** This connection's schema against another (`other` = `connectionId|schema`, empty until picked). */
	const props = defineProps<{ connection: Connection; schema: string; other: string }>();
	const { t } = useI18n();
	const explorer = useExplorer();

	const otherId = computed(() => props.other.split('|')[0] ?? '');
	const otherSchema = computed(() => props.other.split('|').slice(1).join('|'));
	const otherConnection = computed(() => explorer.connections.value.find(c => c.id === otherId.value) ?? null);
	/** Counterparts of the same database type; comparing types across engines says little. */
	const candidates = computed(() => explorer.connections.value.filter(c => c.engine === props.connection.engine));
	const schemasOf = (id: string): string[] => (explorer.schemas.get(id) ?? []).map(s => s.name);

	const connectionOptions = computed(() => candidates.value.map(c => ({ value: c.id, label: c.name })));
	const schemaOptions = computed(() => [...new Set([otherSchema.value, ...schemasOf(otherId.value)])].filter(Boolean).map(name => ({ value: name, label: name })));

	function pick(connectionId: string, schema?: string): void {
		const names = schemasOf(connectionId);
		const chosen = schema ?? (names.includes(props.schema) ? props.schema : (names[0] ?? props.schema));
		explorer.selectCompare(props.connection.id, props.schema, `${connectionId}|${chosen}`);
	}
	// Without a counterpart, start with another connection of the same type (e.g. staging next to production).
	watch(
		() => props.other,
		other => {
			if (other) return;
			const first = candidates.value.find(c => c.id !== props.connection.id);
			if (first) pick(first.id);
		},
		{ immediate: true },
	);

	const left = ref<Record<string, CatalogColumn[]> | null>(null);
	const right = ref<Record<string, CatalogColumn[]> | null>(null);
	const error = ref<string>('');
	const loading = ref<boolean>(false);
	const hideSame = ref<boolean>(true);

	async function catalogOf(id: string, schema: string): Promise<Record<string, CatalogColumn[]>> {
		if (explorer.statusOf(id) !== 'connected') await explorer.connect(id);
		if (explorer.statusOf(id) !== 'connected') throw new Error(t('compare.notConnected', { name: explorer.connections.value.find(c => c.id === id)?.name ?? '' }));
		return (await window.api.connections.columnCatalog(id))[schema] ?? {};
	}
	async function load(): Promise<void> {
		if (!otherId.value) return;
		loading.value = true;
		error.value = '';
		try {
			[left.value, right.value] = await Promise.all([catalogOf(props.connection.id, props.schema), catalogOf(otherId.value, otherSchema.value)]);
		} catch (err) {
			error.value = cleanError(err);
			left.value = right.value = null;
		} finally {
			loading.value = false;
		}
	}
	watch(() => [props.connection.id, props.schema, props.other], load, { immediate: true });

	const diffs = computed<TableDiff[]>(() => (left.value && right.value ? compareSchemas(left.value, right.value) : []));
	const counts = computed(() => ({
		left: diffs.value.filter(d => d.status === 'left').length,
		right: diffs.value.filter(d => d.status === 'right').length,
		changed: diffs.value.filter(d => d.status === 'changed').length,
		same: diffs.value.filter(d => d.status === 'same').length,
	}));
	const shown = computed(() => (hideSame.value ? diffs.value.filter(d => d.status !== 'same') : diffs.value));

	const typeOf = (col: CatalogColumn): string => `${col[1]}${col[2] ? '' : ' not null'}`;
	const columnOf = (side: 'left' | 'right', table: string, name: string): CatalogColumn | undefined => (side === 'left' ? left : right).value?.[table]?.find(c => c[0] === name);
	const changeText = (table: string, change: ColumnChange): string =>
		change.kind === 'changed' ? `${typeOf(change.left)}  →  ${typeOf(change.right)}` : typeOf(columnOf(change.kind === 'removed' ? 'left' : 'right', table, change.name) ?? [change.name, '', 1]);
	const MARK: Record<ColumnChange['kind'], string> = { removed: '−', added: '+', changed: '~' };
	const TONE: Record<ColumnChange['kind'], string> = { removed: 'text-rose-700', added: 'text-emerald-700', changed: 'text-amber-700' };

	function open(diff: TableDiff): void {
		if (diff.status === 'right') explorer.selectTable({ connectionId: otherId.value, schema: otherSchema.value, table: diff.name });
		else explorer.selectTable({ connectionId: props.connection.id, schema: props.schema, table: diff.name });
	}
	function swap(): void {
		if (otherId.value) explorer.selectCompare(otherId.value, otherSchema.value, `${props.connection.id}|${props.schema}`);
	}
</script>

<template>
	<div class="flex h-full flex-col">
		<div class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 pr-2 pl-3">
			<GitCompareArrows class="size-4 shrink-0 text-zinc-400" />
			<span class="flex min-w-0 items-center gap-1.5">
				<span class="truncate text-zinc-500">{{ connection.name }}</span>
				<EnvironmentBadge v-if="connection.environment" :environment="connection.environment" short />
				<span class="text-zinc-300">/</span>
				<span class="truncate font-medium text-zinc-900">{{ schema }}</span>
			</span>
			<button type="button" class="tool" :disabled="!otherId" :title="t('compare.swap')" @click="swap"><ArrowLeftRight class="size-4" /></button>
			<!-- The other side, in the same shape as this one: connection / schema. -->
			<span class="flex min-w-0 items-center gap-1.5">
				<UiSelect :model-value="otherId" :options="connectionOptions" :label="t('compare.pickConnection')" :placeholder="t('compare.pickConnection')" searchable @update:model-value="id => pick(id)" />
				<template v-if="otherId">
					<span class="text-zinc-300">/</span>
					<UiSelect :model-value="otherSchema" :options="schemaOptions" :label="t('compare.schema')" searchable @update:model-value="name => pick(otherId, name)" />
				</template>
			</span>
			<EnvironmentBadge v-if="otherConnection?.environment" :environment="otherConnection.environment" short />
			<span class="ml-auto" />
			<label class="flex cursor-pointer items-center gap-1.5 pr-1 text-xs text-zinc-600"><UiCheckbox v-model="hideSame" /> {{ t('compare.hideSame') }}</label>
			<button type="button" class="tool" :disabled="loading || !otherId" :title="t('compare.refresh')" @click="load"><RefreshCw class="size-4" :class="loading ? 'animate-spin' : ''" /></button>
		</div>

		<div class="min-h-0 flex-1 overflow-y-auto px-6 py-5">
			<p v-if="!candidates.some(c => c.id !== connection.id)" class="text-zinc-500">{{ t('compare.noCandidates') }}</p>
			<p v-else-if="error" class="rounded-lg bg-danger-soft px-3 py-2 text-xs text-danger" data-selectable>{{ error }}</p>
			<p v-else-if="loading && !diffs.length" class="text-zinc-400">{{ t('compare.loading') }}</p>
			<template v-else-if="left && right">
				<div class="mb-5 grid grid-cols-4 gap-3">
					<div
						v-for="item in [
							{ key: 'changed', value: counts.changed, tone: 'text-amber-700' },
							{ key: 'left', value: counts.left, tone: 'text-rose-700' },
							{ key: 'right', value: counts.right, tone: 'text-emerald-700' },
							{ key: 'same', value: counts.same, tone: 'text-zinc-900' },
						]"
						:key="item.key"
						class="rounded-xl border border-zinc-200 px-4 py-3"
					>
						<p class="text-xs text-zinc-500">{{ t(`compare.count.${item.key}`, { left: connection.name, right: otherConnection?.name ?? '' }) }}</p>
						<p class="mt-1 text-xl font-medium tabular-nums" :class="item.value ? item.tone : 'text-zinc-300'">{{ item.value }}</p>
					</div>
				</div>
				<p v-if="!shown.length" class="text-zinc-500">{{ t('compare.identical') }}</p>
				<ul v-else class="overflow-hidden rounded-xl border border-zinc-200">
					<li v-for="diff in shown" :key="diff.name" class="border-b border-zinc-900/[0.06] last:border-b-0">
						<div class="flex h-10 items-center gap-3 px-4">
							<button type="button" class="truncate font-mono text-[13px] text-zinc-900 hover:underline" @click="open(diff)">{{ diff.name }}</button>
							<span class="text-xs" :class="{ 'text-rose-700': diff.status === 'left', 'text-emerald-700': diff.status === 'right', 'text-amber-700': diff.status === 'changed', 'text-zinc-400': diff.status === 'same' }">
								{{ t(`compare.status.${diff.status}`, { left: connection.name, right: otherConnection?.name ?? '', n: diff.columns.length }, diff.columns.length) }}
							</span>
						</div>
						<div v-if="diff.columns.length" class="pb-2.5 pl-4">
							<p v-for="change in diff.columns" :key="change.name" class="flex gap-3 py-0.5 font-mono text-xs">
								<span class="w-3 shrink-0 text-center" :class="TONE[change.kind]">{{ MARK[change.kind] }}</span>
								<span class="w-56 shrink-0 truncate text-zinc-800" :title="change.name">{{ change.name }}</span>
								<span class="whitespace-pre text-zinc-500">{{ changeText(diff.name, change) }}</span>
							</p>
						</div>
					</li>
				</ul>
				<p class="mt-3 text-[11px] text-zinc-400">{{ t('compare.legend') }}</p>
			</template>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
</style>
