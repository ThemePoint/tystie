import { Menu } from 'electron';
import { isMac } from './platform';

/**
 * The application menu. macOS keeps Electron's default menu (app menu with About, Hide, Services and
 * Quit ⌘Q, Edit, View, Window), unchanged. Windows and Linux get File / Edit / View / Window without
 * Electron's own help links. The window has no visible menu bar there (the app draws its title bar),
 * the menu only carries the shortcuts: Ctrl+C/V/X/Z in fields, Ctrl+R, zoom, Ctrl+Shift+I.
 */
export function installAppMenu(): void {
	if (isMac) return;
	Menu.setApplicationMenu(
		Menu.buildFromTemplate([
			// "Exit" on Windows, "Quit" on Linux (Electron names the role per system).
			{ role: 'fileMenu', submenu: [{ role: 'quit' }] },
			{ role: 'editMenu' },
			{ role: 'viewMenu' },
			{ role: 'windowMenu' },
		]),
	);
}
