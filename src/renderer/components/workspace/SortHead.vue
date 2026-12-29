<script setup lang="ts">
	import { ArrowDown, ArrowUp } from 'lucide-vue-next';

	/** A column header of the connection page's lists; the sorted one is marked with its direction. */
	defineProps<{ label: string; active: boolean; dir?: 'asc' | 'desc'; right?: boolean; title?: string }>();
	defineEmits<{ sort: [] }>();
</script>

<template>
	<button type="button" class="flex min-w-0 items-center gap-1 hover:text-zinc-900" :class="[right ? 'justify-end text-right' : 'text-left', { 'text-zinc-900': active }]" :title="title" @click="$emit('sort')">
		<template v-if="right && active"><ArrowUp v-if="dir === 'asc'" class="size-3 shrink-0" /><ArrowDown v-else class="size-3 shrink-0" /></template>
		<span class="truncate">{{ label }}</span>
		<template v-if="!right && active"><ArrowUp v-if="dir === 'asc'" class="size-3 shrink-0" /><ArrowDown v-else class="size-3 shrink-0" /></template>
	</button>
</template>
