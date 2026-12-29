import type { ServerPlatform } from './types';

/**
 * BullMQ: a Redis connection that shows only the job queues (see main/drivers/bullmq), no key groups.
 * The queues live in the numbered databases (db0, …); `prefix` narrows them to one BullMQ prefix.
 */
export const bullmq = {
	id: 'bullmq',
	dialect: 'redis',
	label: 'BullMQ',
	icon: {
		hex: '#E8463A',
		// Three jobs in a queue, the first one running.
		path: 'M3 4.5A1.5 1.5 0 0 1 4.5 3h15A1.5 1.5 0 0 1 21 4.5v3A1.5 1.5 0 0 1 19.5 9h-15A1.5 1.5 0 0 1 3 7.5zM3 11.25A1.5 1.5 0 0 1 4.5 9.75h11A1.5 1.5 0 0 1 17 11.25v1.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 12.75zm0 6.75a1.5 1.5 0 0 1 1.5-1.5h7a1.5 1.5 0 0 1 1.5 1.5v1.5a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 18.75z',
	},
	kind: 'server',
	defaultPort: 6379,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['redis', 'rediss'], style: 'uri' },
	form: { labels: { database: 'databaseNumber' }, databasePlaceholder: '0', extraFields: [{ param: 'prefix', label: 'queuePrefix', placeholder: 'bull' }] },
} as const satisfies ServerPlatform;
