import type textEditEn from './textEdit.en';

/** Texte zum Bearbeiten der Textansicht einer Tabelle (JSON, CSV, TSV) und Übernehmen als ungespeicherte Änderungen. */
const textEditDe: typeof textEditEn = {
	hint: 'Bearbeitbar. Übernehmen merkt die Änderungen vor, geschrieben wird erst beim Speichern.',
	loadedOnly: 'Es zählen nur die {n} geladenen Zeilen. Zeilen anderer Seiten bleiben unberührt.',
	formats: 'Bearbeiten lassen sich hier JSON, CSV und TSV.',
	apply: 'Übernehmen',
	reset: 'Zurücksetzen',
	resetHint: 'Zurück zu den Zeilen, wie sie sind',
	problems: 'Nicht übernommen. Es wurde nichts geändert.',
	more: '{n} weitere',
	line: 'Zeile {line}',
	missing: '1 Zeile fehlt im Text. | {n} Zeilen fehlen im Text.',
	markDelete: 'Löschen vormerken',
	keep: 'Behalten',
	applied: '1 Änderung vorgemerkt. | {n} Änderungen vorgemerkt.',
	nothing: 'Keine Änderungen.',
	ignored: '1 Änderung an Schlüssel- oder schreibgeschützten Spalten ignoriert. | {n} Änderungen an Schlüssel- oder schreibgeschützten Spalten ignoriert.',
	showGrid: 'Im Raster ansehen',
	dismiss: 'Schließen',
	reasons: {
		jsonSyntax: 'Ungültiges JSON.',
		jsonNotArray: 'Erwartet wird ein Array von Objekten, eines je Zeile.',
		jsonNotObject: 'Jeder Eintrag muss ein Objekt mit den Spaltennamen als Schlüssel sein.',
		jsonDuplicateKey: 'Die Spalte {column} kommt in diesem Objekt doppelt vor.',
		csvQuote: 'Das hier geöffnete Anführungszeichen wird nicht geschlossen.',
		csvStray: 'Unerwartetes Anführungszeichen. Setze den ganzen Wert in Anführungszeichen und verdopple die inneren.',
		header: 'Die erste Zeile muss die Spalten nennen.',
		fieldCount: '{found} Werte, die Kopfzeile hat {expected}.',
		duplicateColumn: 'Die Spalte {column} steht doppelt in der Kopfzeile.',
		unknownColumn: 'Unbekannte Spalte {column}.',
		duplicateKey: 'Der Schlüssel {key} kommt mehrfach vor.',
		missingKey: 'Der Schlüssel {columns} fehlt. Die Tabelle erzeugt ihn nicht selbst.',
		type: '„{value}“ passt nicht zu {column} ({type}).',
		option: '„{value}“ ist kein erlaubter Wert für {column}.',
		notNull: '{column} darf nicht NULL sein.',
		required: 'Eine neue Zeile braucht einen Wert für {column}.',
	},
};

export default textEditDe;
