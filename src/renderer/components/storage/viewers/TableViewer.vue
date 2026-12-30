<script setup lang="ts">
	import './viewer.css';
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowDown, ArrowUp, ChevronDown, Search, X } from 'lucide-vue-next';
	import { useContextMenu } from '../../../composables/useContextMenu';
	import { csvDelimiter, csvRows } from '../storageFormat';

	/**
	 * CSV and TSV as a table: the first row as the header (can be switched off), the separator found
	 * or picked, row numbers, numbers right-aligned, sorting by a click on a column (up, down, off) and
	 * one filter over all cells with the matches marked. At most MAX_ROWS rows are read.
	 */
	const props = defineProps<{ text: string; truncated: boolean }>();
	const emit = defineEmits<{ info: [facts: Record<string, string>] }>();
	const { t } = useI18n();
	const { showContextMenu } = useContextMenu();

	const MAX_ROWS = 20_000;
	const header = ref<boolean>(true);
	const filter = ref<string>('');

	// ---- separator ----
	const DELIMITERS: { id: string; char: string }[] = [
		{ id: 'comma', char: ',' },
		{ id: 'semicolon', char: ';' },
		{ id: 'tab', char: '\t' },
		{ id: 'pipe', char: '|' },
	];
	/** null: as found in the first line. */
	const picked = ref<string | null>(null);
	const found = computed(() => csvDelimiter(props.text));
	const delimiter = computed(() => picked.value ?? found.value);
	const delimiterLabel = (char: string): string => t(`storage.view.delimiters.${DELIMITERS.find(d => d.char === char)?.id ?? 'comma'}`);
	async function pickDelimiter(event: MouseEvent): Promise<void> {
		const id = await showContextMenu(event, [
			{ id: 'auto', label: t('storage.view.delimiterAuto', { found: delimiterLabel(found.value) }), checked: picked.value === null },
			{ type: 'separator' },
			...DELIMITERS.map(d => ({ id: d.id, label: delimiterLabel(d.char), checked: picked.value === d.char })),
		]);
		if (id === 'auto') picked.value = null;
		else if (id) picked.value = DELIMITERS.find(d => d.id === id)!.char;
	}

	// ---- rows and columns ----
	const rows = computed(() => {
		const all = csvRows(props.text, MAX_ROWS + 1, delimiter.value);
		// A trailing newline makes an empty last row.
		if (all.length && all[all.length - 1].every(c => c === '')) all.pop();
		return all;
	});
	const columns = computed(() => Math.max(0, ...rows.value.map(r => r.length)));
	const head = computed(() => Array.from({ length: columns.value }, (_, i) => (header.value ? (rows.value[0]?.[i] ?? '') : '') || t('storage.view.column', { n: i + 1 })));
	const data = computed(() => (header.value ? rows.value.slice(1) : rows.value).slice(0, MAX_ROWS).map((cells, i) => ({ n: i + 1, cells })));
	const total = computed(() => data.value.length);
	const capped = computed(() => props.truncated || rows.value.length - (header.value ? 1 : 0) > MAX_ROWS);

	/** Numbers like 1234, -1.5, 1,234.50 or 1.234,50 (as they come in German exports). */
	const NUMBER = /^[-+]?(\d{1,3}([,.' ]\d{3})*|\d+)([.,]\d+)?([eE][-+]?\d+)?$/;
	const DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
	/** What a column holds, by its non-empty cells: numbers, dates or text. */
	const kinds = computed(() =>
		Array.from({ length: columns.value }, (_, i) => {
			const values = data.value
				.slice(0, 500)
				.map(r => (r.cells[i] ?? '').trim())
				.filter(Boolean);
			if (!values.length) return 'text';
			if (values.every(v => NUMBER.test(v))) return 'number';
			if (values.every(v => DATE.test(v))) return 'date';
			return 'text';
		}),
	);
	/**
	 * `1.234,50` and `1,234.50` → 1234.5 (with both, the last one is the decimal separator), `12,5` →
	 * 12.5, `1,234` → 1234 (a single comma before three digits groups thousands).
	 */
	function numberOf(value: string): number {
		const v = value.trim().replace(/[' ]/g, '');
		const comma = v.lastIndexOf(',');
		const dot = v.lastIndexOf('.');
		const decimalComma = comma >= 0 && (dot >= 0 ? comma > dot : v.indexOf(',') === comma && v.length - comma - 1 !== 3);
		return Number(decimalComma ? v.replace(/\./g, '').replace(',', '.') : v.replace(/,/g, ''));
	}

	// ---- sorting: a click on a column, up, down, off ----
	const sort = ref<{ column: number; down: boolean } | null>(null);
	function sortBy(column: number): void {
		const now = sort.value;
		sort.value = now?.column !== column ? { column, down: false } : now.down ? null : { column, down: true };
	}
	const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
	const sorted = computed(() => {
		const s = sort.value;
		if (!s) return data.value;
		const kind = kinds.value[s.column];
		const value = (r: { cells: string[] }): string => (r.cells[s.column] ?? '').trim();
		const list = [...data.value].sort((a, b) => {
			const x = value(a);
			const y = value(b);
			// Empty cells always last.
			if (!x || !y) return x ? -1 : y ? 1 : 0;
			const order = kind === 'number' ? numberOf(x) - numberOf(y) : collator.compare(x, y);
			return s.down ? -order : order;
		});
		return list;
	});

	// ---- filter ----
	const query = computed(() => filter.value.trim().toLowerCase());
	const body = computed(() => (query.value ? sorted.value.filter(r => r.cells.some(c => c.toLowerCase().includes(query.value))) : sorted.value));
	/** A cell split around the filter's matches, for marking them. */
	function parts(cell: string): { text: string; hit: boolean }[] {
		const q = query.value;
		if (!q || !cell) return [{ text: cell, hit: false }];
		const list: { text: string; hit: boolean }[] = [];
		const lower = cell.toLowerCase();
		let at = 0;
		for (let i = lower.indexOf(q); i >= 0; i = lower.indexOf(q, i + q.length)) {
			if (i > at) list.push({ text: cell.slice(at, i), hit: false });
			list.push({ text: cell.slice(i, i + q.length), hit: true });
			at = i + q.length;
		}
		if (at < cell.length) list.push({ text: cell.slice(at), hit: false });
		return list;
	}

	// Rows and columns for the info pane, once per file.
	emit('info', { rows: `${total.value.toLocaleString()}${capped.value ? '+' : ''}`, columns: String(columns.value) });
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<div class="fv-toolbar">
			<slot name="lead" />
			<span v-if="$slots.lead" class="mx-1.5 h-4 w-px bg-zinc-200" />
			<button type="button" class="fv-tool" :class="{ on: header }" @click="header = !header">{{ t('storage.view.headerRow') }}</button>
			<button type="button" class="fv-tool inline-flex items-center gap-1" :title="t('storage.view.delimiter')" @click="pickDelimiter">
				{{ t('storage.view.delimiter') }}: <span class="text-zinc-900">{{ delimiterLabel(delimiter) }}</span><ChevronDown class="size-3 text-zinc-400" />
			</button>
			<label class="ml-1.5 flex h-6 w-56 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2 focus-within:border-zinc-400">
				<Search class="size-3 shrink-0 text-zinc-400" />
				<input v-model="filter" type="text" class="min-w-0 flex-1 bg-transparent text-[11px] outline-none" :placeholder="t('storage.view.filterRows')" @keydown.esc.stop="filter = ''" />
				<button v-if="filter" type="button" class="text-zinc-400 hover:text-zinc-700" :aria-label="t('storage.clearSearch')" @click="filter = ''"><X class="size-3" /></button>
			</label>
			<span class="ml-auto pr-1 pl-3 text-[11px] whitespace-nowrap text-zinc-500 tabular-nums">
				{{ query ? t('storage.view.rowsMatching', { shown: body.length.toLocaleString(), total: total.toLocaleString() }) : t('storage.view.rowsColumns', { rows: total.toLocaleString(), columns }) }}
				<template v-if="capped"> · {{ t('storage.view.rowsCapped', { max: MAX_ROWS.toLocaleString() }) }}</template>
			</span>
		</div>
		<div class="min-h-0 flex-1 overflow-auto bg-white" data-selectable>
			<table class="min-w-full border-separate border-spacing-0 text-left font-mono text-[11px]">
				<thead class="sticky top-0 z-10">
					<tr>
						<th class="sticky left-0 z-10 w-px border-r border-b border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-right font-normal text-zinc-400">#</th>
						<th
							v-for="(cell, i) in head"
							:key="i"
							class="group max-w-80 cursor-pointer border-r border-b border-zinc-200 bg-zinc-50 px-2.5 py-1.5 font-medium whitespace-nowrap text-zinc-700 select-none last:border-r-0 hover:bg-zinc-100"
							:class="{ 'text-right': kinds[i] === 'number' }"
							:title="`${cell} · ${t(`storage.view.kinds.${kinds[i]}`)}`"
							:aria-sort="sort?.column === i ? (sort.down ? 'descending' : 'ascending') : 'none'"
							@click="sortBy(i)"
						>
							<span class="inline-flex max-w-full items-center gap-1" :class="{ 'flex-row-reverse': kinds[i] === 'number' }">
								<span class="truncate">{{ cell }}</span>
								<ArrowDown v-if="sort?.column === i && sort.down" class="size-3 shrink-0 text-zinc-900" />
								<ArrowUp v-else-if="sort?.column === i" class="size-3 shrink-0 text-zinc-900" />
								<ArrowUp v-else class="size-3 shrink-0 text-zinc-300 opacity-0 group-hover:opacity-100" />
							</span>
						</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="row in body" :key="row.n" class="bg-white even:bg-zinc-50 hover:bg-zinc-100">
						<td class="sticky left-0 border-r border-b border-zinc-100 bg-inherit px-2.5 py-1 text-right text-zinc-400 tabular-nums">{{ row.n }}</td>
						<td
							v-for="i in columns"
							:key="i"
							class="max-w-80 truncate border-r border-b border-zinc-100 px-2.5 py-1 whitespace-nowrap text-zinc-800 last:border-r-0"
							:class="{ 'text-right tabular-nums': kinds[i - 1] === 'number' }"
							:title="row.cells[i - 1]"
						>
							<template v-for="(part, p) in parts(row.cells[i - 1] ?? '')" :key="p"
								><mark v-if="part.hit" class="rounded-sm bg-amber-200/80 text-zinc-900">{{ part.text }}</mark
								><template v-else>{{ part.text }}</template></template
							>
						</td>
					</tr>
				</tbody>
			</table>
			<p v-if="query && !body.length" class="px-4 py-8 text-center text-xs text-zinc-400">{{ t('storage.noMatches') }}</p>
		</div>
	</div>
</template>
