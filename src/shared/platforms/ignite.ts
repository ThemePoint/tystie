import type { ServerPlatform } from './types';

/**
 * Apache Ignite 2.x over the thin client protocol (see main/drivers/ignite). SQL schemas with their
 * tables, system views in SYS and the key-value caches without a table; the console runs Ignite SQL.
 * The database field is the default SQL schema (PUBLIC); `nodes` lists more nodes. Ignite 3 speaks
 * another protocol and is not supported.
 */
export const ignite = {
	id: 'ignite',
	dialect: 'ignite',
	highlight: 'standard',
	label: 'Apache Ignite',
	icon: { hex: '#E5372B' },
	kind: 'server',
	defaultPort: 10800,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['ignite'], style: 'uri' },
	form: {
		labels: { database: 'sqlSchema' },
		hostPlaceholder: 'localhost',
		databasePlaceholder: 'PUBLIC',
		extraFields: [{ param: 'nodes', label: 'moreNodes', placeholder: 'node2:10800, node3:10800' }],
	},
} as const satisfies ServerPlatform;
