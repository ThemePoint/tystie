import type { ServerPlatform } from './types';

/**
 * Databases that speak PostgreSQL's wire protocol but are their own servers (no `sameServer`: each
 * feature of PostgreSQL opts them in on its own). The pg driver with a catalog per product
 * (main/drivers/pgCompatible), plus what the product adds on the overview (see shared/platformInfo).
 */

/** QuestDB: time series over pg wire (8812, admin/quest). No pg_index or sizes: its own tables() and partitions. */
export const questdb = {
	id: 'questdb',
	dialect: 'postgres',
	variantOf: 'postgres',
	highlight: 'questdb',
	label: 'QuestDB',
	icon: { hex: '#D14671' },
	kind: 'server',
	defaultPort: 8812,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['questdb'], style: 'uri', hosts: ['.questdb.net', '.questdb.com'] },
	form: { databasePlaceholder: 'qdb' },
} as const satisfies ServerPlatform;

/** CrateDB: distributed SQL on Lucene, PostgreSQL protocol on 5432 (user crate). Schemas, shards and the cluster. */
export const cratedb = {
	id: 'cratedb',
	dialect: 'postgres',
	variantOf: 'postgres',
	highlight: 'cratedb',
	label: 'CrateDB',
	icon: {
		hex: '#009DC7',
		path: '',
	},
	kind: 'server',
	defaultPort: 5432,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['crate', 'cratedb'], style: 'uri', hosts: ['.cratedb.net'] },
	form: { databasePlaceholder: 'doc' },
} as const satisfies ServerPlatform;

/** Materialize: incrementally maintained views over pg wire (6875, user materialize). Sources, sinks, clusters. */
export const materialize = {
	id: 'materialize',
	dialect: 'postgres',
	variantOf: 'postgres',
	highlight: 'streaming',
	label: 'Materialize',
	icon: { hex: '#472F85' },
	kind: 'server',
	defaultPort: 6875,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['materialize'], style: 'uri', hosts: ['.materialize.cloud'] },
	form: { databasePlaceholder: 'materialize' },
} as const satisfies ServerPlatform;

/** RisingWave: streaming database over pg wire (4566, user root, database dev). Sources, sinks, streaming jobs. */
export const risingwave = {
	id: 'risingwave',
	dialect: 'postgres',
	variantOf: 'postgres',
	highlight: 'streaming',
	label: 'RisingWave',
	icon: { hex: '#005EEC' },
	kind: 'server',
	defaultPort: 4566,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['risingwave'], style: 'uri', hosts: ['.risingwave.cloud'] },
	form: { databasePlaceholder: 'dev' },
} as const satisfies ServerPlatform;

/** ParadeDB: PostgreSQL with pg_search (BM25 indexes, the @@@ operator). Everything of PostgreSQL applies. */
export const paradedb = {
	id: 'paradedb',
	dialect: 'postgres',
	variantOf: 'postgres',
	sameServer: true,
	label: 'ParadeDB',
	icon: { hex: '#E8A33D' },
	kind: 'server',
	defaultPort: 5432,
	authMethods: ['password', 'pgpass', 'none'],
	cloudProviders: [],
	url: { schemes: ['paradedb'], style: 'uri' },
} as const satisfies ServerPlatform;
