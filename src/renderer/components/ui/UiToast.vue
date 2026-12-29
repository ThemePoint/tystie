<script setup lang="ts">
	import { Check, TriangleAlert } from 'lucide-vue-next';
	import { useToast } from '../../composables/useToast';

	const { toast } = useToast();
</script>

<template>
	<Teleport to="body">
		<div class="pointer-events-none fixed inset-x-0 bottom-12 z-[160] flex justify-center" aria-live="polite">
			<Transition enter-active-class="toast-enter" leave-active-class="transition duration-150 ease-in" leave-to-class="opacity-0 translate-y-1">
				<div v-if="toast" :key="toast.id" role="status" class="flex max-w-md items-center gap-2 rounded-full bg-zinc-900 py-1.5 pr-3.5 pl-2 text-xs font-medium text-zinc-50 shadow-lg">
					<span class="grid size-5 shrink-0 place-items-center rounded-full" :class="toast.kind === 'success' ? 'bg-emerald-500/20 text-emerald-400' : 'bg-rose-500/20 text-rose-400'">
						<Check v-if="toast.kind === 'success'" class="check size-3" :stroke-width="3" />
						<TriangleAlert v-else class="size-3" />
					</span>
					<span class="truncate">{{ toast.text }}</span>
				</div>
			</Transition>
		</div>
	</Teleport>
</template>

<style scoped>
	/* Rises in with a small overshoot; the tick draws itself. */
	.toast-enter {
		animation: toast-in 220ms cubic-bezier(0.2, 0.9, 0.3, 1.25);
	}
	@keyframes toast-in {
		from {
			opacity: 0;
			transform: translateY(8px) scale(0.96);
		}
	}
	.check :deep(path) {
		stroke-dasharray: 24;
		stroke-dashoffset: 24;
		animation: draw 260ms 90ms ease-out forwards;
	}
	@keyframes draw {
		to {
			stroke-dashoffset: 0;
		}
	}
</style>
