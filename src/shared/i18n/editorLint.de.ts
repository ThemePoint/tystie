import type editorLintEn from './editorLint.en';

/** Texte der Warnungen, die der SQL-Editor beim Tippen zeigt (siehe shared/sqlLint). */
const editorLintDe: typeof editorLintEn = {
	noWhere: '{verb} ohne WHERE ändert jede Zeile der Tabelle.',
	eqNull: 'Ein Vergleich mit {op} NULL ist nie wahr. Besser {fix}.',
	fixEqNull: 'Durch {fix} ersetzen',
	selectStarJoin: 'SELECT * mit Join liefert die Spalten aller Tabellen, Namen können doppelt vorkommen.',
	cartesian: 'Keine Join-Bedingung für {name}: jede Zeile wird mit jeder kombiniert.',
	crossJoin: 'CROSS JOIN: jede Zeile wird mit jeder Zeile von {name} kombiniert.',
	notInSubquery: 'NOT IN mit Unterabfrage findet keine Zeilen mehr, sobald die Unterabfrage ein NULL liefert. NOT EXISTS hat dieses Problem nicht.',
	unknownTable: '{name} ist nicht im Katalog dieser Connection.',
	setting: 'Warnungen im Editor',
	settingHint: 'Markiert riskantes SQL beim Tippen, etwa UPDATE ohne WHERE oder = NULL.',
};

export default editorLintDe;
