import { ref } from 'vue';
import type { BackupScope, TableRef } from '../../shared/backup';

/** What the backup dialog starts with (from the explorer node it was opened on). */
export interface BackupDialogState {
	connectionId: string;
	scope: BackupScope;
	schemas: string[];
	tables: TableRef[];
}

/** The open backup or restore dialog (one per window). */
const backupDialog = ref<BackupDialogState | null>(null);
const restoreDialog = ref<{ connectionId: string; database?: string } | null>(null);

export function useBackup() {
	return {
		backupDialog,
		restoreDialog,
		openBackup: (connectionId: string, start: Partial<Omit<BackupDialogState, 'connectionId'>> = {}): void =>
			void (backupDialog.value = { connectionId, scope: start.scope ?? 'database', schemas: [...(start.schemas ?? [])], tables: (start.tables ?? []).map(t => ({ ...t })) }),
		openRestore: (connectionId: string, database?: string): void => void (restoreDialog.value = { connectionId, ...(database ? { database } : {}) }),
	};
}
