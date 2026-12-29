import type platformEn from './platform.en';

/** Texte, die unter Windows und Linux anders lauten. macOS nimmt die normalen Schlüssel (query.reveal, security.sleep.hint …). */
const platformDe: typeof platformEn = {
	reveal: {
		win32: 'Im Explorer zeigen',
		linux: 'Im Dateimanager zeigen',
	},
	sleepHint: {
		win32: 'Sperrt, sobald der Rechner schläft oder der Bildschirm gesperrt wird.',
		linux: 'Sperrt, sobald der Rechner in den Ruhezustand geht.',
	},
};

export default platformDe;
