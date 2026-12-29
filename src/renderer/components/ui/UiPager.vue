<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronLeft, ChevronRight } from 'lucide-vue-next';

	/** `1–200 of 359` with previous / next: for lists that load a page at a time. `total` may be a lower bound (`atLeast`). */
	const props = defineProps<{ offset: number; shown: number; pageSize: number; total: number | null; atLeast?: boolean; loading?: boolean }>();
	const emit = defineEmits<{ go: [offset: number] }>();
	const { t, locale } = useI18n();

	const n = (value: number): string => value.toLocaleString(locale.value);
	const range = computed(() => (props.shown ? `${n(props.offset + 1)}–${n(props.offset + props.shown)}` : '0'));
	const hasNext = computed(() => (props.total === null ? props.shown >= props.pageSize : props.offset + props.shown < props.total));
</script>

<template>
	<div class="flex items-center gap-1 text-[11px] text-zinc-500">
		<span class="mr-1 tabular-nums">{{ total === null ? range : t(atLeast ? 'pager.ofAtLeast' : 'pager.of', { range, total: n(total) }) }}</span>
		<button
			type="button"
			class="grid size-6 place-items-center rounded text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-30 disabled:hover:bg-transparent"
			:disabled="offset === 0 || loading"
			:title="t('pager.previous')"
			@click="emit('go', Math.max(0, offset - pageSize))"
		>
			<ChevronLeft class="size-3.5" />
		</button>
		<button
			type="button"
			class="grid size-6 place-items-center rounded text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-30 disabled:hover:bg-transparent"
			:disabled="!hasNext || loading"
			:title="t('pager.next')"
			@click="emit('go', offset + pageSize)"
		>
			<ChevronRight class="size-3.5" />
		</button>
	</div>
</template>
