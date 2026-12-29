import en from './en';
import de from './de';

/** To add a language: create `xx.ts` typed as `typeof en`, add it here and to LOCALE_NAMES. */
export const messages = { en, de };

export type Locale = keyof typeof messages;
export type MessageSchema = typeof en;

export const DEFAULT_LOCALE: Locale = 'en';

/** Each language in its own name, for the language picker. */
export const LOCALE_NAMES: Record<Locale, string> = {
	en: 'English',
	de: 'Deutsch',
};

export const isLocale = (value: unknown): value is Locale => typeof value === 'string' && value in messages;
