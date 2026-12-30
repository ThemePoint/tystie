import { formatShortcut } from '../shared/platform';
import i18n from './i18n';
import { platform } from './platform';

/**
 * A shortcut as this system writes it, in the UI language: `shortcut('Mod-Enter')` is "⌘↩" on macOS,
 * "Ctrl+Enter" (German "Strg+Eingabe") on Windows and Linux. Notation: see shared/platform.ts.
 */
export const shortcut = (spec: string): string => formatShortcut(spec, platform, i18n.global.locale.value);

/**
 * A text that names a macOS part ("Show in Finder", "when the Mac sleeps"): the regular key on macOS,
 * its Windows or Linux variant from platform.*.ts elsewhere.
 */
export function platformText(macKey: string, variant: 'reveal' | 'sleepHint' | 'install'): string {
	const t = i18n.global.t as (key: string) => string;
	return platform === 'darwin' ? t(macKey) : t(`platform.${variant}.${platform}`);
}
