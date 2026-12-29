import type { ServerPlatform } from './types';

/** Amazon Redshift: PostgreSQL's protocol, its own catalog and SQL extensions. */
export const redshift = {
	id: 'redshift',
	dialect: 'postgres',
	formatter: 'redshift',
	label: 'Amazon Redshift',
	icon: { hex: '#8C4FFF' },
	kind: 'server',
	defaultPort: 5439,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['redshift'], style: 'uri' },
} as const satisfies ServerPlatform;
