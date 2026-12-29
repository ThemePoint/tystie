<script setup lang="ts">
	import { nextTick, ref, watch, type CSSProperties } from 'vue';
	import { useTooltip } from '../../composables/useTooltip';

	const { tip } = useTooltip();
	const el = ref<HTMLElement | null>(null);
	const style = ref<CSSProperties>({ visibility: 'hidden' });

	const GAP = 6;
	const MARGIN = 6;

	// Above the anchor, centred; below when there is no room above; always inside the window.
	watch(
		tip,
		async value => {
			style.value = { visibility: 'hidden' };
			if (!value) return;
			await nextTick();
			const box = el.value?.getBoundingClientRect();
			if (!box) return;
			const { anchor } = value;
			const above = anchor.top - GAP - box.height;
			const top = above >= MARGIN ? above : anchor.bottom + GAP;
			const left = Math.max(MARGIN, Math.min(anchor.left + anchor.width / 2 - box.width / 2, window.innerWidth - box.width - MARGIN));
			style.value = { top: `${top}px`, left: `${left}px` };
		},
		{ flush: 'post' },
	);
</script>

<template>
	<Teleport to="body">
		<div v-if="tip" ref="el" role="tooltip" class="tooltip pointer-events-none fixed z-[150] max-w-xs rounded-md bg-zinc-900 px-2 py-1 text-xs leading-snug font-medium break-words whitespace-pre-line text-zinc-50 shadow-lg" :style="style">
			{{ tip.text }}
		</div>
	</Teleport>
</template>

<style scoped>
	.tooltip {
		animation: tooltip-in 90ms ease-out;
	}
	@keyframes tooltip-in {
		from {
			opacity: 0;
			transform: translateY(2px);
		}
	}
</style>
