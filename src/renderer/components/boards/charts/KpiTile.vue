<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowDownRight, ArrowRight, ArrowUpRight } from 'lucide-vue-next';
	import { formatNumber, type KpiData, type NumberFormat } from '../../../../shared/boards';

	/**
	 * One number, compact from 10,000 up, with an optional comparison: the change in per cent and the
	 * value compared with. Whether up is good is not known, so the change is told by arrow and sign
	 * in text colours, never by a status colour.
	 */
	const props = defineProps<{ data: KpiData; format?: NumberFormat; locale: string; compareLabel?: string }>();
	const { t } = useI18n();

	const value = computed(() => formatNumber(props.data.value, props.format, props.locale, true));
	const full = computed(() => formatNumber(props.data.value, props.format, props.locale));
	const change = computed(() => {
		const { value: v, compare: c } = props.data;
		if (v === null || c === null) return null;
		const ratio = c === 0 ? null : (v - c) / Math.abs(c);
		return {
			direction: v > c ? 'up' : v < c ? 'down' : 'flat',
			text: ratio === null ? '' : new Intl.NumberFormat(props.locale, { style: 'percent', maximumFractionDigits: 1, signDisplay: 'exceptZero' }).format(ratio),
			against: formatNumber(c, props.format, props.locale, true),
		};
	});
</script>

<template>
	<div class="flex h-full flex-col justify-center gap-1">
		<p class="truncate text-[28px] leading-tight font-semibold text-zinc-900" :title="full">{{ value }}</p>
		<p v-if="change" class="flex items-center gap-1 text-xs text-zinc-500">
			<ArrowUpRight v-if="change.direction === 'up'" class="size-3.5 shrink-0 text-zinc-700" />
			<ArrowDownRight v-else-if="change.direction === 'down'" class="size-3.5 shrink-0 text-zinc-700" />
			<ArrowRight v-else class="size-3.5 shrink-0 text-zinc-400" />
			<span v-if="change.text" class="font-medium text-zinc-700 tabular-nums">{{ change.text }}</span>
			<span class="truncate">{{ t('boards.widget.vs', { value: change.against }) }}</span>
		</p>
	</div>
</template>
