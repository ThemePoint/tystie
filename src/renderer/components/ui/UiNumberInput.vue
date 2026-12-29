<script setup lang="ts">
	import { computed, nextTick, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronDown, ChevronUp } from 'lucide-vue-next';
	import { numberProblem, stepNumber, type NumberSpec } from '../data/cellEditors';

	/** Number field checked against its column type (integer range, decimal places); ↑/↓ step, big ids stay exact. */
	const model = defineModel<string>({ required: true });
	const props = defineProps<{ spec: NumberSpec; variant?: 'field' | 'cell'; placeholder?: string; selectAll?: boolean }>();
	/** `commit` only fires for a valid value; other keys (Enter, Tab, Escape) go to the owner via `keydown`. */
	const emit = defineEmits<{ commit: []; cancel: []; keydown: [event: KeyboardEvent] }>();
	const { t } = useI18n();
	const input = ref<HTMLInputElement | null>(null);

	const problem = computed(() => numberProblem(props.spec, model.value));
	const message = computed(() => (problem.value ? t(problem.value.key, problem.value.params ?? {}) : ''));
	const bubbleStyle = computed(() => {
		void model.value;
		const box = input.value?.getBoundingClientRect();
		return box ? { left: `${box.left}px`, top: `${box.bottom + 4}px` } : {};
	});
	const step = (by: 1 | -1): void => void (model.value = stepNumber(props.spec, model.value, by));

	function onKeydown(event: KeyboardEvent): void {
		if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
			event.preventDefault();
			event.stopPropagation();
			step(event.key === 'ArrowUp' ? 1 : -1);
			return;
		}
		// An invalid value keeps the field open.
		if ((event.key === 'Enter' || event.key === 'Tab') && problem.value) {
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		emit('keydown', event);
	}
	onMounted(async () => {
		if (props.variant !== 'cell') return;
		await nextTick();
		input.value?.focus();
		if (props.selectAll !== false) input.value?.select();
	});
	defineExpose({ valid: (): boolean => !problem.value, focus: (): void => input.value?.focus() });
</script>

<template>
	<div :class="variant === 'cell' ? 'absolute inset-0 z-10' : 'relative w-full'">
		<input
			ref="input"
			v-model="model"
			inputmode="decimal"
			spellcheck="false"
			:placeholder="placeholder"
			:aria-invalid="!!problem"
			:title="message || undefined"
			class="w-full bg-white font-mono text-xs text-zinc-900 tabular-nums placeholder:text-zinc-300"
			:class="
				variant === 'cell'
					? // Left-aligned like the other cell editors: an empty cell's cursor starts where typing does.
						'h-full rounded-[5px] px-3 selection:bg-zinc-200 outline-[1.5px] -outline-offset-[1.5px] ' + (problem ? 'outline-rose-500' : 'outline-zinc-800')
					: 'h-8 rounded-md border pr-7 pl-2.5 text-right outline-none placeholder:text-left focus:ring-2 ' + (problem ? 'border-rose-400 focus:ring-rose-500/15' : 'border-zinc-200 focus:border-zinc-500 focus:ring-zinc-900/[0.06]')
			"
			@keydown="onKeydown"
			@blur="problem ? emit('cancel') : emit('commit')"
		/>
		<!-- Stepper only in forms: in a grid cell it is too cramped; ↑/↓ step there. -->
		<span v-if="variant !== 'cell'" class="absolute top-1/2 right-1 flex -translate-y-1/2 flex-col">
			<button type="button" tabindex="-1" class="grid h-3 w-5 place-items-center text-zinc-400 hover:text-zinc-800" :title="t('data.number.up')" @mousedown.prevent @click="step(1)"><ChevronUp class="size-3" /></button>
			<button type="button" tabindex="-1" class="grid h-3 w-5 place-items-center text-zinc-400 hover:text-zinc-800" :title="t('data.number.down')" @mousedown.prevent @click="step(-1)"><ChevronDown class="size-3" /></button>
		</span>
		<p v-if="message && variant !== 'cell'" class="mt-1 text-[11px] text-rose-600">{{ message }}</p>
		<!-- In a cell the hint floats below it; cells clip their content. -->
		<Teleport v-else-if="message" to="body">
			<p class="fixed z-[120] rounded-md bg-danger px-2 py-1 text-[11px] whitespace-nowrap text-on-accent shadow" :style="bubbleStyle">{{ message }}</p>
		</Teleport>
	</div>
</template>
