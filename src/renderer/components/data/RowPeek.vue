<script setup lang="ts">
	import { computed, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft, ArrowUpRight, KeyRound, Link2, SquareArrowOutUpRight, X } from 'lucide-vue-next';
	import type { ForeignKeyRef, QueryResult, TableDetails, TableShape } from '../../../shared/ipc';
	import type { PlatformId } from '../../../shared/platforms';
	import { formatCount } from '../../format';
	import { cleanError } from '../query/useStatementRunner';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { useEscapeClose } from '../../composables/useEscapeClose';
	import { kindOf, prettyJson } from './cellKinds';
	import { keyValues, tableDetailsCached, tableShapeCached } from './rowLinks';
	import { openTableFiltered, whereFor } from './tableLinks';
	import ReferencedBy from './ReferencedBy.vue';

	/** Where a foreign key leads: the rows of `schema.table` whose `columns` hold `values`. */
	export interface PeekTarget {
		schema: string;
		table: string;
		columns: string[];
		values: (string | null | undefined)[];
	}

	/**
	 * A quick look at the row a foreign key points to, beside the grid: its fields, its own links (to
	 * look further) and the tables pointing at it. "Open as tab" shows the table filtered to the key.
	 */
	const props = defineProps<{ connectionId: string; engine: PlatformId; target: PeekTarget; countable?: boolean }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();

	/** Looked further from the first target: Back goes up this list. */
	const trail = ref<PeekTarget[]>([props.target]);
	watch(
		() => props.target,
		target => (trail.value = [target]),
	);
	const current = computed(() => trail.value[trail.value.length - 1]);
	const where = computed(() => whereFor(props.engine, current.value.columns, current.value.values));

	const result = shallowRef<QueryResult | null>(null);
	const shape = shallowRef<TableShape | null>(null);
	const details = shallowRef<TableDetails | null>(null);
	const error = ref<string>('');
	const loading = ref<boolean>(false);
	let ticket = 0;
	async function load(): Promise<void> {
		const mine = ++ticket;
		const { schema, table } = current.value;
		loading.value = true;
		error.value = '';
		result.value = null;
		try {
			const [rows, s, d] = await Promise.all([
				window.api.connections.tableRows(props.connectionId, schema, table, { where: where.value }, 20, 0),
				tableShapeCached(props.connectionId, schema, table),
				tableDetailsCached(props.connectionId, schema, table),
			]);
			if (mine !== ticket) return;
			result.value = rows;
			shape.value = s;
			details.value = d;
		} catch (err) {
			if (mine === ticket) error.value = cleanError(err);
		} finally {
			if (mine === ticket) loading.value = false;
		}
	}
	watch(current, load, { immediate: true });

	const row = computed(() => result.value?.rows[0] ?? null);
	const columns = computed(() => result.value?.columns ?? []);
	const fkOf = (name: string): ForeignKeyRef | undefined => details.value?.foreignKeys.find(k => k.columns.includes(name));
	const typeOf = (name: string): string | undefined => shape.value?.columns.find(c => c.name === name)?.type;
	const shown = (i: number): string => {
		const v = row.value?.[i];
		if (v === null || v === undefined) return '';
		return kindOf([v], { type: typeOf(columns.value[i]) }) === 'json' ? prettyJson(v) : v;
	};
	function peekFurther(key: ForeignKeyRef): void {
		const values = row.value ? keyValues(key, columns.value, row.value) : null;
		if (values && values.every(v => v !== null && v !== undefined)) trail.value = [...trail.value, { schema: key.schema, table: key.table, columns: key.otherColumns, values }];
	}
	const openTab = (target: PeekTarget = current.value): void => openTableFiltered(props.connectionId, target.schema, target.table, whereFor(props.engine, target.columns, target.values));
	function openReferencing(key: ForeignKeyRef): void {
		const values = row.value ? keyValues(key, columns.value, row.value) : null;
		if (values) openTableFiltered(props.connectionId, key.schema, key.table, whereFor(props.engine, key.otherColumns, values));
	}

	const panel = ref<HTMLElement | null>(null);
	const area = computed(() => panel.value?.parentElement ?? null);
	const panelSize = useSidePanel('record', area, 352);
	useEscapeClose(panel, () => emit('close'));
</script>

<template>
	<aside ref="panel" class="relative flex h-full shrink-0 flex-col border-l border-zinc-200 bg-white" :style="{ width: `${panelSize.width.value}px` }" data-testid="row-peek">
		<div class="panel-edge" role="separator" aria-orientation="vertical" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
		<header class="flex h-10 shrink-0 items-center gap-1 border-b border-zinc-200 pr-1.5 pl-2">
			<button v-if="trail.length > 1" type="button" class="tool" @click="trail = trail.slice(0, -1)"><ArrowLeft class="size-4" /></button>
			<Link2 v-else class="mx-1.5 size-3.5 shrink-0 text-zinc-400" />
			<span class="min-w-0 truncate text-xs font-medium text-zinc-800" :title="`${current.schema}.${current.table}`">{{ current.table }}</span>
			<span class="min-w-0 truncate font-mono text-[11px] text-zinc-400">{{ current.columns.map((c, i) => `${c} = ${current.values[i]}`).join(', ') }}</span>
			<span class="ml-auto" />
			<button type="button" class="tool" :title="t('results.links.openTab')" @click="openTab()"><SquareArrowOutUpRight class="size-3.5" /></button>
			<button type="button" class="tool" :title="t('results.links.close')" @click="emit('close')"><X class="size-4" /></button>
		</header>
		<div class="min-h-0 flex-1 overflow-y-auto px-4 py-3" data-selectable>
			<p v-if="error" class="rounded-md bg-danger-soft px-2.5 py-2 text-xs text-danger">{{ t('results.links.failed', { message: error }) }}</p>
			<p v-else-if="loading" class="text-xs text-zinc-400">{{ t('results.links.loading') }}</p>
			<p v-else-if="!row" class="text-xs text-zinc-400">{{ t('results.links.notFound') }}</p>
			<template v-else>
				<p v-if="(result?.rows.length ?? 0) > 1" class="mb-3 text-xs text-zinc-500">{{ t('results.links.more', { n: result!.truncated ? `${formatCount(result!.rows.length)}+` : formatCount(result!.rows.length) }) }}</p>
				<div v-for="(column, c) in columns" :key="column" class="mb-2.5">
					<span class="mb-0.5 flex items-center gap-1.5">
						<KeyRound v-if="shape?.primaryKey.includes(column)" class="size-3 text-amber-500" />
						<Link2 v-else-if="fkOf(column)" class="size-3 text-zinc-400" />
						<span class="truncate text-xs font-medium text-zinc-700">{{ column }}</span>
						<span v-if="typeOf(column)" class="truncate font-mono text-[11px] text-zinc-400">{{ typeOf(column) }}</span>
					</span>
					<div class="group flex min-h-7 items-start gap-1 rounded-md bg-zinc-50 px-2.5 py-1.5 text-[13px] text-zinc-700">
						<span v-if="row[c] === null" class="font-mono text-[11px] text-zinc-300">null</span>
						<span v-else class="min-w-0 flex-1 break-words whitespace-pre-wrap" :class="kindOf([row[c]], { type: typeOf(column) }) === 'text' ? '' : 'font-mono text-xs'">{{ shown(c) }}</span>
						<button
							v-if="fkOf(column) && row[c] !== null"
							type="button"
							class="-my-0.5 grid size-5 shrink-0 place-items-center rounded text-zinc-300 hover:bg-zinc-200/70 hover:text-zinc-700"
							:title="t('results.links.follow')"
							@click="
								$event.metaKey || $event.ctrlKey
									? openTab({ schema: fkOf(column)!.schema, table: fkOf(column)!.table, columns: fkOf(column)!.otherColumns, values: keyValues(fkOf(column)!, columns, row)! })
									: peekFurther(fkOf(column)!)
							"
						>
							<ArrowUpRight class="size-3.5" />
						</button>
					</div>
				</div>
				<ReferencedBy
					v-if="details"
					:connection-id="connectionId"
					:schema="current.schema"
					:keys="details.referencedBy"
					:columns="columns"
					:cells="row"
					:row-key="`${current.schema}|${current.table}|${where}`"
					:countable="countable"
					@open="openReferencing"
				/>
			</template>
		</div>
	</aside>
</template>

<style scoped>
	@reference '../../style.css';

	.panel-edge {
		@apply absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-zinc-300/50 active:bg-zinc-400/50;
	}
	.tool {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
</style>
