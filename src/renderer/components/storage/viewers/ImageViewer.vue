<script setup lang="ts">
	import './viewer.css';
	import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Minus, Plus } from 'lucide-vue-next';

	/**
	 * An image, fitted into the tab or zoomed: buttons, ⌘/Ctrl + scroll wheel or pinch, a double click
	 * switches between fit and 100 %. Transparency shows on a checkerboard.
	 */
	const props = defineProps<{ src: string; name: string }>();
	const emit = defineEmits<{ info: [facts: Record<string, string>] }>();
	const { t } = useI18n();

	const STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12, 16];
	/** null: fitted into the tab. */
	const zoom = ref<number | null>(null);
	const natural = ref<{ width: number; height: number } | null>(null);
	const host = ref<HTMLElement | null>(null);
	const failed = ref<boolean>(false);

	/** The scale the fitted image has now (never above 100 %). */
	const box = ref<{ width: number; height: number }>({ width: 0, height: 0 });
	const observer = new ResizeObserver(([entry]) => (box.value = { width: entry.contentRect.width, height: entry.contentRect.height }));
	onMounted(() => host.value && observer.observe(host.value));
	onBeforeUnmount(() => observer.disconnect());
	function fitScale(): number {
		if (!box.value.width || !natural.value?.width) return 1;
		return Math.max(0.01, Math.min(1, (box.value.width - 48) / natural.value.width, (box.value.height - 48) / natural.value.height));
	}
	const scale = computed(() => zoom.value ?? fitScale());
	const percent = computed(() => `${Math.round(scale.value * 100)} %`);

	function step(direction: 1 | -1): void {
		const now = zoom.value ?? fitScale();
		const next = direction > 0 ? STEPS.find(s => s > now + 0.001) : [...STEPS].reverse().find(s => s < now - 0.001);
		zoom.value = next ?? now;
	}
	function wheel(event: WheelEvent): void {
		// Plain scrolling moves the image, with ⌘/Ctrl (and a trackpad pinch) it zooms.
		if (!event.ctrlKey && !event.metaKey) return;
		event.preventDefault();
		const now = zoom.value ?? fitScale();
		zoom.value = Math.min(16, Math.max(0.05, now * Math.exp(-event.deltaY / 300)));
	}
	const toggle = (): void => void (zoom.value = zoom.value === null ? 1 : null);

	function loaded(event: Event): void {
		const img = event.target as HTMLImageElement;
		natural.value = { width: img.naturalWidth, height: img.naturalHeight };
		if (img.naturalWidth) emit('info', { dimensions: `${img.naturalWidth} × ${img.naturalHeight} px` });
	}
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<div class="fv-toolbar">
			<button type="button" class="fv-tool" :class="{ on: zoom === null }" @click="zoom = null">{{ t('storage.view.fit') }}</button>
			<button type="button" class="fv-tool" :class="{ on: zoom === 1 }" @click="zoom = 1">100 %</button>
			<span class="mx-1 h-4 w-px bg-zinc-200" />
			<button type="button" class="fv-tool-icon" :title="t('storage.view.zoomOut')" :aria-label="t('storage.view.zoomOut')" @click="step(-1)"><Minus class="size-3.5" /></button>
			<span class="w-12 text-center font-mono text-[11px] text-zinc-500 tabular-nums">{{ percent }}</span>
			<button type="button" class="fv-tool-icon" :title="t('storage.view.zoomIn')" :aria-label="t('storage.view.zoomIn')" @click="step(1)"><Plus class="size-3.5" /></button>
		</div>
		<div ref="host" class="checker min-h-0 flex-1 overflow-auto" @wheel="wheel">
			<p v-if="failed" class="p-6 text-xs text-zinc-500">{{ t('storage.view.cannotShow') }}</p>
			<div v-else class="grid min-h-full min-w-full place-items-center p-6" :style="natural ? { width: zoom !== null ? `${natural.width * scale + 48}px` : undefined } : undefined">
				<img
					:src="props.src"
					:alt="props.name"
					class="max-w-none shadow-sm"
					:style="natural ? { width: `${natural.width * scale}px`, height: `${natural.height * scale}px`, imageRendering: scale > 2 ? 'pixelated' : 'auto' } : { maxWidth: '100%' }"
					draggable="false"
					@load="loaded"
					@error="failed = true"
					@dblclick="toggle"
				/>
			</div>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../../style.css';

	.checker {
		background: repeating-conic-gradient(var(--color-zinc-100) 0 25%, var(--color-white) 0 50%) 0 0 / 16px 16px;
	}
</style>
