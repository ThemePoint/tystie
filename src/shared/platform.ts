/**
 * Operating systems the app is built for, and how keyboard shortcuts read on each.
 *
 * Shortcuts are written once, in CodeMirror's notation (`Mod-Shift-Enter`, `Alt-Enter`, `Mod-k`).
 * `Mod` is ⌘ on macOS and Ctrl elsewhere. macOS shows glyphs in the order written (⇧⌘↩), Windows and
 * Linux the usual `Ctrl+Shift+Enter`. UI texts keep the macOS glyphs as their notation, and
 * `localizeShortcutText` rewrites them for the other systems (see renderer/i18n.ts).
 */

export type OsPlatform = 'darwin' | 'win32' | 'linux';

/** Node's `process.platform` (or anything else) mapped onto the three systems; other Unixes count as Linux. */
export const normalizePlatform = (value: string | undefined | null): OsPlatform => (value === 'darwin' || value === 'win32' ? value : 'linux');

/** Fallback when the preload did not say (e.g. a browser harness): read from the user agent. */
export const platformFromUserAgent = (userAgent: string): OsPlatform => (/Macintosh|Mac OS X/.test(userAgent) ? 'darwin' : /Windows/.test(userAgent) ? 'win32' : 'linux');

type Modifier = 'mod' | 'ctrl' | 'shift' | 'alt' | 'meta';

const MAC_MODIFIER: Record<Modifier, string> = { mod: '⌘', meta: '⌘', ctrl: '⌃', shift: '⇧', alt: '⌥' };
/** Windows and Linux order them Ctrl, Shift, Alt, then the system key. */
const PC_ORDER: Modifier[] = ['ctrl', 'mod', 'shift', 'alt', 'meta'];

interface PcNames {
	ctrl: string;
	shift: string;
	alt: string;
	meta: string;
	keys: Record<string, string>;
}

const PC_NAMES: Record<'en' | 'de', PcNames> = {
	en: { ctrl: 'Ctrl', shift: 'Shift', alt: 'Alt', meta: 'Win', keys: { enter: 'Enter', return: 'Enter', backspace: 'Backspace', delete: 'Del', escape: 'Esc', tab: 'Tab', space: 'Space', click: 'click' } },
	de: { ctrl: 'Strg', shift: 'Umschalt', alt: 'Alt', meta: 'Win', keys: { enter: 'Eingabe', return: 'Eingabe', backspace: 'Rücktaste', delete: 'Entf', escape: 'Esc', tab: 'Tab', space: 'Leertaste', click: 'Klick' } },
};

/** `Enter` is ↩, `Return` the ↵ some dialogs show. Both are Enter elsewhere. */
const MAC_KEYS: Record<string, string> = { enter: '↩', return: '↵', backspace: '⌫', delete: '⌦', escape: '⎋', tab: '⇥', space: '␣', arrowup: '↑', arrowdown: '↓', arrowleft: '←', arrowright: '→' };
const PC_ARROWS: Record<string, string> = { arrowup: '↑', arrowdown: '↓', arrowleft: '←', arrowright: '→' };

const pcNames = (locale: string | undefined): PcNames => (locale?.toLowerCase().startsWith('de') ? PC_NAMES.de : PC_NAMES.en);

const parseModifier = (part: string): Modifier | null => {
	const p = part.toLowerCase();
	if (p === 'mod' || p === 'cmdorctrl') return 'mod';
	if (p === 'cmd' || p === 'meta' || p === 'super') return 'meta';
	if (p === 'ctrl' || p === 'control') return 'ctrl';
	if (p === 'shift') return 'shift';
	if (p === 'alt' || p === 'option') return 'alt';
	return null;
};

/** `Shift-Mod-Enter` → "⇧⌘↩" on macOS (glyphs in the order written), "Ctrl+Shift+Enter" (German: "Strg+Umschalt+Eingabe") elsewhere. */
export function formatShortcut(spec: string, platform: OsPlatform, locale?: string): string {
	// The key is the last part; `-` itself would be an empty one (`Mod--`).
	const parts = spec.split('-');
	const key = parts.length > 1 && parts[parts.length - 1] === '' ? '-' : parts[parts.length - 1];
	const modifiers = parts
		.slice(0, key === '-' ? -2 : -1)
		.map(parseModifier)
		.filter((m): m is Modifier => m !== null);
	if (platform === 'darwin') return modifiers.map(m => MAC_MODIFIER[m]).join('') + (MAC_KEYS[key.toLowerCase()] ?? (key.length === 1 ? key.toUpperCase() : key));
	const names = pcNames(locale);
	const label = (m: Modifier): string => (m === 'mod' || m === 'ctrl' ? names.ctrl : names[m]);
	const ordered = [...new Set(PC_ORDER.filter(m => modifiers.includes(m)).map(label))];
	const k = key.toLowerCase();
	const keyName = names.keys[k] ?? PC_ARROWS[k] ?? (key.length === 1 ? key.toUpperCase() : key);
	return [...ordered, keyName].join('+');
}

/** A macOS glyph cluster in a text: modifiers, then a key (↩, ⌫, a letter …) or `-` as in "⌘-click". */
const GLYPH_CLUSTER = /([⌃⌥⇧⌘]+)(↩|↵|⌫|⌦|⎋|⇥|[A-Z0-9,.;/]|-)?/g;
const GLYPH_MODIFIER: Record<string, Modifier> = { '⌘': 'mod', '⌃': 'ctrl', '⇧': 'shift', '⌥': 'alt' };
const GLYPH_KEY: Record<string, string> = { '↩': 'Enter', '↵': 'Return', '⌫': 'Backspace', '⌦': 'Delete', '⎋': 'Escape', '⇥': 'Tab' };

/**
 * Rewrites the macOS shortcut glyphs in a UI text for Windows and Linux ("⇧⌘↩ alle" → "Strg+Umschalt+Eingabe alle",
 * "⌘-Klick" → "Strg-Klick"). On macOS the text stays as it is.
 */
export function localizeShortcutText(text: string, platform: OsPlatform, locale?: string): string {
	if (platform === 'darwin' || !/[⌃⌥⇧⌘]/.test(text)) return text;
	return text.replace(GLYPH_CLUSTER, (_all, mods: string, key: string | undefined) => {
		const names = [...mods].map(g => GLYPH_MODIFIER[g]).map(m => (m === 'mod' ? 'Mod' : m === 'ctrl' ? 'Ctrl' : m === 'shift' ? 'Shift' : 'Alt'));
		if (!key || key === '-') {
			// Modifiers alone ("⌘-click", "⌘ / Ctrl"): only their names.
			const only = formatShortcut(`${names.join('-')}-x`, platform, locale).replace(/\+X$/, '');
			return only + (key ?? '');
		}
		return formatShortcut([...names, GLYPH_KEY[key] ?? key].join('-'), platform, locale);
	});
}
