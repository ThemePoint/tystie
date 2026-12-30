import type { ServerPlatform } from './types';

/**
 * Databases that speak MySQL's protocol but are their own servers: the mysql driver with what the
 * product adds (main/drivers/mysqlCompatible). StarRocks and Doris: the FE's query port 9030, user root.
 */

/** StarRocks: external catalogs, partitions and buckets, FE/BE nodes, loads. */
export const starrocks = {
	id: 'starrocks',
	dialect: 'mysql',
	variantOf: 'mysql',
	highlight: 'starrocks',
	label: 'StarRocks',
	icon: { hex: '#E9573F' },
	kind: 'server',
	defaultPort: 9030,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['starrocks'], style: 'uri' },
	form: { databasePlaceholder: 'optional' },
} as const satisfies ServerPlatform;

/** Apache Doris: same lineage as StarRocks (catalogs, partitions, buckets, FE/BE, loads). */
export const doris = {
	id: 'doris',
	dialect: 'mysql',
	variantOf: 'mysql',
	highlight: 'starrocks',
	label: 'Apache Doris',
	icon: {
		hex: '#444FD9',
		path: '',
	},
	kind: 'server',
	defaultPort: 9030,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['doris'], style: 'uri' },
	form: { databasePlaceholder: 'optional' },
} as const satisfies ServerPlatform;

/**
 * Vitess through vtgate's MySQL port (15306 in vttestserver): keyspaces are the databases, with their
 * shards and VSchema. `vtctld`: vtctld's HTTP address for tablet health (optional).
 */
export const vitess = {
	id: 'vitess',
	dialect: 'mysql',
	variantOf: 'mysql',
	label: 'Vitess',
	icon: {
		hex: '#F16728',
		path: '',
	},
	kind: 'server',
	defaultPort: 15306,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['vitess'], style: 'uri' },
	form: { labels: { database: 'keyspace' }, databasePlaceholder: 'optional', extraFields: [{ param: 'vtctld', label: 'vtctld', placeholder: 'http://vtctld:15000' }] },
} as const satisfies ServerPlatform;
