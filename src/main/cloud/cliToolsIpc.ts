import { BrowserWindow, dialog, ipcMain } from 'electron';
import { CLI_TOOLS_IPC, isCliTool, type CliToolInfo } from '../../shared/cliTools';
import { getConfig } from '../storage/configStore';
import { forgetCliVersions, listCliTools, toolPickerStart } from './cliTools';

/** Settings → Tools for the cloud CLIs: what is found, and a file picker for an own path. */
export function registerCliToolsIpc(): void {
	ipcMain.handle(CLI_TOOLS_IPC.LIST, async (_e, fresh: unknown): Promise<CliToolInfo[]> => {
		// "Search again" asks the versions again (after installing or choosing another program).
		if (fresh === true) forgetCliVersions();
		return listCliTools(getConfig().preferences.toolPaths ?? {});
	});

	ipcMain.handle(CLI_TOOLS_IPC.PICK, async (e, tool: unknown): Promise<string | null> => {
		if (!isCliTool(tool)) throw new Error('Unknown tool');
		const win = BrowserWindow.fromWebContents(e.sender);
		const start = toolPickerStart();
		const options: Electron.OpenDialogOptions = { title: tool, defaultPath: start, properties: ['openFile', 'showHiddenFiles'] };
		const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
		return result.canceled ? null : (result.filePaths[0] ?? null);
	});
}
