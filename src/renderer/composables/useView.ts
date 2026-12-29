import { ref } from 'vue';
import type { ImportSource } from '../../shared/importers';

export type View = 'workspace' | 'settings';
export type SettingsSection = 'general' | 'categories' | 'environments' | 'accounts' | 'transfer' | 'copilot' | 'tools' | 'logs';
/** Sections of a connection's page; which ones a connection shows depends on its platform (see workspace/sections.ts). */
export type ConnectionSection = 'overview' | 'activity' | 'performance' | 'logs';

// Which page the main panel shows. Small enough that a router would be overkill for now.
const view = ref<View>('workspace');
const settingsSection = ref<SettingsSection>('general');
/** Kept when switching connections, so comparing logs of two connections is one click each. */
const connectionSection = ref<ConnectionSection>('overview');
/** Open connection dialog: `editId` null = new connection. */
const connectionDialog = ref<{ editId: string | null } | null>(null);
const importDialog = ref<boolean>(false);
/** Connections from a file dropped onto the window; the import dialog selects them as its source. */
const importPreset = ref<ImportSource | null>(null);
/** Open export dialog: `preselect` the connections ticked at first (null: all). */
const exportDialog = ref<{ preselect: string[] | null } | null>(null);
/** Open virtual view dialog: `editId` null = new view for `connectionId`. */
const virtualViewDialog = ref<{ connectionId: string; editId: string | null; draft?: { name: string; sql: string } } | null>(null);

export function useView() {
	return {
		view,
		settingsSection,
		connectionSection,
		connectionDialog,
		importDialog,
		importPreset,
		exportDialog,
		openExportDialog: (preselect: string[] | null = null): void => void (exportDialog.value = { preselect }),
		/** `preset`: a source read already (a dropped file), shown instead of what is detected. */
		openImportDialog: (preset: ImportSource | null = null): void => {
			importPreset.value = preset;
			importDialog.value = true;
		},
		virtualViewDialog,
		/** `draft` prefills a new view (e.g. from a table's context menu). */
		openVirtualViewDialog: (connectionId: string, editId: string | null = null, draft?: { name: string; sql: string }): void => {
			virtualViewDialog.value = { connectionId, editId, draft };
		},
		/** Without an id: new connection; with one: edit that connection. */
		openConnectionDialog: (editId: string | null = null): void => {
			connectionDialog.value = { editId };
		},
		openSettings: (section: SettingsSection = settingsSection.value): void => {
			settingsSection.value = section;
			view.value = 'settings';
		},
		closeSettings: (): void => {
			view.value = 'workspace';
		},
	};
}
