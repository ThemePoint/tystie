<script setup lang="ts">
	/** An on/off switch for settings that take effect as a whole (read-only, auto refresh). */
	const model = defineModel<boolean>({ required: true });
	defineProps<{ label?: string; disabled?: boolean }>();
</script>

<template>
	<button
		type="button"
		role="switch"
		:aria-checked="model"
		:aria-label="label"
		:disabled="disabled"
		class="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-400/50 disabled:opacity-40"
		:class="model ? 'bg-zinc-900' : 'bg-zinc-200 hover:bg-zinc-300'"
		@click.stop="model = !model"
	>
		<span class="size-4 rounded-full bg-white shadow-sm transition-transform" :class="model ? 'translate-x-[18px]' : 'translate-x-0.5'" />
	</button>
</template>
