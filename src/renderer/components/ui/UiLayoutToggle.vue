<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { LayoutGrid, List } from 'lucide-vue-next';

	/** List or gallery, as two small icon buttons (for a view's bottom bar). */
	const model = defineModel<'list' | 'gallery'>({ required: true });
	const { t } = useI18n();
</script>

<template>
	<div class="flex rounded-md bg-zinc-100 p-0.5" role="radiogroup" :aria-label="t('layouts.label')">
		<button v-for="mode in ['list', 'gallery'] as const" :key="mode" type="button" role="radio" class="seg" :aria-checked="model === mode" :title="t(`layouts.${mode}`)" @click="model = mode">
			<component :is="mode === 'list' ? List : LayoutGrid" class="size-3.5" />
		</button>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.seg {
		@apply grid size-6 place-items-center rounded text-zinc-500 hover:text-zinc-900 aria-checked:bg-white aria-checked:text-zinc-900 aria-checked:shadow-xs;
	}
</style>
