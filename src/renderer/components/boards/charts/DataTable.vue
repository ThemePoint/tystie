<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { columnKinds, formatNumber, parseNumber, type NumberFormat, type TableData } from '../../../../shared/boards';

	/** Rows as a compact table (also every chart's table view). Numbers align right; at most SHOWN rows are drawn. */
	const props = defineProps<{ data: TableData; format?: NumberFormat; locale: string }>();
	const { t } = useI18n();
	const SHOWN = 500;
	const kinds = computed(() => columnKinds(props.data));
	const rows = computed(() => props.data.rows.slice(0, SHOWN));
	const cell = (value: string | null, c: number): string => {
		if (value === null) return '∅';
		if (kinds.value[c] === 'number' && props.format) return formatNumber(parseNumber(value), props.format, props.locale);
		return value.length > 200 ? `${value.slice(0, 199)}…` : value;
	};
</script>

<template>
	<div class="h-full overflow-auto">
		<table class="w-full border-separate border-spacing-0 text-xs">
			<thead class="sticky top-0 z-10 bg-white">
				<tr>
					<th v-for="(column, c) in data.columns" :key="c" class="border-b border-zinc-200 px-2 py-1.5 font-medium whitespace-nowrap text-zinc-500" :class="kinds[c] === 'number' ? 'text-right' : 'text-left'">{{ column }}</th>
				</tr>
			</thead>
			<tbody>
				<tr v-for="(row, r) in rows" :key="r" class="hover:bg-zinc-50">
					<td
						v-for="(value, c) in row"
						:key="c"
						class="max-w-72 truncate border-b border-zinc-100 px-2 py-1 text-zinc-800"
						:class="[kinds[c] === 'number' ? 'text-right tabular-nums' : '', value === null ? 'text-zinc-400' : '']"
						:title="value ?? undefined"
						>{{ cell(value, c) }}</td
					>
				</tr>
			</tbody>
		</table>
		<p v-if="data.rows.length > SHOWN" class="px-2 py-1.5 text-[11px] text-zinc-400">{{ t('boards.widget.moreRows', { n: data.rows.length - SHOWN }) }}</p>
	</div>
</template>
