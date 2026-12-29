import type paramsEn from './params.en';

/** Texte der Abfrageparameter: das Formular eines Konsolenlaufs und die Wertvariablen von Views. */
const paramsDe: typeof paramsEn = {
	title: 'Parameter',
	hint: 'Die Werte bindet der Treiber, sie werden nicht ins SQL geschrieben.',
	run: 'Ausführen',
	explain: 'Erklären',
	cancel: 'Abbrechen',
	type: 'Typ von {name}',
	nullValue: 'NULL',
	sets: {
		add: 'Weiterer Wert',
		addHint: 'Die Abfrage läuft dann einmal pro Wert. Eine eingefügte Liste wie 5, 7, 12 wird zu einzelnen Werten.',
		hint: 'Läuft {n}-mal, einmal pro Wert',
		placeholder: 'Wert {n}',
		value: '{name}, Lauf {n}',
		remove: 'Diesen Wert entfernen',
		readOnly: 'Mehrere Werte gehen nur mit lesenden Abfragen. Eine Änderung würde sonst mehrfach ausgeführt.',
	},
	types: { text: 'Text', number: 'Zahl', datetime: 'Datum/Zeit', boolean: 'Wahrheitswert', null: 'NULL', list: 'Liste' },
	placeholders: { text: 'Text', number: '0', datetime: 'JJJJ-MM-TT HH:MM', list: 'a, b, c' },
	invalid: { number: 'Keine Zahl', datetime: 'JJJJ-MM-TT oder JJJJ-MM-TT HH:MM', boolean: 'true oder false' },
	typed: {
		kinds: { text: 'Text', number: 'Zahl', date: 'Datum', datetime: 'Datum und Zeit', choice: 'Auswahl', schema: 'Schema', table: 'Tabelle', column: 'Spalte' },
		choose: 'Auswählen',
		pick: 'Bitte einen Wert wählen',
		notChoice: 'Steht nicht in der Auswahl',
		notInCatalog: 'Gibt es in dieser Verbindung nicht',
		noColumns: 'Erst die Tabelle wählen',
	},
	variables: {
		kind: 'Art',
		kinds: { connection: 'Verbindung', text: 'Text', number: 'Zahl', date: 'Datum', dateRange: 'Zeitraum', select: 'Auswahl' },
		hint: 'Wertvariablen werden zu Eingabefeldern in der Werkzeugleiste. Widgets nutzen sie in ihrem SQL als :name, einen Zeitraum als :name_from und :name_to. Die Werte werden als Parameter gebunden.',
		use: 'Im SQL: {params}',
		defaultValue: 'Startwert',
		from: 'Von',
		to: 'Bis',
		choices: 'Auswahlwerte',
		choicesHint: 'Ein Wert pro Zeile',
		needsChoices: 'Füge mindestens einen Auswahlwert hinzu.',
		badDefault: 'Der Startwert passt nicht zur Art.',
		rangeTaken: 'Ein Zeitraum belegt {names}. Einer davon ist schon eine Variable.',
		usedInSql: 'Im SQL von 1 Widget genutzt | Im SQL von {n} Widgets genutzt',
		usedInSqlBlock: 'Widgets nutzen eine entfernte Variable noch in ihrem SQL. Ändere zuerst das SQL.',
		empty: 'leer',
	},
};

export default paramsDe;
