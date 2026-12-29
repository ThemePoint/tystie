import { BrowserWindow, ipcMain, shell } from 'electron';
import { IPC, type LogEntry, type LogLevel } from '../../shared/ipc';
import log, { onLogEntry, recentLogEntries } from '../logger';

const RENDERER_LEVELS: LogLevel[] = ['error', 'warn', 'info'];

export function registerLogsIpc(): void {
	ipcMain.handle(IPC.LOGS_LIST, (): LogEntry[] => recentLogEntries());

	// Renderer errors (Vue errors, unhandled rejections) end up in the same log as main's.
	ipcMain.on(IPC.LOGS_WRITE, (_e, level: unknown, text: unknown) => {
		const lvl = RENDERER_LEVELS.includes(level as LogLevel) ? (level as LogLevel) : 'info';
		log.scope('renderer')[lvl](String(text).slice(0, 4000));
	});

	ipcMain.handle(IPC.LOGS_OPEN_FILE, () => shell.showItemInFolder(log.transports.file.getFile().path));

	onLogEntry(entry => {
		for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC.LOGS_ENTRY, entry);
	});
}
