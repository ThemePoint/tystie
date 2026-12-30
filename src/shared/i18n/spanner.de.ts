/** Google Cloud Spanner: die Übersichtskarte der Instanzen und Datenbanken (siehe SpannerInstanceCard.vue). */
const spannerDe = {
	title: 'Spanner-Instanzen',
	refresh: 'Aktualisieren',
	loading: 'Instanzen werden gelesen …',
	unavailable: 'Die Instanzen konnten nicht gelesen werden.',
	instance: 'Instanz',
	config: 'Konfiguration',
	capacity: 'Rechenkapazität',
	state: 'Zustand',
	database: 'Datenbank',
	dialect: 'Dialekt',
	retention: 'Versionsaufbewahrung',
	dropProtection: 'Löschschutz',
	on: 'an',
	off: 'aus',
	nodes: '{n} Knoten | {n} Knoten',
	units: '{n} Processing Units',
	noInstances: 'Dieses Projekt hat keine Spanner-Instanz.',
	emulator: 'Der Emulator hat keine Rechenkapazität und keine Backups.',
	attention: {
		instanceState: 'Instanz {name} ist {state}',
		databaseState: 'Datenbank {name} ist {state}',
		noDropProtection: 'Löschschutz ist für {n} Datenbank aus | Löschschutz ist für {n} Datenbanken aus',
		smallInstance: 'Instanz {name} hat weniger als einen Knoten ({units} Processing Units). Sie ist für kleine Lasten gedacht.',
	},
};

export default spannerDe;
