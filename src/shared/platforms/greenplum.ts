import type { ServerPlatform } from './types';

/** Greenplum 7 (PostgreSQL 12 inside): PostgreSQL's driver and catalog. */
export const greenplum = {
	id: 'greenplum',
	dialect: 'postgres',
	label: 'Greenplum',
	icon: { hex: '#3D8B5F' },
	kind: 'server',
	defaultPort: 5432,
	authMethods: ['password', 'pgpass', 'none'],
	cloudProviders: [],
	url: { schemes: ['greenplum'], style: 'uri' },
} as const satisfies ServerPlatform;
