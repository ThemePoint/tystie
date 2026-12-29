import type { ServerPlatform } from './types';

/** Google AlloyDB: PostgreSQL, reached on its private or public IP; TLS on by default. */
export const alloydb = {
	id: 'alloydb',
	dialect: 'postgres',
	variantOf: 'postgres',
	sameServer: true,
	label: 'AlloyDB',
	icon: { hex: '#4285F4' },
	kind: 'server',
	defaultPort: 5432,
	authMethods: ['password', 'pgpass'],
	cloudProviders: [],
	url: { schemes: ['alloydb'], style: 'uri' },
	form: { hostPlaceholder: '10.0.0.5', databasePlaceholder: 'postgres' },
} as const satisfies ServerPlatform;
