<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { WORKSPACE_NAME_MAX } from '../../../shared/workspaces';
	import UiDialog from '../ui/UiDialog.vue';
	import { useTabs } from '../../composables/useTabs';
	import { useWorkspaces } from '../../composables/useWorkspaces';
	import { cleanError } from '../query/useStatementRunner';

	/** "Save workspace …": the open tabs and the split view under a name. */
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const { tabs, sideKey } = useTabs();
	const { workspaces, saveWorkspace } = useWorkspaces();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const name = ref<string>('');
	const submitted = ref<boolean>(false);
	const saving = ref<boolean>(false);
	const error = ref<string>('');
	const replaces = computed(() => workspaces.value.some(w => w.name.toLowerCase() === name.value.trim().toLowerCase()));

	async function save(): Promise<void> {
		submitted.value = true;
		if (!name.value.trim() || saving.value) return;
		saving.value = true;
		error.value = '';
		try {
			await saveWorkspace(name.value);
			dialog.value?.close();
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			saving.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t('workspaces.saveTitle')" :close-label="t('workspaces.cancel')" width="max-w-md" @close="emit('close')">
		<form id="workspace-save-form" class="flex flex-col gap-3" @submit.prevent="save">
			<label class="block">
				<span class="field-label">{{ t('workspaces.name') }}</span>
				<input v-model="name" class="field-input" spellcheck="false" :maxlength="WORKSPACE_NAME_MAX" :placeholder="t('workspaces.namePlaceholder')" autofocus :aria-invalid="submitted && !name.trim()" />
				<p v-if="submitted && !name.trim()" class="field-error">{{ t('connectionDialog.required') }}</p>
			</label>
			<p class="text-xs text-zinc-500">
				{{ t('workspaces.contents', { n: tabs.length }, tabs.length) }}<template v-if="sideKey">, {{ t('workspaces.withSplit') }}</template>
			</p>
			<p v-if="replaces" class="text-xs text-amber-700">{{ t('workspaces.replaces') }}</p>
			<p v-if="error" class="field-error" data-selectable>{{ error }}</p>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('workspaces.cancel') }}</button>
			<button type="submit" form="workspace-save-form" class="btn-primary" :disabled="saving || !tabs.length">{{ t('workspaces.saveAction') }}</button>
		</template>
	</UiDialog>
</template>
