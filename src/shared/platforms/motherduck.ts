import type { ServerPlatform } from './types';

/**
 * MotherDuck: DuckDB in the cloud, opened by the bundled DuckDB as `md:<database>` with an access
 * token. DuckDB downloads its motherduck extension on first use (needs internet once). No host to
 * choose, no TLS or tunnel settings (the extension talks to api.motherduck.com itself).
 */
export const motherduck = {
	id: 'motherduck',
	dialect: 'duckdb',
	variantOf: 'duckdb',
	label: 'MotherDuck',
	icon: {
		hex: '#FF9538',
		path: 'M12 0C5.363 0 0 5.363 0 12s5.363 12 12 12 12-5.363 12-12S18.637 0 12 0zM9.502 7.03a4.974 4.974 0 0 1 4.97 4.97 4.974 4.974 0 0 1-4.97 4.97A4.974 4.974 0 0 1 4.532 12a4.974 4.974 0 0 1 4.97-4.97zm6.563 3.183h2.351c.98 0 1.787.782 1.787 1.762s-.807 1.789-1.787 1.789h-2.351v-3.551z',
	},
	kind: 'server',
	defaultPort: 443,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['md', 'motherduck'], style: 'uri' },
	form: {
		fixedHost: { host: 'api.motherduck.com', port: 443 },
		labels: { password: 'token', database: 'motherduckDatabase' },
		authLabels: { password: 'token' },
		hideUser: true,
		databasePlaceholder: 'my_db',
	},
} as const satisfies ServerPlatform;
