/** Command line tools of the tunnels and the cloud import (kubectl, aws, gcloud, az): settings and hints. */
const cliToolsEn = {
	subtitle: 'Programs used for backups, tunnels and the cloud import. tystie finds them by itself, a path set here takes precedence.',
	group: 'Cloud and tunnels',
	uses: {
		kubectl: 'kubectl port-forward',
		aws: 'AWS SSM, AWS import',
		'session-manager-plugin': 'AWS SSM',
		gcloud: 'Google IAP, GKE, Google Cloud import',
		az: 'Azure import',
	},
	/** A custom path that can not be used, and nothing else was found. */
	customPathUnusable: 'The path set for {tool} can not be used ({reason}).',
	noVersion: 'Version unknown',
	missing: '{tools} missing | {tools} missing',
	installNotes: {
		gcloudRepo: "The Google Cloud CLI comes from Google's own package repository. Add it first.",
		azRepo: "The Azure CLI comes from Microsoft's own package repository. Add it first.",
	},
	and: ' and ',
	open: 'Open tools',
	/** Below the tunnel picker when a tool is missing. */
	saveAnyway: 'Saving works anyway. Connecting needs the tool installed. | Saving works anyway. Connecting needs the tools installed.',
	/** Connecting failed because a tool is missing. */
	connectMissing: '{tool} is missing on this computer.',
	leave: {
		title: 'Open settings?',
		message: 'This closes the dialog. Input not saved yet is lost.',
		confirm: 'Close and open',
		cancel: 'Stay here',
	},
};

export default cliToolsEn;
