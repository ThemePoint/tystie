<script setup lang="ts">
	import { computed, onBeforeUnmount, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowUpRight } from 'lucide-vue-next';
	import type { CellValue, ForeignKeyRef } from '../../../shared/ipc';
	import { REF_COUNT_CAP } from '../../../shared/inspect';
	import { keyValues, refCountLabel, useRefCounts, type RefCount } from './rowLinks';

	/**
	 * "Referenced by" of one row: each table with a foreign key pointing at it, with the number of rows
	 * pointing here (counted lazily, capped, the request cancelled when the row changes).
	 */
	const props = defineProps<{
		connectionId: string;
		/** The row's table schema: other schemas are named in the labels. */
		schema: string;
		keys: ForeignKeyRef[];
		columns: string[];
		cells: (CellValue | undefined)[];
		/** Identifies the row: counting starts again when it changes. */
		rowKey: string;
		/** An unsaved row: nothing points at it yet. */
		isNew?: boolean;
		/** Counting is possible (engine with foreign keys, connected). */
		countable?: boolean;
	}>();
	const emit = defineEmits<{ open: [key: ForeignKeyRef] }>();
	const { t } = useI18n();

	const label = (key: ForeignKeyRef): string => (key.schema !== props.schema ? `${key.schema}.${key.table}` : key.table);
	/** Keys whose own columns are all in the row (composite keys need every part). */
	const usable = computed(() => props.keys.map(key => ({ key, values: keyValues(key, props.columns, props.cells) })));
	const counts = ref<(RefCount | undefined)[]>([]);
	const counting = ref<boolean>(false);
	const refCounts = useRefCounts();
	let timer: ReturnType<typeof setTimeout> | undefined;

	function schedule(): void {
		clearTimeout(timer);
		refCounts.cancel();
		counts.value = [];
		counting.value = false;
		if (props.isNew || !props.countable || !props.keys.length) return;
		// Moving through rows quickly counts only the row that stays.
		timer = setTimeout(run, 250);
	}
	async function run(): Promise<void> {
		const list = usable.value;
		const items = list.flatMap(u => (u.values ? [{ schema: u.key.schema, table: u.key.table, columns: [...u.key.otherColumns], values: u.values.map(v => v ?? null) }] : []));
		counting.value = true;
		const result = await refCounts.count(props.connectionId, items);
		if (!result) return;
		let i = 0;
		counts.value = list.map(u => (u.values ? result[i++] : undefined));
		counting.value = false;
	}
	watch(() => [props.rowKey, props.connectionId, props.keys, props.countable], schedule, { immediate: true });
	onBeforeUnmount(() => clearTimeout(timer));
</script>

<template>
	<section class="mt-1 border-t border-zinc-200 pt-3" data-testid="referenced-by">
		<h3 class="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-zinc-700" :title="t('results.links.referencedByHint', { cap: REF_COUNT_CAP })">{{ t('results.links.referencedBy') }}</h3>
		<p v-if="!keys.length" class="text-xs text-zinc-400">{{ t('results.links.noReferences') }}</p>
		<p v-else-if="isNew" class="text-xs text-zinc-400">{{ t('results.links.newRow') }}</p>
		<ul v-else class="-mx-1.5">
			<li v-for="(u, i) in usable" :key="u.key.name + i">
				<button
					type="button"
					class="group flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-left text-xs transition-colors hover:bg-zinc-100 disabled:opacity-50"
					:disabled="!u.values"
					:title="t('results.links.openReferencing', { table: label(u.key) })"
					@click="emit('open', u.key)"
				>
					<span class="min-w-0 truncate text-zinc-800">{{ label(u.key) }}</span>
					<span class="min-w-0 truncate font-mono text-[11px] text-zinc-400">{{ u.key.otherColumns.join(', ') }}</span>
					<span class="ml-auto shrink-0 tabular-nums" :class="counts[i]?.n === 0 ? 'text-zinc-400' : 'text-zinc-600'">
						<template v-if="counts[i]">{{ counts[i]!.n === null ? t('results.links.countFailed') : refCountLabel(counts[i]) }}</template>
						<span v-else-if="counting && u.values" class="text-zinc-300">…</span>
					</span>
					<ArrowUpRight class="size-3.5 shrink-0 text-zinc-300 group-hover:text-zinc-600" />
				</button>
			</li>
		</ul>
	</section>
</template>
