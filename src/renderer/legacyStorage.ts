/**
 * The UI settings in localStorage used to be stored under "querynook.*", the app's old name. Moves
 * them to "tystie.*" once, so nothing is lost. Imported first in main.ts: some modules read their
 * keys as soon as they load.
 */
const LEGACY_PREFIX = 'querynook.';
const PREFIX = 'tystie.';

for (const key of Object.keys(localStorage)) {
	if (!key.startsWith(LEGACY_PREFIX)) continue;
	const target = PREFIX + key.slice(LEGACY_PREFIX.length);
	const value = localStorage.getItem(key);
	if (value !== null && localStorage.getItem(target) === null) localStorage.setItem(target, value);
	localStorage.removeItem(key);
}
