<script setup lang="ts">
	/** Names the series (two or more): a short key in the series colour beside each name, text in text colours. */
	defineProps<{ items: { key: string; name: string; color: string }[]; mark: 'line' | 'rect' }>();
</script>

<template>
	<ul class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-600">
		<li v-for="item in items" :key="item.key" class="flex min-w-0 items-center gap-1.5">
			<span v-if="mark === 'line'" class="h-0.5 w-3 shrink-0 rounded-full" :style="{ background: item.color }" />
			<span v-else class="size-2 shrink-0 rounded-sm" :style="{ background: item.color }" />
			<span class="max-w-40 truncate">{{ item.name }}</span>
		</li>
	</ul>
</template>
