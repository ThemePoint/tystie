<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { FolderOpen } from 'lucide-vue-next';
	import { isFilePlatform } from '../../../../shared/platforms';
	import { useConnectionForm } from '../formContext';

	const { t } = useI18n();
	const { form, platform, shown } = useConnectionForm();

	async function browse(): Promise<void> {
		const path = await window.api.connections.pickDatabaseFile(form.engine);
		if (!path) return;
		form.filePath = path;
		// Suggest the file name (without the platform's extension) as connection name.
		if (form.name.trim()) return;
		const file = path.split(/[\\/]/).pop() ?? '';
		const extensions = isFilePlatform(platform.value) ? platform.value.fileExtensions : [];
		const ext = extensions.find(e => file.toLowerCase().endsWith(`.${e}`));
		form.name = ext ? file.slice(0, -(ext.length + 1)) : file;
	}
</script>

<template>
	<div>
		<span class="field-label">{{ t('connectionDialog.file') }}</span>
		<div class="flex gap-2">
			<input :value="form.filePath" readonly class="field-input min-w-0 flex-1 truncate" :placeholder="t('connectionDialog.filePlaceholder')" :aria-invalid="!!shown('filePath')" data-selectable @click="browse" />
			<button type="button" class="btn-secondary shrink-0" @click="browse"><FolderOpen class="size-4" /> {{ t('connectionDialog.browse') }}</button>
		</div>
		<p v-if="shown('filePath')" class="field-error">{{ shown('filePath') }}</p>
	</div>
</template>
