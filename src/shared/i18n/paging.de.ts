import type pagingEn from './paging.en';

/** Texte für Konsolen-Ergebnisse, die über einen offenen Cursor gelesen werden (siehe shared/cursors). */
const pagingDe: typeof pagingEn = {
	loadAll: 'Alle laden',
	limitAll: 'Alle (in Blöcken zu {n})',
	streaming: 'Weitere Zeilen werden geladen …',
	stop: 'Anhalten',
	cursorHint: 'Die nächsten Zeilen kommen aus dem offenen Cursor. Die Abfrage läuft nicht noch einmal.',
};

export default pagingDe;
