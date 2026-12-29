import type { ServerPlatform } from './types';

/** Valkey: the open-source fork of Redis 7.2, same commands and ACLs. */
export const valkey = {
	id: 'valkey',
	dialect: 'redis',
	variantOf: 'redis',
	sameServer: true,
	label: 'Valkey',
	icon: { hex: '#6983FF' },
	kind: 'server',
	defaultPort: 6379,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['valkey', 'valkeys'], style: 'uri' },
	form: { labels: { database: 'databaseNumber' }, databasePlaceholder: '0' },
} as const satisfies ServerPlatform;
