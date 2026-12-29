import { app, BrowserWindow, shell } from 'electron';
import path from 'node:path';
import log from './logger';
import { titleBarOverlay, windowBackground } from './preferences/ipc';
import { isMac } from './platform';

/** The app icon as a PNG (assets/icon.png, rendered by scripts/build-icons.mjs); packaged it is a resource. */
export const appIcon = (): string => (app.isPackaged ? path.join(process.resourcesPath, 'icon.png') : path.join(app.getAppPath(), 'assets', 'icon.png'));

/** The window is shown at the latest after this, even if the page never paints (load failed, renderer stuck). */
const SHOW_FALLBACK_MS = 4000;
const RELOAD_DELAY_MS = 1000;
/** How long a loaded page may take to show the app, and how often it is reloaded when it doesn't. */
const MOUNT_CHECK_MS = 5000;
const MAX_MOUNT_RETRIES = 3;
const MAX_LOAD_RETRIES = 10;

let mainWindow: BrowserWindow | null = null;

export function createMainWindow(): BrowserWindow {
	if (mainWindow) {
		mainWindow.focus();
		return mainWindow;
	}

	const win = new BrowserWindow({
		width: 1360,
		height: 860,
		minWidth: 1024,
		minHeight: 640,
		show: false,
		backgroundColor: windowBackground(),
		// Windows and Linux show it in the task bar; macOS takes the bundle's .icns (in development: see main.ts).
		...(!isMac ? { icon: appIcon() } : {}),
		// The app draws its own 48px title bar (TitleBar.vue) on every system.
		titleBarStyle: 'hidden',
		// macOS: the traffic lights, vertically centred in the bar. Windows and Linux: the window buttons
		// over its right end (the bar leaves room for them).
		...(isMac ? { trafficLightPosition: { x: 16, y: 16 } } : { titleBarOverlay: titleBarOverlay() }),
		webPreferences: {
			// Built next to main.cjs by the Forge Vite plugin.
			preload: path.join(__dirname, 'preload.cjs'),
			contextIsolation: true,
			nodeIntegration: false,
			// The preload is a single bundle that only imports `electron`, so it runs sandboxed.
			sandbox: true,
		},
	});
	mainWindow = win;

	// Links open in the system browser; the app window itself never navigates away.
	win.webContents.setWindowOpenHandler(({ url }) => {
		if (url.startsWith('https://')) shell.openExternal(url);
		return { action: 'deny' };
	});
	win.webContents.on('will-navigate', event => event.preventDefault());

	const show = (): void => {
		if (!win.isDestroyed() && !win.isVisible()) win.show();
	};
	win.once('ready-to-show', show);
	const fallback = setTimeout(show, SHOW_FALLBACK_MS);
	win.on('closed', () => {
		clearTimeout(fallback);
		mainWindow = null;
	});

	const load = (): Promise<void> => (MAIN_WINDOW_VITE_DEV_SERVER_URL ? win.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL) : win.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`)));

	// The page can fail to load (in development the Vite server may not be up yet): try again shortly.
	let retries = 0;
	win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
		if (!isMainFrame || code === -3 /* ERR_ABORTED: replaced by another navigation */) return;
		log.error(`[window] loading ${url} failed: ${description} (${code})`);
		if (retries++ < MAX_LOAD_RETRIES) setTimeout(() => !win.isDestroyed() && void load().catch(() => undefined), RELOAD_DELAY_MS);
	});
	// A page that loaded but never mounted the app stays white (in development: a module Vite was still
	// optimizing failed to load). Checked once the page is up; reloaded a few times at most.
	let mountRetries = 0;
	win.webContents.on('did-finish-load', () => {
		retries = 0;
		setTimeout(() => {
			if (win.isDestroyed()) return;
			win.webContents
				.executeJavaScript("(document.getElementById('app')?.childElementCount ?? 0) > 0")
				.then((mounted: boolean) => {
					if (mounted || win.isDestroyed()) return;
					if (mountRetries++ >= MAX_MOUNT_RETRIES) return void log.error('[window] the app did not start; giving up reloading');
					log.warn('[window] the app did not start (blank page): reloading');
					win.webContents.reload();
				})
				.catch(() => undefined);
		}, MOUNT_CHECK_MS);
	});
	// A crashed or killed renderer leaves a blank window: load it again.
	win.webContents.on('render-process-gone', (_event, details) => {
		log.error(`[window] renderer gone: ${details.reason} (exit code ${details.exitCode})`);
		if (details.reason !== 'clean-exit' && !win.isDestroyed()) void load().catch(() => undefined);
	});
	win.on('unresponsive', () => log.warn('[window] renderer is not responding'));

	// Failures are handled by did-fail-load above.
	void load().catch(() => undefined);

	return win;
}

export function focusMainWindow(): void {
	if (!mainWindow) {
		createMainWindow();
		return;
	}
	if (mainWindow.isMinimized()) mainWindow.restore();
	mainWindow.focus();
}
