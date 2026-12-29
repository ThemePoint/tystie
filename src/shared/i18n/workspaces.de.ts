import type workspacesEn from './workspaces.en';

/** Zuletzt offene Tabs je Connection und benannte Arbeitsstände. */
const workspacesDe: typeof workspacesEn = {
	menu: 'Arbeitsstände',
	save: 'Arbeitsstand speichern …',
	manage: 'Arbeitsstände verwalten …',
	none: 'Noch keine Arbeitsstände',
	saveTitle: 'Arbeitsstand speichern',
	name: 'Name',
	namePlaceholder: 'z. B. Release prüfen',
	contents: 'keine Tabs | {n} Tab | {n} Tabs',
	withSplit: 'mit geteilter Ansicht',
	replaces: 'Ersetzt den gespeicherten Arbeitsstand gleichen Namens.',
	saveAction: 'Speichern',
	cancel: 'Abbrechen',
	close: 'Schließen',
	saved: 'Arbeitsstand „{name}“ gespeichert',
	restored: 'Arbeitsstand „{name}“ geöffnet',
	skipped: 'Übersprungen, nicht mehr da: {list}',
	keptHeld: 'Tabs mit offener Transaktion bleiben offen.',
	more: '+{n}',
	/** Names for skipped tabs that carry none. */
	missing: {
		connection: 'Tab einer gelöschten Connection',
		console: 'Konsole',
		file: 'Datei',
		virtual: 'virtuelle View',
		board: 'View',
		table: 'Tabelle',
	},
	manageTitle: 'Arbeitsstände',
	open: 'Öffnen',
	rename: 'Umbenennen',
	delete: 'Löschen',
	deleteTitle: '„{name}“ löschen?',
	deleteMessage: 'Nur der gespeicherte Arbeitsstand wird entfernt. Konsolen und Tabellen bleiben.',
	updated: 'gespeichert {date}',
	recentRestored: '{n} Tab von „{name}“ wieder geöffnet | {n} Tabs von „{name}“ wieder geöffnet',
	nameTaken: 'Ein Arbeitsstand mit diesem Namen existiert schon',
};

export default workspacesDe;
