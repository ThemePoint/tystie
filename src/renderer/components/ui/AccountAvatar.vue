<script setup lang="ts">
	import { computed } from 'vue';
	import type { Account } from '../../../shared/ipc';

	const props = defineProps<{ account: Account; size?: 'sm' | 'lg' }>();

	const initial = computed(() => [...props.account.name.trim()][0]?.toUpperCase() ?? '?');
</script>

<template>
	<span class="grid shrink-0 place-items-center rounded-full bg-accent-solid font-semibold text-on-accent" :class="size === 'lg' ? 'size-12 text-lg' : 'size-8 text-xs'">{{ initial }}</span>
</template>
