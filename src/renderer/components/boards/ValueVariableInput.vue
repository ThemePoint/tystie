<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { rangeParts, variableValueProblem, type BoardVariable } from '../../../shared/boards';
	import UiSelect from '../ui/UiSelect.vue';
	import UiDateTimeInput from '../ui/UiDateTimeInput.vue';

	/**
	 * A value variable in a View's toolbar: text and numbers apply on Enter or when the field is left,
	 * dates when picked, a selection at once. A value that does not fit (a number that is none) stays
	 * in the field, marked, and is not applied.
	 */
	const props = defineProps<{ variable: BoardVariable; value: string }>();
	const emit = defineEmits<{ change: [value: string] }>();
	const { t } = useI18n();

	const label = computed(() => props.variable.label || props.variable.name);
	const draft = ref<string>(props.value);
	const from = ref<string>(rangeParts(props.value)[0]);
	const to = ref<string>(rangeParts(props.value)[1]);
	watch(
		() => props.value,
		value => {
			draft.value = value;
			[from.value, to.value] = rangeParts(value);
		},
	);
	const invalid = computed(() => !!variableValueProblem(props.variable, props.variable.type === 'dateRange' ? `${from.value}/${to.value}` : draft.value));

	function commit(): void {
		const next = props.variable.type === 'dateRange' ? (from.value || to.value ? `${from.value.trim()}/${to.value.trim()}` : '') : draft.value.trim();
		if (invalid.value || next === props.value) return;
		emit('change', next);
	}
	function revert(): void {
		draft.value = props.value;
		[from.value, to.value] = rangeParts(props.value);
	}
	const choices = computed(() => (props.variable.choices ?? []).map(c => ({ value: c, label: c })));
</script>

<template>
	<div class="flex shrink-0 items-center gap-1.5" :title="variable.name">
		<span class="text-[11px] whitespace-nowrap text-zinc-400">{{ label }}</span>
		<UiSelect v-if="variable.type === 'select'" :model-value="value" :options="choices" :label="label" variant="quiet" @update:model-value="v => emit('change', v)" />
		<span v-else-if="variable.type === 'date'" class="w-32"><UiDateTimeInput v-model="draft" mode="date" :invalid="invalid" @commit="commit" @cancel="revert" /></span>
		<span v-else-if="variable.type === 'dateRange'" class="flex items-center gap-1">
			<span class="w-32"><UiDateTimeInput v-model="from" mode="date" :invalid="invalid" :placeholder="t('params.variables.from')" @commit="commit" @cancel="revert" /></span>
			<span class="text-zinc-300">–</span>
			<span class="w-32"><UiDateTimeInput v-model="to" mode="date" :invalid="invalid" :placeholder="t('params.variables.to')" @commit="commit" @cancel="revert" /></span>
		</span>
		<input
			v-else
			v-model="draft"
			spellcheck="false"
			class="h-7 rounded-md border bg-white px-2 text-xs text-zinc-900 outline-none placeholder:text-zinc-300 focus:border-zinc-500"
			:class="[invalid ? 'border-rose-400 focus:border-rose-400' : 'border-zinc-200', variable.type === 'number' ? 'w-20 font-mono tabular-nums' : 'w-32']"
			:inputmode="variable.type === 'number' ? 'decimal' : undefined"
			:placeholder="t('params.variables.empty')"
			:aria-invalid="invalid"
			@keydown.enter.prevent="commit"
			@keydown.esc.prevent="revert"
			@blur="commit"
		/>
	</div>
</template>
