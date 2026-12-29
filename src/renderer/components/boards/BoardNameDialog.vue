<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { BOARD_NAME_MAX } from '../../../shared/boards';
	import UiDialog from '../ui/UiDialog.vue';
	import { useBoards } from '../../composables/useBoards';

	/**
	 * Name of a View (board): a new one, a rename, or a copy. A new View made from a connection's menu
	 * opens with the widget editor for that connection.
	 */
	const props = defineProps<{ mode: 'new' | 'rename' | 'duplicate'; boardId?: string; connectionId?: string }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const boards = useBoards();

	const existing = computed(() => (props.boardId ? boards.boards.value.find(b => b.id === props.boardId) : undefined));
	const initial = (): string => {
		if (props.mode === 'rename') return existing.value?.name ?? '';
		if (props.mode === 'duplicate') return boards.freeName(t('boards.nameDialog.copyName', { name: existing.value?.name ?? '' }));
		return boards.freeName(t('boards.nameDialog.defaultName'));
	};
	const name = ref<string>(initial());
	const submitted = ref<boolean>(false);
	const saving = ref<boolean>(false);
	const error = ref<string>('');
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	async function save(): Promise<void> {
		submitted.value = true;
		const value = name.value.trim();
		if (!value) return;
		saving.value = true;
		error.value = '';
		try {
			if (props.mode === 'rename') await boards.update(props.boardId!, d => void (d.name = value));
			else if (props.mode === 'duplicate') {
				const copy = await boards.duplicate(props.boardId!, value);
				if (copy) boards.select(copy.id);
			} else {
				const board = await boards.save({ name: value, widgets: [], variables: [], selection: {}, refreshSeconds: 0 });
				boards.select(board.id);
				if (props.connectionId) boards.editorRequest.value = { boardId: board.id, connectionId: props.connectionId };
			}
			dialog.value?.close();
		} catch (err) {
			error.value = boards.errorText(err);
		} finally {
			saving.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t(`boards.nameDialog.${mode}Title`)" :close-label="t('boards.cancel')" width="max-w-md" @close="emit('close')">
		<form id="board-name-form" class="flex flex-col gap-4" @submit.prevent="save">
			<label class="block">
				<span class="field-label">{{ t('boards.nameDialog.name') }}</span>
				<input v-model="name" class="field-input" spellcheck="false" :maxlength="BOARD_NAME_MAX" autofocus :aria-invalid="submitted && !name.trim()" />
				<p v-if="submitted && !name.trim()" class="field-error">{{ t('connectionDialog.required') }}</p>
			</label>
			<p v-if="error" class="field-error">{{ error }}</p>
		</form>
		<template #footer>
			<span class="ml-auto" />
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('boards.cancel') }}</button>
			<button type="submit" form="board-name-form" class="btn-primary" :disabled="saving">{{ t(`boards.nameDialog.${mode}`) }}</button>
		</template>
	</UiDialog>
</template>
