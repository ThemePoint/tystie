<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import UiDialog from '../ui/UiDialog.vue';
	import { useExplorer } from '../../composables/useExplorer';

	const props = defineProps<{ connectionId: string; editId: string | null; draft?: { name: string; sql: string } }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const { virtualViews, saveVirtualView, selectVirtualView } = useExplorer();

	const existing = computed(() => (props.editId ? virtualViews.value.find(v => v.id === props.editId) : undefined));
	const name = ref<string>(existing.value?.name ?? props.draft?.name ?? '');
	const sql = ref<string>(existing.value?.sql ?? props.draft?.sql ?? '');
	const submitted = ref<boolean>(false);
	const saving = ref<boolean>(false);
	const error = ref<string>('');

	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	async function save(): Promise<void> {
		submitted.value = true;
		if (!name.value.trim() || !sql.value.trim()) return;
		saving.value = true;
		error.value = '';
		try {
			const view = await saveVirtualView({ id: props.editId ?? undefined, connectionId: props.connectionId, name: name.value.trim(), sql: sql.value.trim() });
			if (view) selectVirtualView(view);
			dialog.value?.close();
		} catch (err) {
			error.value = (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
		} finally {
			saving.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t(editId ? 'virtualView.editTitle' : 'virtualView.newTitle')" :close-label="t('virtualView.cancel')" width="max-w-2xl" @close="emit('close')">
		<form id="virtual-view-form" class="flex flex-col gap-4" @submit.prevent="save">
			<label class="block">
				<span class="field-label">{{ t('virtualView.name') }}</span>
				<input v-model="name" class="field-input" spellcheck="false" maxlength="100" autofocus :aria-invalid="submitted && !name.trim()" />
				<p v-if="submitted && !name.trim()" class="field-error">{{ t('connectionDialog.required') }}</p>
			</label>
			<label class="block">
				<span class="field-label">{{ t('virtualView.sql') }}</span>
				<textarea v-model="sql" class="field-input h-56 resize-y py-2 font-mono text-xs leading-5" spellcheck="false" :aria-invalid="submitted && !sql.trim()" @keydown.meta.enter.prevent="save" @keydown.ctrl.enter.prevent="save" />
				<p v-if="submitted && !sql.trim()" class="field-error">{{ t('connectionDialog.required') }}</p>
			</label>
			<p v-if="error" class="field-error">{{ error }}</p>
		</form>
		<template #footer>
			<span class="ml-auto" />
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('virtualView.cancel') }}</button>
			<button type="submit" form="virtual-view-form" class="btn-primary" :disabled="saving">{{ t('virtualView.save') }}</button>
		</template>
	</UiDialog>
</template>
