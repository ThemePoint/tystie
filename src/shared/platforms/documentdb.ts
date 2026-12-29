import type { ServerPlatform } from './types';

/** Amazon DocumentDB: speaks the MongoDB protocol; TLS on (Amazon's CA is in Node's store), no retryable writes. */
export const documentdb = {
	id: 'documentdb',
	dialect: 'mongodb',
	label: 'Amazon DocumentDB',
	icon: { hex: '#C925D1' },
	kind: 'server',
	defaultPort: 27017,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['documentdb', 'docdb'], style: 'uri' },
	form: { hostPlaceholder: 'cluster.cluster-xxxx.eu-central-1.docdb.amazonaws.com' },
} as const satisfies ServerPlatform;
