import { BrowserWindow, ipcMain, nativeTheme } from 'electron';
import { IPC, type Preferences } from '../../shared/ipc';
import { getConfig } from '../storage/configStore';
import { effectivePreferences, updatePreferences } from './accountPreferences';

/** The window's surface behind the page (zinc-100 in light and dark mode, see style.css). */
export const windowBackground = (): string => (nativeTheme.shouldUseDarkColors ? '#2a2a2e' : '#f4f4f5');

/** Native parts (menus, scroll bars, the window background) follow the chosen appearance. */
export function applyTheme(theme: Preferences['theme']): void {
	nativeTheme.themeSource = theme;
	for (const win of BrowserWindow.getAllWindows()) win.setBackgroundColor(windowBackground());
}

export function registerPreferencesIpc(): void {
	applyTheme(getConfig().preferences.theme);
	// With `system`, the OS can switch while the app runs.
	nativeTheme.on('updated', () => {
		for (const win of BrowserWindow.getAllWindows()) win.setBackgroundColor(windowBackground());
	});
	ipcMain.handle(IPC.PREFERENCES_GET, (): Preferences => effectivePreferences());
	ipcMain.handle(IPC.PREFERENCES_UPDATE, (_e, patch: Partial<Preferences>): Preferences => {
		const next = updatePreferences(patch);
		if (patch?.theme !== undefined) applyTheme(next.theme);
		return next;
	});
}
