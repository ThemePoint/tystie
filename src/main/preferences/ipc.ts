import { BrowserWindow, ipcMain, nativeTheme } from 'electron';
import { IPC, type Preferences } from '../../shared/ipc';
import { getConfig } from '../storage/configStore';
import { effectivePreferences, updatePreferences } from './accountPreferences';
import { isMac } from '../platform';

/** The window's surface behind the page (zinc-100 in light and dark mode, see style.css). */
export const windowBackground = (): string => (nativeTheme.shouldUseDarkColors ? '#2a2a2e' : '#f4f4f5');

/**
 * Windows and Linux: the minimize / maximize / close buttons Electron draws over the 48px title bar
 * (TitleBar.vue), in the bar's colour. macOS has its traffic lights instead.
 */
export const titleBarOverlay = (): Electron.TitleBarOverlay => ({ color: windowBackground(), symbolColor: nativeTheme.shouldUseDarkColors ? '#d4d4d8' : '#3f3f46', height: 48 });

/** The window background and (Windows, Linux) the window buttons in the current appearance. */
function applyWindowColors(): void {
	for (const win of BrowserWindow.getAllWindows()) {
		win.setBackgroundColor(windowBackground());
		if (!isMac) win.setTitleBarOverlay(titleBarOverlay());
	}
}

/** Native parts (menus, scroll bars, the window background) follow the chosen appearance. */
export function applyTheme(theme: Preferences['theme']): void {
	nativeTheme.themeSource = theme;
	applyWindowColors();
}

export function registerPreferencesIpc(): void {
	applyTheme(getConfig().preferences.theme);
	// With `system`, the OS can switch while the app runs.
	nativeTheme.on('updated', applyWindowColors);
	ipcMain.handle(IPC.PREFERENCES_GET, (): Preferences => effectivePreferences());
	ipcMain.handle(IPC.PREFERENCES_UPDATE, (_e, patch: Partial<Preferences>): Preferences => {
		const next = updatePreferences(patch);
		if (patch?.theme !== undefined) applyTheme(next.theme);
		return next;
	});
}
