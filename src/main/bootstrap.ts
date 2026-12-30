import { brotliCompress, brotliDecompress } from 'node:zlib';
import { registerImportIpc } from './imports/ipc';
import { registerExportIpc } from './export/ipc';
import { registerDataImportIpc } from './dataImport/ipc';
import { registerCopilotIpc } from './copilot/ipc';
import { registerBackupIpc } from './backup/ipc';
import { registerCliToolsIpc } from './cloud/cliToolsIpc';
import { app, BrowserWindow, ipcMain, session } from 'electron';
import { IPC, type AppInfo } from '../shared/ipc';
import { registerConnectionsIpc } from './connections/ipc';
import { serveCachedFiles } from './objectStorage/fileCache';
import { registerLogsIpc } from './logs/ipc';
import { registerQueriesIpc } from './queries/ipc';
import { registerQueryBookIpc } from './queries/queryBookIpc';
import { registerWorkspacesIpc } from './queries/workspacesIpc';
import { registerTransactionsIpc } from './connections/transactionsIpc';
import { registerCursorsIpc } from './connections/cursorsIpc';
import { registerBoardsIpc } from './boards/ipc';
import { registerCategoriesIpc } from './categories/ipc';
import { registerEnvironmentsIpc } from './environments/ipc';
import { registerPreferencesIpc } from './preferences/ipc';
import { registerAccountsIpc } from './accounts/ipc';
import { configPath, getConfig } from './storage/configStore';
import { createMainWindow, focusMainWindow } from './window';
import log from './logger';

export async function bootstrap(): Promise<void> {
	log.info(`[app] starting ${app.getName()} ${app.getVersion()} (${process.platform}/${process.arch}, electron ${process.versions.electron})`);
	// A closed terminal (`rs` in development) breaks console output: writing to it again would fail again, endlessly.
	for (const stream of [process.stdout, process.stderr])
		stream.on('error', (err: NodeJS.ErrnoException) => {
			if (err.code === 'EPIPE') log.transports.console.level = false;
		});
	process.on('uncaughtException', err => {
		if ((err as NodeJS.ErrnoException).code === 'EPIPE') return void (log.transports.console.level = false);
		log.error('[app] uncaughtException', err);
	});
	process.on('unhandledRejection', reason => log.error('[app] unhandledRejection', reason));

	// The UI needs no device or browser permissions — deny everything except the clipboard (copying
	// results, pasting into the grid), and that only for the app's own page.
	const CLIPBOARD = new Set(['clipboard-sanitized-write', 'clipboard-read']);
	const ownPage = (url: string): boolean => (MAIN_WINDOW_VITE_DEV_SERVER_URL ? url.startsWith(new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL).origin) : url.startsWith('file://'));
	session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => callback(CLIPBOARD.has(permission) && ownPage(details.requestingUrl || wc.getURL())));
	session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => CLIPBOARD.has(permission) && ownPage(origin));

	// Files opened in the file tab (images, PDFs, audio, video), see objectStorage/fileCache.
	serveCachedFiles();

	ipcMain.handle(IPC.APP_INFO, (): AppInfo => ({ name: app.getName(), version: app.getVersion(), platform: process.platform }));
	// Brotli for the value decoder: at most 32 MiB in, 16 MiB out (no zip bombs).
	ipcMain.handle(IPC.APP_BROTLI, async (_e, mode: unknown, data: unknown): Promise<Uint8Array> => {
		if ((mode !== 'compress' && mode !== 'decompress') || !(data instanceof Uint8Array) || data.length > 32 * 1024 * 1024) throw new Error('Invalid Brotli request');
		const input = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
		const out = await new Promise<Buffer>((resolve, reject) => {
			const done = (err: Error | null, result: Buffer): void => (err ? reject(err) : resolve(result));
			if (mode === 'compress') brotliCompress(input, done);
			else brotliDecompress(input, { maxOutputLength: 16 * 1024 * 1024 }, done);
		});
		return new Uint8Array(out);
	});
	// Load (and if needed create/migrate/repair) config.json before anything asks for it.
	getConfig();
	log.info(`[config] using ${configPath()}`);

	registerPreferencesIpc();
	registerAccountsIpc();
	registerCategoriesIpc();
	registerEnvironmentsIpc();
	registerConnectionsIpc();
	registerImportIpc();
	registerLogsIpc();
	registerQueriesIpc();
	registerQueryBookIpc();
	registerWorkspacesIpc();
	registerTransactionsIpc();
	registerCursorsIpc();
	registerBoardsIpc();
	registerExportIpc();
	registerDataImportIpc();
	registerCopilotIpc();
	registerBackupIpc();
	registerCliToolsIpc();

	createMainWindow();

	app.on('second-instance', () => focusMainWindow());
	app.on('activate', () => {
		if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
	});
}
