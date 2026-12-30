<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Copy } from 'lucide-vue-next';
	import { parseVector, shortNumber, vectorDims, vectorJson, vectorStats } from '../../../shared/vectors';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { formatCount } from '../../format';

	/** A vector below its field in the record panel: dimensions, length, range and the values themselves. */
	const props = defineProps<{ value: string }>();
	const { t } = useI18n();

	const SHOWN = 48;
	const vector = computed(() => parseVector(props.value));
	const stats = computed(() => (vector.value ? vectorStats(vector.value) : null));
	const all = ref<boolean>(false);
	watch(
		() => props.value,
		() => (all.value = false),
	);
	/** Index and value pairs: dense ones from 0, sparse ones with pgvector's 1-based indices. */
	const items = computed<[string, string][]>(() => {
		const v = vector.value;
		if (!v) return [];
		const list: [number, number][] = v.kind === 'dense' ? v.values.map((x, i) => [i, x]) : v.entries;
		return list.slice(0, all.value ? undefined : SHOWN).map(([i, x]) => [String(i), shortNumber(x)]);
	});
	const count = computed(() => (vector.value ? (vector.value.kind === 'dense' ? vector.value.values.length : vector.value.entries.length) : 0));
</script>

<template>
	<div v-if="vector && stats" class="mt-1.5 rounded-md border border-zinc-200 bg-zinc-50/60 px-2.5 py-2">
		<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] whitespace-nowrap text-zinc-500">
			<span class="font-medium text-zinc-700">{{ t('vector.value.dims', { n: formatCount(vectorDims(vector)) }) }}</span>
			<span v-if="vector.kind === 'sparse'">{{ t('vector.value.sparse', { set: formatCount(vector.entries.length), n: formatCount(vector.dims) }) }}</span>
			<span class="tabular-nums">{{ t('vector.value.norm') }} {{ shortNumber(stats.norm) }}</span>
			<span class="tabular-nums">{{ t('vector.value.min') }} {{ shortNumber(stats.min) }}</span>
			<span class="tabular-nums">{{ t('vector.value.max') }} {{ shortNumber(stats.max) }}</span>
			<button type="button" class="-mr-1 ml-auto flex items-center gap-1 rounded px-1.5 py-0.5 text-zinc-500 hover:bg-zinc-200/60 hover:text-zinc-900" @click="copyToClipboard(vectorJson(vector))">
				<Copy class="size-3" />
				{{ t('vector.value.copyJson') }}
			</button>
		</div>
		<div class="mt-2 grid grid-cols-[repeat(auto-fill,minmax(5.5rem,1fr))] gap-x-2 gap-y-0.5 font-mono text-[11px] tabular-nums">
			<span v-for="[i, x] in items" :key="i" class="flex justify-between gap-1">
				<span class="text-zinc-300">{{ i }}</span>
				<span :class="x.startsWith('-') ? 'text-zinc-500' : 'text-zinc-800'">{{ x }}</span>
			</span>
		</div>
		<button v-if="count > SHOWN" type="button" class="mt-1.5 text-[11px] text-zinc-500 hover:text-zinc-900" @click="all = !all">
			{{ all ? t('vector.value.showLess') : t('vector.value.showAll', { n: formatCount(count) }) }}
		</button>
	</div>
</template>
