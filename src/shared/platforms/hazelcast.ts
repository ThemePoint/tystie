import type { ServerPlatform } from './types';

/**
 * Hazelcast 4 and 5 through its official Node client (see main/drivers/hazelcast). The explorer lists
 * the cluster's data structures by kind (maps, replicated maps, queues, lists, sets, topics); the
 * console runs Hazelcast SQL (5.x with Jet on, on maps that have a mapping). The database field is the
 * cluster name; `members` lists more members. `routing` `one` talks to the given member only
 * (unisocket), for tunnels and members behind NAT.
 */
export const hazelcast = {
	id: 'hazelcast',
	dialect: 'hazelcast',
	highlight: 'standard',
	label: 'Hazelcast',
	icon: { hex: '#2160C0' },
	kind: 'server',
	defaultPort: 5701,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['hazelcast', 'hz'], style: 'uri' },
	form: {
		labels: { database: 'clusterName' },
		hostPlaceholder: 'localhost',
		databasePlaceholder: 'dev',
		extraFields: [
			{ param: 'members', label: 'moreMembers', placeholder: 'member2:5701, member3:5701' },
			{
				param: 'routing',
				label: 'hzRouting',
				options: [
					{ value: '', label: 'hzRoutingAll' },
					{ value: 'one', label: 'hzRoutingOne' },
				],
			},
		],
	},
} as const satisfies ServerPlatform;
