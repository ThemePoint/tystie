<script setup lang="ts">
	import { computed } from 'vue';
	import { Database } from 'lucide-vue-next';
	import { getPlatform, type PlatformId } from '../../../shared/platforms';

	const props = defineProps<{ engine: PlatformId }>();
	const platform = computed(() => getPlatform(props.engine));
</script>

<template>
	<span class="engine-mark grid size-4 shrink-0 place-items-center" :title="platform.label" :style="{ '--brand': platform.icon.hex }">
		<svg v-if="platform.icon.path" viewBox="0 0 24 24" class="size-4" fill="var(--brand-shown)" aria-hidden="true"><path :d="platform.icon.path" /></svg>
		<!-- No brand logo available: generic database icon in the platform's colour. -->
		<Database v-else class="size-4" :style="{ color: 'var(--brand-shown)' }" />
	</span>
</template>
