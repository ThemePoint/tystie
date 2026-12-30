<script setup lang="ts">
	import './viewer.css';
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { csvRows } from '../storageFormat';

	/**
	 * CSV and TSV as a table: the first row as the header (can be switched off), row numbers, every
	 * column filterable by one search over all cells. At most MAX_ROWS rows are shown.
	 */
	const props = defineProps<{ text: string; truncated: boolean }>();
	const emit = defineEmits<{ info: [facts: Record<string, string>] }>();
	const { t } = useI18n();

	const MAX_ROWS = 20_000;
	const header = ref<boolean>(true);
	const filter = ref<string>('');

	const rows = computed(() => {
		const all = csvRows(props.text, MAX_ROWS + 1);
		// A trailing newline makes an empty last row.
		if (all.length && all[all.length - 1].every(c => c === '')) all.pop();
		return all;
	});
	const columns = computed(() => Math.max(0, ...rows.value.map(r => r.length)));
	const head = computed(() => (header.value ? (rows.value[0] ?? []) : Array.from({ length: columns.value }, (_, i) => String(i + 1))));
	const body = computed(() => {
		const list = (header.value ? rows.value.slice(1) : rows.value).slice(0, MAX_ROWS).map((cells, i) => ({ n: i + 1, cells }));
		const q = filter.value.trim().toLowerCase();
		return q ? list.filter(r => r.cells.some(c => c.toLowerCase().includes(q))) : list;
	});
	const total = computed(() => rows.value.length - (header.value ? 1 : 0));
	const capped = computed(() => props.truncated || total.value > MAX_ROWS);

	// Rows and columns for the info pane, once per file.
	emit('info', { rows: `${Math.min(total.value, MAX_ROWS).toLocaleString()}${capped.value ? '+' : ''}`, columns: String(columns.value) });
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<div class="fv-toolbar">
			<button type="button" class="fv-tool" :class="{ on: header }" @click="header = !header">{{ t('storage.view.headerRow') }}</button>
			<input v-model="filter" type="search" class="ml-1 h-6 w-52 rounded-md border border-zinc-200 bg-white px-2 text-[11px] outline-none focus:border-zinc-400" :placeholder="t('storage.view.filterRows')" />
			<span class="ml-auto pr-1 text-[11px] text-zinc-500 tabular-nums">
				{{ filter ? t('storage.view.rowsMatching', { shown: body.length.toLocaleString(), total: total.toLocaleString() }) : t('storage.view.rowsColumns', { rows: total.toLocaleString(), columns }) }}
				<template v-if="capped"> · {{ t('storage.view.rowsCapped', { max: MAX_ROWS.toLocaleString() }) }}</template>
			</span>
		</div>
		<div class="min-h-0 flex-1 overflow-auto bg-white" data-selectable>
			<table class="border-separate border-spacing-0 text-left font-mono text-[11px]">
				<thead class="sticky top-0 z-10 bg-zinc-50 text-zinc-600">
					<tr>
						<th class="sticky left-0 z-10 border-r border-b border-zinc-200 bg-zinc-50 px-2 py-1.5 text-right font-normal text-zinc-400">#</th>
						<th v-for="(cell, i) in head" :key="i" class="max-w-80 truncate border-b border-zinc-200 px-2.5 py-1.5 font-medium whitespace-nowrap" :title="cell">{{ cell }}</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="row in body" :key="row.n" class="hover:bg-zinc-50">
						<td class="sticky left-0 border-r border-b border-zinc-100 bg-white px-2 py-1 text-right text-zinc-400 tabular-nums">{{ row.n }}</td>
						<td v-for="i in columns" :key="i" class="max-w-80 truncate border-b border-zinc-100 px-2.5 py-1 whitespace-nowrap text-zinc-800" :title="row.cells[i - 1]">{{ row.cells[i - 1] ?? '' }}</td>
					</tr>
				</tbody>
			</table>
		</div>
	</div>
</template>
