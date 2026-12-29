import { ref } from 'vue';
import type { DdlAction } from '../../shared/ddl';

/** The open rename / truncate / drop dialog (one per window). */
const ddlDialog = ref<{ connectionId: string; action: DdlAction } | null>(null);

export function useDdl() {
	return {
		ddlDialog,
		openDdl: (connectionId: string, action: DdlAction): void => void (ddlDialog.value = { connectionId, action }),
	};
}
