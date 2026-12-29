<script setup lang="ts">
	import { Check, Minus } from 'lucide-vue-next';

	/** A checkbox drawn by us (the native one ignores the app's look); `indeterminate` for "some of them". */
	const model = defineModel<boolean>({ required: true });
	defineProps<{ indeterminate?: boolean; label?: string; disabled?: boolean }>();
</script>

<template>
	<button
		type="button"
		role="checkbox"
		:aria-checked="indeterminate ? 'mixed' : model"
		:aria-label="label"
		:disabled="disabled"
		class="grid size-4 shrink-0 place-items-center rounded-[5px] border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50 disabled:opacity-40"
		:class="model || indeterminate ? 'border-zinc-900 bg-zinc-900 text-white' : 'border-zinc-300 bg-white hover:border-zinc-400'"
		@click.stop="model = !model"
	>
		<Minus v-if="indeterminate" class="size-3" :stroke-width="3" />
		<Check v-else-if="model" class="size-3" :stroke-width="3" />
	</button>
</template>
