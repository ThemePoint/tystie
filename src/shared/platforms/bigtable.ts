import type { ServerPlatform } from './types';

/**
 * Google Cloud Bigtable through its gRPC API (see main/drivers/bigtable): instances are the schemas,
 * tables the tables, opened in the row browser (shared/bigtable), no query language. The database is
 * the project. Logs in with the Google account (application default credentials), a service account
 * key (JSON, kept in the vault) or not at all for the emulator (its host in a field or
 * BIGTABLE_EMULATOR_HOST). `instance` narrows the explorer to one instance (needed for the emulator,
 * which has no instance list), `appProfile` picks the app profile reads and writes go through.
 */
export const bigtable = {
	id: 'bigtable',
	dialect: 'bigtable',
	highlight: 'standard',
	label: 'Google Cloud Bigtable',
	icon: {
		hex: '#669DF6',
		// Drawn for tystie (24×24): a hexagon with rows and a key column, after Bigtable's own mark.
		path: 'M12 1.5 21.1 6.75v10.5L12 22.5 2.9 17.25V6.75zm0 2.31L4.9 7.9v8.2L12 20.19l7.1-4.09V7.9zM8 8.5h1.75v1.75H8zm3 0h5v1.75h-5zM8 11.13h1.75v1.75H8zm3 0h5v1.75h-5zM8 13.75h1.75v1.75H8zm3 0h5v1.75h-5z',
	},
	kind: 'server',
	defaultPort: 443,
	authMethods: ['google-iam', 'password', 'none'],
	cloudProviders: [],
	url: { schemes: ['bigtable'], style: 'uri' },
	form: {
		labels: { database: 'project', password: 'serviceAccountKey' },
		authLabels: { password: 'serviceAccountKey', none: 'emulatorNoAuth' },
		databasePlaceholder: 'my-gcp-project',
		fixedHost: { host: 'bigtable.googleapis.com', port: 443 },
		hideUser: true,
		extraFields: [
			{ param: 'instance', label: 'bigtableInstance', placeholder: 'optional' },
			{ param: 'appProfile', label: 'bigtableAppProfile', placeholder: 'default', auth: ['google-iam', 'password'] },
			{ param: 'emulatorHost', label: 'emulatorHost', placeholder: 'localhost:8086', auth: ['none'] },
		],
	},
} as const satisfies ServerPlatform;
