import { createI18n } from 'vue-i18n';
import { DEFAULT_LOCALE, messages, type Locale, type MessageSchema } from '../shared/i18n';

// The chosen language lives in config.json (preferences.locale); main.ts applies it before mounting.
const i18n = createI18n<[MessageSchema], Locale, false>({
	legacy: false,
	locale: DEFAULT_LOCALE,
	fallbackLocale: DEFAULT_LOCALE,
	messages,
});

/** Switches the UI language without saving it. */
export function applyLocale(locale: Locale): void {
	i18n.global.locale.value = locale;
	document.documentElement.lang = locale;
}

/** Switches the UI language and saves it in config.json. */
export async function setLocale(locale: Locale): Promise<void> {
	applyLocale(locale);
	await window.api.preferences.update({ locale });
}

export default i18n;
