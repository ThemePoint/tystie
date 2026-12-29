import type { ServerPlatform } from './types';

/** Neon: serverless PostgreSQL; TLS is required, the endpoint is told by the host name (SNI). */
export const neon = {
	id: 'neon',
	dialect: 'postgres',
	variantOf: 'postgres',
	sameServer: true,
	label: 'Neon',
	icon: {
		hex: '#34D59A',
		path: 'M24 0V24l-9.365-8.045V24H0V0ZM2.942 21.087h8.751V9.563l9.365 8.204V2.919L2.942 2.914Z',
	},
	kind: 'server',
	defaultPort: 5432,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['neon'], style: 'uri', hosts: ['.neon.tech'] },
	form: { hostPlaceholder: 'ep-xxxx.eu-central-1.aws.neon.tech', databasePlaceholder: 'neondb' },
} as const satisfies ServerPlatform;
