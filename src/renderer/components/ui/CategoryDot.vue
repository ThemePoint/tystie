<script setup lang="ts">
	import type { CategoryColor } from '../../../shared/ipc';
	import { CATEGORY_BG } from '../../categoryColors';

	defineProps<{ color?: CategoryColor }>();
</script>

<template>
	<span class="size-2 shrink-0 rounded-full" :class="color ? CATEGORY_BG[color] : 'border border-zinc-300'" />
</template>
