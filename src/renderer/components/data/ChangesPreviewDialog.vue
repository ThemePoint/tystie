<script setup lang="ts">
	import { copyToClipboard } from '../../composables/useClipboard';
	import { ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ClipboardCopy, TriangleAlert } from 'lucide-vue-next';
	import UiDialog from '../ui/UiDialog.vue';

	const props = defineProps<{ statements: string[]; production?: boolean; busy?: boolean }>();
	const emit = defineEmits<{ submit: []; close: [] }>();
	const { t } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const copy = (): Promise<boolean> => copyToClipboard(props.statements.join('\n'));
	defineExpose({ close: (): void => dialog.value?.close() });
</script>

<template>
	<UiDialog ref="dialog" :title="t('data.preview.title')" :close-label="t('data.preview.cancel')" width="max-w-3xl" @close="emit('close')">
		<p v-if="production" class="mb-3 flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700"> <TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('data.preview.production') }} </p>
		<p class="mb-2 text-xs text-zinc-500">{{ t('data.preview.hint', { n: statements.length }, statements.length) }}</p>
		<pre class="max-h-[50vh] overflow-auto rounded-lg border border-zinc-200 bg-zinc-50 p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-zinc-800" data-selectable>{{ statements.join('\n') }}</pre>
		<template #footer>
			<button type="button" class="btn-secondary mr-auto inline-flex items-center gap-1.5" @click="copy"><ClipboardCopy class="size-3.5" /> {{ t('data.preview.copy') }}</button>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('data.preview.cancel') }}</button>
			<button type="button" :class="production ? 'btn-danger' : 'btn-primary'" :disabled="busy" @click="emit('submit')">{{ t(busy ? 'data.edit.submitting' : 'data.preview.submit') }}</button>
		</template>
	</UiDialog>
</template>
