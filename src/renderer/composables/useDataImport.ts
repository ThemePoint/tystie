import { ref } from 'vue';
import type { ImportFile } from '../../shared/dataImport';

/**
 * The open data import (one per window): rows from a file into `table`, or into a new table in
 * `schema` (`table` null) designed from the file first. `file`: already opened (dropped).
 */
const dataImportDialog = ref<{ connectionId: string; schema: string; table: string | null; file?: ImportFile } | null>(null);

export function useDataImport() {
	return {
		dataImportDialog,
		openDataImport: (connectionId: string, schema: string, table: string | null, file?: ImportFile): void => void (dataImportDialog.value = { connectionId, schema, table, ...(file ? { file } : {}) }),
	};
}
