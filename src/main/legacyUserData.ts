import { app } from 'electron';
import { copyFileSync, cpSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * The app was called QueryNook; Electron names the data folder after the app, so the accounts,
 * vaults and settings of that time would be left behind. Copies them over once, before anything
 * reads `userData` (imported first in main.ts). The new folder may exist already (Chromium creates
 * it early): it counts as empty as long as it has no vaults, and only then is anything copied.
 * The old folder stays as it is, as a backup.
 */
const LEGACY_NAME = 'QueryNook';

const target = app.getPath('userData');
const legacy = path.join(app.getPath('appData'), LEGACY_NAME);
const legacyVaults = path.join(legacy, 'vaults');
const targetVaults = path.join(target, 'vaults');

if (path.resolve(legacy).toLowerCase() !== path.resolve(target).toLowerCase() && existsSync(legacyVaults) && !existsSync(targetVaults)) {
	try {
		mkdirSync(target, { recursive: true, mode: 0o700 });
		// The vaults first: config.json lists their accounts, so it may only point at vaults that are there.
		cpSync(legacyVaults, targetVaults, { recursive: true, errorOnExist: true, force: false });
		const config = path.join(legacy, 'config.json');
		if (existsSync(config)) copyFileSync(config, path.join(target, 'config.json'));
	} catch {
		// Left as it was: the app starts empty, the old data stays untouched.
	}
}
