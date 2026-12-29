import type { ServerPlatform } from './types';

/** YugabyteDB YSQL: PostgreSQL's protocol and catalog on a distributed store; not every ALTER TABLE works. */
export const yugabytedb = {
	id: 'yugabytedb',
	dialect: 'postgres',
	variantOf: 'postgres',
	label: 'YugabyteDB',
	icon: { hex: '#FF6E42' },
	kind: 'server',
	defaultPort: 5433,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['yugabytedb', 'yugabyte'], style: 'uri', hosts: ['.aws.yugabyte.cloud', '.gcp.yugabyte.cloud', '.azure.yugabyte.cloud'] },
	form: { databasePlaceholder: 'yugabyte' },
} as const satisfies ServerPlatform;
