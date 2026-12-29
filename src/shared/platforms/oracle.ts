import type { ServerPlatform } from './types';

/** Oracle Database 12c and newer (node-oracledb in thin mode: no Instant Client needed). */
export const oracle = {
	id: 'oracle',
	dialect: 'oracle',
	label: 'Oracle',
	icon: { hex: '#C74634' },
	kind: 'server',
	defaultPort: 1521,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['oracle'], style: 'uri' },
	form: { labels: { database: 'serviceName' }, databasePlaceholder: 'FREEPDB1' },
} as const satisfies ServerPlatform;
