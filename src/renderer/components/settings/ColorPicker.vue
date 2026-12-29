<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { CATEGORY_COLORS, type CategoryColor } from '../../../shared/ipc';
	import { CATEGORY_BG } from '../../categoryColors';

	defineProps<{ modelValue: CategoryColor }>();
	defineEmits<{ 'update:modelValue': [color: CategoryColor] }>();
	const { t } = useI18n();
</script>

<template>
	<div class="flex items-center gap-1" role="radiogroup" :aria-label="t('settings.categories.color')">
		<button
			v-for="color in CATEGORY_COLORS"
			:key="color"
			type="button"
			role="radio"
			:aria-checked="modelValue === color"
			:title="t(`settings.categories.colors.${color}`)"
			class="grid size-5 place-items-center rounded-full"
			:class="modelValue === color ? 'ring-2 ring-zinc-300' : 'hover:ring-2 hover:ring-zinc-200'"
			@click="$emit('update:modelValue', color)"
		>
			<span class="size-3 rounded-full" :class="CATEGORY_BG[color]" />
		</button>
	</div>
</template>
