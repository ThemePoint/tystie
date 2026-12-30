import type { ServerPlatform } from './types';

/**
 * Memcached over its text protocol (see main/drivers/memcached): one server per connection. Keys are
 * listed with `lru_crawler metadump` (1.4.31 and later), on older servers partly with `stats cachedump`.
 * The `password` login is the text protocol's authentication (an `-Y` auth file, 1.5.15 and later).
 * TLS from 1.5.13 on (a server built with it and started with `-Z`).
 */
export const memcached = {
	id: 'memcached',
	dialect: 'kvstore',
	label: 'Memcached',
	icon: { hex: '#5B8C3A' },
	kind: 'server',
	defaultPort: 11211,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['memcached', 'memcache'], style: 'uri' },
	form: { hostPlaceholder: 'localhost', hideDatabase: true },
} as const satisfies ServerPlatform;
