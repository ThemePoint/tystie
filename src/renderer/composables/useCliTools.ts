import { inject, ref, type InjectionKey } from 'vue';
import type { CliTool, CliToolInfo } from '../../shared/cliTools';
import { useView } from './useView';

/**
 * Which cloud CLIs are there, kept once for the window. Main only looks for the files (cheap) and runs a
 * version command once per program, so `refresh()` costs little. `fresh` asks the versions again
 * ("Search again" in the settings).
 */
const tools = ref<CliToolInfo[]>([]);
const loaded = ref<boolean>(false);
const loading = ref<boolean>(false);
let pending: Promise<void> | null = null;

function refresh(fresh: boolean = false): Promise<void> {
	if (pending && !fresh) return pending;
	loading.value = true;
	const run = window.api.cliTools
		.list(fresh)
		.then(
			list => {
				tools.value = list;
				loaded.value = true;
			},
			() => {
				// Unknown stays unknown: nothing is marked missing.
			},
		)
		.finally(() => {
			loading.value = false;
			if (pending === run) pending = null;
		});
	pending = run;
	return run;
}

/** Loads once; later calls use what is known. */
const ensure = (): Promise<void> => (loaded.value ? Promise.resolve() : refresh());

/** Tools of `needed` that are known to be missing (none while not loaded yet). */
const missingOf = (needed: readonly CliTool[] | undefined): CliTool[] => (needed ?? []).filter(tool => loaded.value && !tools.value.find(x => x.tool === tool)?.path);

/**
 * How a link to Settings → Tools leaves the dialog it is in; resolves false when the user stays.
 * Dialogs provide it (the connection dialog asks first when something was typed).
 */
export const LEAVE_FOR_SETTINGS: InjectionKey<() => Promise<boolean>> = Symbol('leave-for-settings');

export function useCliTools() {
	const { openSettings } = useView();
	const leave = inject(LEAVE_FOR_SETTINGS, () => Promise.resolve(true));
	return {
		tools,
		loaded,
		loading,
		refresh,
		ensure,
		missingOf,
		/** Opens Settings → Tools, leaving the dialog first. */
		openToolSettings: async (): Promise<void> => {
			if (await leave()) openSettings('tools');
		},
	};
}
