<script setup lang="ts">
	import './viewer.css';
	import { ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronDown, Minus, Plus } from 'lucide-vue-next';
	import { useContextMenu } from '../../../composables/useContextMenu';

	/**
	 * Zoom of the image and PDF views: −/+ step, the percentage can be typed (Enter or leaving the field
	 * applies it), the arrow offers fit and the usual sizes. `zoom` null means fitted, `scale` is the
	 * scale shown now (also when fitted).
	 */
	const props = defineProps<{ zoom: number | null; scale: number; min: number; max: number; fitLabel: string }>();
	const emit = defineEmits<{ 'update:zoom': [zoom: number | null]; step: [direction: 1 | -1] }>();
	const { t } = useI18n();
	const { showContextMenu } = useContextMenu();

	const PRESETS = [25, 50, 75, 100, 125, 150, 200, 300, 400];
	const shown = (): string => String(Math.round(props.scale * 100));
	const text = ref<string>(shown());
	const editing = ref<boolean>(false);
	watch(
		() => props.scale,
		() => {
			if (!editing.value) text.value = shown();
		},
	);

	function apply(): void {
		editing.value = false;
		const value = Number(text.value.replace(',', '.').replace(/[%\s]/g, ''));
		if (Number.isFinite(value) && value > 0) emit('update:zoom', Math.min(props.max, Math.max(props.min, value / 100)));
		text.value = shown();
	}
	function cancel(event: KeyboardEvent): void {
		editing.value = false;
		text.value = shown();
		(event.target as HTMLInputElement).blur();
	}

	async function presets(event: MouseEvent): Promise<void> {
		const id = await showContextMenu(event, [
			{ id: 'fit', label: props.fitLabel, checked: props.zoom === null },
			{ type: 'separator' },
			...PRESETS.filter(p => p / 100 >= props.min && p / 100 <= props.max).map(p => ({ id: String(p), label: `${p} %`, checked: props.zoom !== null && Math.round(props.zoom * 100) === p })),
		]);
		if (id === 'fit') emit('update:zoom', null);
		else if (id) emit('update:zoom', Number(id) / 100);
	}
</script>

<template>
	<div class="flex items-center gap-0.5">
		<button type="button" class="fv-tool" :class="{ on: zoom === null }" @click="emit('update:zoom', null)">{{ fitLabel }}</button>
		<button type="button" class="fv-tool-icon" :title="t('storage.view.zoomOut')" :aria-label="t('storage.view.zoomOut')" @click="emit('step', -1)"><Minus class="size-3.5" /></button>
		<div class="flex h-6 items-center rounded-md border border-zinc-200 bg-white focus-within:border-zinc-400">
			<input
				v-model="text"
				type="text"
				inputmode="decimal"
				class="w-9 bg-transparent pl-1.5 text-right font-mono text-[11px] text-zinc-700 tabular-nums outline-none"
				:aria-label="t('storage.view.zoomLevel')"
				@focus="((editing = true), ($event.target as HTMLInputElement).select())"
				@blur="apply"
				@keydown.enter.prevent="($event.target as HTMLInputElement).blur()"
				@keydown.esc.stop.prevent="cancel"
			/>
			<span class="pr-0.5 pl-0.5 text-[11px] text-zinc-400">%</span>
			<button
				type="button"
				class="grid h-full w-5 place-items-center rounded-r-md border-l border-zinc-100 text-zinc-400 hover:bg-zinc-50 hover:text-zinc-800"
				:title="t('storage.view.zoomPresets')"
				:aria-label="t('storage.view.zoomPresets')"
				@click="presets"
				><ChevronDown class="size-3"
			/></button>
		</div>
		<button type="button" class="fv-tool-icon" :title="t('storage.view.zoomIn')" :aria-label="t('storage.view.zoomIn')" @click="emit('step', 1)"><Plus class="size-3.5" /></button>
	</div>
</template>
