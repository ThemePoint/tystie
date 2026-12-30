import type { ServerPlatform } from './types';

/**
 * Google Cloud Spanner through its REST API (see main/drivers/spanner). The project is the
 * connection's database, every database of its instances one schema (`instance.database`, named
 * schemas as `instance.database.schema`). GoogleSQL is the console's dialect; PostgreSQL-dialect
 * databases take their own SQL (the driver turns backtick names into double quotes there). Logs in
 * with the Google account (gcloud ADC) or a service account key; without a login it talks plain HTTP
 * to the emulator's REST port (9020) at the host.
 */
export const spanner = {
	id: 'spanner',
	dialect: 'bigquery',
	highlight: 'standard',
	formatter: 'bigquery',
	label: 'Google Cloud Spanner',
	icon: {
		hex: '#4285F4',
		path: 'M12 9.06 7.944 6.864V2.388L10.38.924v3.66l1.62.744 1.62-.744V.924l2.436 1.464v4.476L12 9.06zm-8.124 4.752L0 16.056v2.988l3.228-1.86 1.404.912.096 1.632-3.24 1.872 2.616 1.476 3.828-2.268-.132-4.596-3.924-2.4zm9.732-.9V8.758l-1.37.742-.238.129-.238-.13-1.37-.741v4.154l-3.613 2.09 1.282.783.231.142.008.27.046 1.612L12 15.696l3.595 2.079.045-1.59.008-.27.231-.142 1.301-.795-3.572-2.066zm7.164 4.272L24 19.044v-2.988L20.064 13.8l-3.924 2.4-.132 4.596 3.888 2.244 2.616-1.44-3.24-1.836.096-1.668 1.404-.912z',
	},
	kind: 'server',
	defaultPort: 443,
	authMethods: ['google-iam', 'password', 'none'],
	cloudProviders: [],
	url: { schemes: ['spanner'], style: 'uri' },
	form: {
		labels: { host: 'endpoint', database: 'project', password: 'serviceAccountKey' },
		authLabels: { password: 'serviceAccountKey', none: 'emulatorNoAuth' },
		hostPlaceholder: 'spanner.googleapis.com',
		databasePlaceholder: 'my-gcp-project',
		hideUser: true,
		extraFields: [
			{ param: 'instance', label: 'spannerInstance', placeholder: 'optional' },
			{ param: 'spannerDatabase', label: 'spannerDatabase', placeholder: 'optional' },
		],
	},
} as const satisfies ServerPlatform;
