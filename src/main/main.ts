// First: moves the data folder of the app's old name before anything reads it.
import './legacyUserData';
import { app } from 'electron';
import started from 'electron-squirrel-startup';
import { bootstrap } from './bootstrap';
import { disconnectAll } from './drivers/sessions';
import log from './logger';
import { appIcon } from './window';
import { installAppMenu } from './menu';
import { isMac, isWindows } from './platform';
import { registerFileScheme } from './objectStorage/fileCache';

// Custom schemes must be known before the app is ready: the file tab's cached files (see fileCache).
registerFileScheme();

// Windows: the Squirrel installer starts the app once per install / update / uninstall step to
// create or remove shortcuts (electron-squirrel-startup does that). Such a run quits straight away.
if (started) {
	app.quit();
} else if (!app.requestSingleInstanceLock()) {
	// One instance only: a second launch focuses the running window (see bootstrap).
	log.info('[app] another instance is running; it is brought to the front instead');
	app.quit();
} else {
	// Windows groups the task bar button and notifications by this id: the one Squirrel's shortcuts carry.
	if (isWindows) app.setAppUserModelId('com.squirrel.tystie.tystie');
	app.whenReady().then(() => {
		// In development the Dock shows Electron's icon; the packaged app takes it from the bundle.
		if (isMac && !app.isPackaged) app.dock?.setIcon(appIcon());
		installAppMenu();
		return bootstrap();
	});
}

// macOS apps stay open without windows (the Dock icon opens a new one, see bootstrap's `activate`).
app.on('window-all-closed', () => {
	if (!isMac) app.quit();
});

// Close open database connections before quitting (once; the second quit goes through).
const QUIT_TIMEOUT_MS = 5000;
let closing = false;
app.on('before-quit', event => {
	if (closing) return;
	closing = true;
	event.preventDefault();
	// Never hang on the way out: a process left running holds the single-instance lock, and every
	// later launch would then quit straight away.
	const force = setTimeout(() => {
		log.warn('[app] closing connections took too long; quitting anyway');
		app.exit(0);
	}, QUIT_TIMEOUT_MS);
	void disconnectAll().finally(() => {
		clearTimeout(force);
		app.quit();
	});
});
