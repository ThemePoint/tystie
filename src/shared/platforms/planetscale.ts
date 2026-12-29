import type { ServerPlatform } from './types';

/** PlanetScale: MySQL through Vitess; TLS is required, no triggers, foreign keys only when enabled. */
export const planetscale = {
	id: 'planetscale',
	dialect: 'mysql',
	variantOf: 'mysql',
	label: 'PlanetScale',
	icon: {
		hex: '#000000',
		path: 'M0 12C0 5.373 5.373 0 12 0c4.873 0 9.067 2.904 10.947 7.077l-15.87 15.87a11.981 11.981 0 0 1-1.935-1.099L14.99 12H12l-8.485 8.485A11.962 11.962 0 0 1 0 12Zm12.004 12L24 12.004C23.998 18.628 18.628 23.998 12.004 24Z',
	},
	kind: 'server',
	defaultPort: 3306,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['planetscale'], style: 'uri', hosts: ['.psdb.cloud'] },
	form: { hostPlaceholder: 'aws.connect.psdb.cloud' },
} as const satisfies ServerPlatform;
