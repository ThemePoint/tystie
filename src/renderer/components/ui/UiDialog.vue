<script setup lang="ts">
	import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
	import { X } from 'lucide-vue-next';

	/**
	 * `alert`: a short question — title and text on one surface, actions below, no header bar or ✕.
	 * `bare`: only the panel; the slot draws its own header, body and footer (editors with panes).
	 */
	defineProps<{ title: string; closeLabel: string; width?: string; alert?: boolean; bare?: boolean }>();
	const emit = defineEmits<{ close: [] }>();

	const panel = ref<HTMLElement | null>(null);
	/** Turned off to play the closing animation; `close` is emitted once it has finished. */
	const visible = ref<boolean>(true);
	const close = (): void => {
		visible.value = false;
	};
	defineExpose({ close });
	// Focus goes back where it came from when the dialog closes.
	const previouslyFocused = document.activeElement as HTMLElement | null;

	const focusable = (): HTMLElement[] => Array.from(panel.value?.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])') ?? []).filter(el => el.offsetParent !== null);

	// Escape closes; Tab cycles inside the dialog. stopPropagation keeps Escape from also closing views behind it.
	function onKeydown(event: KeyboardEvent): void {
		if (event.key === 'Escape') {
			event.stopPropagation();
			close();
			return;
		}
		if (event.key !== 'Tab') return;
		const items = focusable();
		if (items.length === 0) return;
		const first = items[0];
		const last = items[items.length - 1];
		if (event.shiftKey && document.activeElement === first) {
			event.preventDefault();
			last.focus();
		} else if (!event.shiftKey && document.activeElement === last) {
			event.preventDefault();
			first.focus();
		}
	}

	onMounted(async () => {
		await nextTick();
		(panel.value?.querySelector<HTMLElement>('[autofocus]') ?? focusable()[0])?.focus();
	});
	onBeforeUnmount(() => previouslyFocused?.focus());
</script>

<template>
	<Teleport to="body">
		<Transition name="dialog" appear @after-leave="emit('close')">
			<div v-if="visible" class="fixed inset-0 z-50 grid place-items-center bg-scrim p-6 text-[13px] text-zinc-900" @pointerdown.self="close" @keydown="onKeydown">
				<div
					ref="panel"
					:role="alert ? 'alertdialog' : 'dialog'"
					aria-modal="true"
					:aria-label="title"
					class="dialog-panel flex max-h-full w-full flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-xl"
					:class="width ?? 'max-w-xl'"
				>
					<slot v-if="bare" />
					<template v-else-if="alert">
						<div class="px-5 pt-5 pb-4">
							<h2 class="text-[15px] font-medium">{{ title }}</h2>
							<div class="mt-1.5 leading-relaxed text-zinc-500"><slot /></div>
						</div>
						<footer v-if="$slots.footer" class="flex items-center justify-end gap-2 px-5 pb-5">
							<slot name="footer" />
						</footer>
					</template>
					<template v-else>
						<header class="flex items-center justify-between gap-4 border-b border-zinc-100 px-5 py-4">
							<h2 class="text-base font-semibold tracking-tight">{{ title }}</h2>
							<button type="button" :title="closeLabel" class="grid size-7 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" @click="close">
								<X class="size-4" />
							</button>
						</header>
						<div class="min-h-0 flex-1 overflow-y-auto px-5 py-5">
							<slot />
						</div>
						<footer v-if="$slots.footer" class="flex items-center justify-end gap-2 border-t border-zinc-100 bg-zinc-50/60 px-5 py-3">
							<slot name="footer" />
						</footer>
					</template>
				</div>
			</div>
		</Transition>
	</Teleport>
</template>

<style>
	/* Backdrop fades, the panel fades and rises slightly. The root carries the longest duration, Vue times the transition by it. */
	.dialog-enter-active,
	.dialog-enter-active .dialog-panel {
		transition:
			opacity 180ms ease-out,
			transform 180ms cubic-bezier(0.16, 1, 0.3, 1);
	}
	.dialog-leave-active,
	.dialog-leave-active .dialog-panel {
		transition:
			opacity 120ms ease-in,
			transform 120ms ease-in;
	}
	.dialog-leave-active {
		pointer-events: none;
	}
	.dialog-enter-from,
	.dialog-leave-to {
		opacity: 0;
	}
	.dialog-enter-from .dialog-panel,
	.dialog-leave-to .dialog-panel {
		opacity: 0;
		transform: translateY(8px) scale(0.98);
	}
	@media (prefers-reduced-motion: reduce) {
		.dialog-enter-from .dialog-panel,
		.dialog-leave-to .dialog-panel {
			transform: none;
		}
	}
</style>
