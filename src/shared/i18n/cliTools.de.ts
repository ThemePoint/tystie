import type cliToolsEn from './cliTools.en';

/** Kommandozeilen-Werkzeuge für Tunnel und Cloud-Import (kubectl, aws, gcloud, az): Einstellungen und Hinweise. */
const cliToolsDe: typeof cliToolsEn = {
	subtitle: 'Programme für Backups, Tunnel und den Cloud-Import. tystie findet sie selbst, ein hier eingetragener Pfad hat Vorrang.',
	group: 'Cloud und Tunnel',
	uses: {
		kubectl: 'kubectl port-forward',
		aws: 'AWS SSM, AWS-Import',
		'session-manager-plugin': 'AWS SSM',
		gcloud: 'Google IAP, GKE, Google-Cloud-Import',
		az: 'Azure-Import',
	},
	/** Eigener Pfad nicht nutzbar, und sonst wurde nichts gefunden. */
	customPathUnusable: 'Der eingestellte Pfad für {tool} ist nicht nutzbar ({reason}).',
	noVersion: 'Version unbekannt',
	missing: '{tools} fehlt | {tools} fehlen',
	installNotes: {
		gcloudRepo: 'Die Google Cloud CLI kommt aus Googles eigener Paketquelle. Richte sie zuerst ein.',
		azRepo: 'Die Azure CLI kommt aus Microsofts eigener Paketquelle. Richte sie zuerst ein.',
	},
	and: ' und ',
	open: 'Werkzeuge öffnen',
	/** Unter der Tunnel-Auswahl, wenn ein Werkzeug fehlt. */
	saveAnyway: 'Speichern geht trotzdem. Zum Verbinden muss das Werkzeug installiert sein. | Speichern geht trotzdem. Zum Verbinden müssen die Werkzeuge installiert sein.',
	/** Verbindung fehlgeschlagen, weil ein Werkzeug fehlt. */
	connectMissing: '{tool} fehlt auf diesem Rechner.',
	leave: {
		title: 'Einstellungen öffnen?',
		message: 'Der Dialog wird dafür geschlossen. Noch nicht gespeicherte Eingaben gehen verloren.',
		confirm: 'Schließen und öffnen',
		cancel: 'Hier bleiben',
	},
};

export default cliToolsDe;
