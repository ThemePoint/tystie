import { normalizePlatform, platformFromUserAgent, type OsPlatform } from '../shared/platform';

/**
 * The system the app runs on, from the preload (`window.api.app.platform`). A browser harness
 * without it falls back to the user agent. Kept free of other imports, so i18n.ts can use it.
 */
const fromPreload = (globalThis as { api?: { app?: { platform?: string } } }).api?.app?.platform;

export const platform: OsPlatform = fromPreload ? normalizePlatform(fromPreload) : platformFromUserAgent(navigator.userAgent);
export const isMac = platform === 'darwin';
export const isWindows = platform === 'win32';
export const isLinux = platform === 'linux';

/** `data-platform` on <html>, for the few styles that differ (scroll bars, title bar). */
export function applyPlatform(): void {
	document.documentElement.dataset.platform = platform;
}
