import type editingEn from './editing.en';

/** Texte zum Bearbeiten von Ergebnissen: Rückgängig / Wiederholen, mehrere Zellen auf einmal, bearbeitbare Konsolenergebnisse. */
const editingDe: typeof editingEn = {
	undo: 'Rückgängig (⌘Z)',
	redo: 'Wiederholen (⇧⌘Z)',
	skipped: '1 Zelle übersprungen. Schlüssel und schreibgeschützte Spalten bleiben unverändert. | {n} Zellen übersprungen. Schlüssel und schreibgeschützte Spalten bleiben unverändert.',
	console: {
		editable: 'Bearbeitbar',
		editableHint: 'Das Ergebnis kommt aus der Tabelle {table} mit Primärschlüssel. Zeilen werden über {key} gefunden. Berechnete und umbenannte Spalten bleiben schreibgeschützt.',
		readOnlyColumns: '1 Spalte schreibgeschützt | {n} Spalten schreibgeschützt',
		readOnly: 'Nur lesen',
		reasons: {
			statement: 'Bearbeitbar sind nur einfache SELECTs aus einer Tabelle, ohne JOIN, UNION oder Unterabfragen.',
			grouped: 'Gruppierte oder zusammengefasste Ergebnisse (GROUP BY, DISTINCT, Aggregat- oder Fensterfunktionen) sind nicht bearbeitbar.',
			table: 'Die Struktur der Tabelle ließ sich nicht laden.',
			noPrimaryKey: 'Die Tabelle {table} hat keinen Primärschlüssel.',
			keyMissing: 'Der Primärschlüssel fehlt im Ergebnis: {columns}. Nimm diese Spalten unter ihrem eigenen Namen auf.',
			view: '{table} ist eine View.',
			route: 'Über die Data API lassen sich keine Zeilen ändern.',
			connection: 'Die Verbindung ist schreibgeschützt.',
			transaction: 'Diese Konsole hält eine offene Transaktion. Erst Commit oder Rollback, dann lassen sich Zellen bearbeiten.',
		},
	},
};

export default editingDe;
