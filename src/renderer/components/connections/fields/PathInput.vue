<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { FolderOpen } from 'lucide-vue-next';

	/** A file path that can be typed (also `~/…`) or picked; only the path is kept, main reads the file. */
	const model = defineModel<string>({ required: true });
	const props = defineProps<{ label: string; kind: 'certificate' | 'key' | 'sshKey'; placeholder?: string; disabled?: boolean; error?: string }>();
	const { t } = useI18n();

	async function browse(): Promise<void> {
		const path = await window.api.connections.pickFile(props.kind, model.value || undefined);
		if (path) model.value = path;
	}
</script>

<template>
	<div class="min-w-0">
		<span class="field-label">{{ label }}</span>
		<div class="flex gap-2">
			<input v-model="model" class="field-input min-w-0 flex-1 font-mono text-xs" spellcheck="false" autocomplete="off" :placeholder="placeholder" :disabled="disabled" :aria-invalid="!!error" data-selectable />
			<button type="button" class="btn-secondary shrink-0" :disabled="disabled" :title="t('connectionDialog.browse')" @click="browse"><FolderOpen class="size-4" /></button>
		</div>
		<p v-if="error" class="field-error">{{ error }}</p>
	</div>
</template>
