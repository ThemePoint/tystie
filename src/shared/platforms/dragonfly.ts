import type { ServerPlatform } from './types';

/** Dragonfly: speaks Redis' protocol and commands (no modules), with its own ACLs. */
export const dragonfly = {
	id: 'dragonfly',
	dialect: 'redis',
	variantOf: 'redis',
	label: 'Dragonfly',
	icon: { hex: '#7B61FF' },
	kind: 'server',
	defaultPort: 6379,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['dragonfly'], style: 'uri', hosts: ['.dragonflydb.cloud'] },
	form: { labels: { database: 'databaseNumber' }, databasePlaceholder: '0' },
} as const satisfies ServerPlatform;
