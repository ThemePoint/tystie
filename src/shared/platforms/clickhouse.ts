import type { ServerPlatform } from './types';

/** ClickHouse over its HTTP interface (8123, or 8443 with `secure=true`). */
export const clickhouse = {
	id: 'clickhouse',
	dialect: 'clickhouse',
	label: 'ClickHouse',
	icon: { hex: '#E8B500', path: 'M21.333 10H24v4h-2.667ZM16 1.335h2.667v21.33H16Zm-5.333 0h2.666v21.33h-2.666ZM0 22.665V1.335h2.667v21.33zm5.333-21.33H8v21.33H5.333Z' },
	kind: 'server',
	defaultPort: 8123,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['clickhouse', 'ch'], style: 'uri' },
} as const satisfies ServerPlatform;
