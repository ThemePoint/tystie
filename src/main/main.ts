// First: moves the data folder of the app's old name before anything reads it.
import './legacyUserData';
import { app } from 'electron';
import started from 'electron-squirrel-startup';
import { bootstrap } from './bootstrap';
import { disconnectAll } from './drivers/sessions';
import log from './logger';
import { appIcon } from './window';

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (started) {
	app.quit();
}

// One instance only: a second launch focuses the running window (see bootstrap).
if (!app.requestSingleInstanceLock()) {
	log.info('[app] another instance is running; it is brought to the front instead');
	app.quit();
} else {
	app.whenReady().then(() => {
		// In development the Dock shows Electron's icon; the packaged app takes it from the bundle.
		if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(appIcon());
		return bootstrap();
	});
}

app.on('window-all-closed', () => {
	if (process.platform !== 'darwin') app.quit();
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
