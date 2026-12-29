import type { ServerPlatform } from './types';

/** Bolt with routing (clusters, Aura) or to one server; `+s` / `+ssc` come from the TLS settings. */
const protocolField = {
	param: 'protocol',
	label: 'boltProtocol',
	options: [
		{ value: 'neo4j', label: 'boltRouting' },
		{ value: 'bolt', label: 'boltDirect' },
	],
} as const;

/** Neo4j over Bolt: databases are schemas, node labels tables, relationship types views; queried in Cypher. */
export const neo4j = {
	id: 'neo4j',
	dialect: 'cypher',
	label: 'Neo4j',
	icon: {
		hex: '#4581C3',
		path: 'M9.629 13.227c-.593 0-1.139.2-1.58.533l-2.892-1.976a2.61 2.61 0 0 0 .101-.711 2.633 2.633 0 0 0-2.629-2.629A2.632 2.632 0 0 0 0 11.073a2.632 2.632 0 0 0 2.629 2.629c.593 0 1.139-.2 1.579-.533L7.1 15.145c-.063.226-.1.465-.1.711 0 .247.037.484.1.711l-2.892 1.976a2.608 2.608 0 0 0-1.579-.533A2.632 2.632 0 0 0 0 20.639a2.632 2.632 0 0 0 2.629 2.629 2.632 2.632 0 0 0 2.629-2.629c0-.247-.037-.485-.101-.711l2.892-1.976c.441.333.987.533 1.58.533a2.633 2.633 0 0 0 2.629-2.629c0-1.45-1.18-2.629-2.629-2.629ZM16.112.732c-4.72 0-7.888 2.748-7.888 8.082v3.802a3.525 3.525 0 0 1 3.071.008v-3.81c0-3.459 1.907-5.237 4.817-5.237s4.817 1.778 4.817 5.237v8.309H24V8.814C24 3.448 20.832.732 16.112.732Z',
	},
	kind: 'server',
	defaultPort: 7687,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['neo4j', 'neo4j+s', 'neo4j+ssc', 'bolt', 'bolt+s', 'bolt+ssc'], style: 'uri', hosts: ['.databases.neo4j.io'] },
	form: {
		databasePlaceholder: 'neo4j',
		extraFields: [
			protocolField,
			{
				param: 'authScheme',
				label: 'neo4jAuth',
				auth: ['password'],
				options: [
					{ value: 'basic', label: 'neo4jAuthBasic' },
					{ value: 'bearer', label: 'neo4jAuthBearer' },
				],
			},
		],
	},
} as const satisfies ServerPlatform;

/** Memgraph: Bolt and Cypher like Neo4j, through the same driver (one database, ids instead of elementIds). */
export const memgraph = {
	id: 'memgraph',
	dialect: 'cypher',
	label: 'Memgraph',
	icon: { hex: '#FB6E00' },
	kind: 'server',
	defaultPort: 7687,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['memgraph'], style: 'uri' },
	form: { hideDatabase: true, extraFields: [protocolField] },
} as const satisfies ServerPlatform;
