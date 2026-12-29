<script setup lang="ts">
	import { computed } from 'vue';
	import { ENVIRONMENT_BADGE } from '../../categoryColors';
	import { environmentById, environmentName, environmentShort } from '../../composables/useEnvironments';

	/** `environment`: an environment's id (unknown ones show nothing). `short`: the compact label for the tree. */
	const props = defineProps<{ environment: string; short?: boolean }>();
	const def = computed(() => environmentById(props.environment));
</script>

<template>
	<span v-if="def" class="inline-flex h-4 shrink-0 items-center rounded px-1 text-[10px] leading-none font-medium" :class="ENVIRONMENT_BADGE[def.color]" :title="short ? environmentName(def) : undefined">{{
		short ? environmentShort(def) : environmentName(def)
	}}</span>
</template>
