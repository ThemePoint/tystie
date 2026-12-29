import { computed, ref } from 'vue';
import type { Connection, TableChanges } from '../../../shared/ipc';
import { isProtected } from '../../composables/useEnvironments';
import { cleanError } from '../query/useStatementRunner';
import type ChangesPreviewDialog from './ChangesPreviewDialog.vue';
import type { useTableEdits } from './useTableEdits';

/**
 * Saving the pending edits of a table (table page and editable console results): the SQL preview, and
 * on protected environments always through it. Main builds the statements from the values and runs
 * them in one transaction.
 */
export function useEditSave(options: {
	connection: () => Connection;
	table: () => { schema: string; table: string } | null;
	edits: ReturnType<typeof useTableEdits>;
	/** After saving (the edits are gone then): reload or update the rows shown. */
	saved: (changes: TableChanges) => Promise<void> | void;
}) {
	const { edits } = options;
	const submitting = ref<boolean>(false);
	const submitError = ref<string>('');
	const production = computed(() => isProtected(options.connection()));
	/** Statements of the SQL preview, while it is open. */
	const preview = ref<string[] | null>(null);
	const previewDialog = ref<InstanceType<typeof ChangesPreviewDialog> | null>(null);

	async function showPreview(): Promise<void> {
		const target = options.table();
		if (!target || !edits.editable.value || edits.count.value === 0) return;
		submitError.value = '';
		try {
			preview.value = await window.api.connections.previewChanges(options.connection().id, target.schema, target.table, edits.changes());
		} catch (err) {
			submitError.value = cleanError(err);
		}
	}
	/** On production, saving always goes through the preview. */
	function submit(): Promise<void> {
		return production.value && !preview.value ? showPreview() : saveChanges();
	}
	async function saveChanges(): Promise<void> {
		const target = options.table();
		if (!target || !edits.editable.value || edits.count.value === 0 || submitting.value) return;
		submitting.value = true;
		submitError.value = '';
		try {
			const changes = edits.changes();
			await window.api.connections.applyChanges(options.connection().id, target.schema, target.table, changes);
			edits.discard();
			previewDialog.value?.close();
			await options.saved(changes);
		} catch (err) {
			submitError.value = cleanError(err);
			previewDialog.value?.close();
		} finally {
			submitting.value = false;
		}
	}
	function discard(): void {
		edits.discard();
		submitError.value = '';
	}
	return { submitting, submitError, production, preview, previewDialog, showPreview, submit, saveChanges, discard };
}
