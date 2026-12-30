import type { ServerPlatform } from './types';

/**
 * Vector databases over their HTTP APIs (see main/drivers/vector): collections are tables, points /
 * objects / entities / records their rows with the payload as columns and the vector as a compact
 * column. The console takes requests like OpenSearch's Dev Tools (`POST collections/products/points/search`
 * and a JSON body, see shared/vectorRequests), Weaviate also GraphQL. The `password` login is an API key
 * (Milvus: user and password, or a token without a user).
 */

export const qdrant = {
	id: 'qdrant',
	dialect: 'vector',
	label: 'Qdrant',
	icon: {
		hex: '#DC244C',
		path: 'm12 16.5 3.897-2.25v-4.5L12 7.5 8.103 9.75v4.5zM1.607 18 12 24l3.897-2.25v-4.5L12 19.5l-6.495-3.75v-7.5L12 4.5l6.495 3.75v15L22.393 21V6L12 0 1.607 6Z',
	},
	kind: 'server',
	defaultPort: 6333,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['qdrant'], style: 'uri' },
	form: {
		hostPlaceholder: 'localhost',
		hideDatabase: true,
		hideUser: ['password'],
		labels: { password: 'apiKey' },
		authLabels: { password: 'apiKey' },
	},
} as const satisfies ServerPlatform;

/** Weaviate 1.x: REST for schema and objects, GraphQL for searches. Multi-tenant collections list their tenants as a schema of their own. */
export const weaviate = {
	id: 'weaviate',
	dialect: 'vector',
	label: 'Weaviate',
	icon: { hex: '#00A37B' },
	kind: 'server',
	defaultPort: 8080,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['weaviate'], style: 'uri' },
	form: {
		hostPlaceholder: 'localhost',
		hideDatabase: true,
		hideUser: ['password'],
		labels: { password: 'apiKey' },
		authLabels: { password: 'apiKey' },
		// Keys of the vectorizer modules (nearText with OpenAI, Cohere, …): sent as headers, never stored in the clear.
		extraFields: [{ param: 'headers', label: 'httpHeaders', placeholder: 'X-OpenAI-Api-Key: sk-…' }],
	},
} as const satisfies ServerPlatform;

/** Milvus 2.4 and later (and Zilliz Cloud) through the RESTful API v2 on the same port as gRPC. Databases are schemas. */
export const milvus = {
	id: 'milvus',
	dialect: 'vector',
	label: 'Milvus',
	icon: {
		hex: '#00A1EA',
		path: 'M15.536 11.997a4.005 4.005 0 0 1-4.015 4.018c-2.36-.005-4.05-1.954-4.01-4.08a4.013 4.013 0 0 1 8.025.061zm8.463-.04a.823.823 0 0 1-.25.616q-1.122 1.128-2.248 2.25c-.082.083-.165.1-.25.054-.091-.048-.124-.121-.098-.242a12.764 12.764 0 0 0 .25-1.626 12.153 12.153 0 0 0 .028-1.49 11.56 11.56 0 0 0-.27-2.114.255.255 0 0 1 .017-.213.194.194 0 0 1 .273-.052.628.628 0 0 1 .086.075l2.174 2.174c.171.17.29.366.289.567zM11.226 20c-1.89-.002-3.488-.565-4.926-1.611a8.317 8.317 0 0 1-.952-.816q-1.125-1.112-2.253-2.221l-1.931-1.899c-.291-.285-.583-.57-.873-.857-.393-.39-.387-.83.012-1.217.296-.288.59-.579.885-.868q1.433-1.41 2.867-2.818c.532-.522 1.057-1.051 1.604-1.555a7.996 7.996 0 0 1 3.786-1.95A7.668 7.668 0 0 1 11.135 4c1.89.015 3.612.546 5.113 1.723a7.987 7.987 0 0 1 2.282 2.77 7.567 7.567 0 0 1 .76 2.556c.255 2.404-.414 4.518-2.046 6.312a7.772 7.772 0 0 1-3.927 2.366 8.995 8.995 0 0 1-2.091.274zm.364-2.137a5.819 5.819 0 0 0 .605-.036 5.35 5.35 0 0 0 .38-.05c1.525-.28 2.76-1.051 3.704-2.263.92-1.178 1.28-2.542 1.168-4.028a5.626 5.626 0 0 0-.631-2.168c-.627-1.213-1.596-2.067-2.817-2.646-1.096-.519-2.248-.649-3.443-.464A5.814 5.814 0 0 0 7.33 7.8c-.858.83-1.707 1.669-2.56 2.504-.426.419-.85.841-1.28 1.257-.274.266-.286.588-.013.857q.804.793 1.61 1.583c.722.709 1.44 1.42 2.165 2.126 1.184 1.153 2.604 1.737 4.339 1.738z',
	},
	kind: 'server',
	defaultPort: 19530,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['milvus'], style: 'uri' },
	form: {
		hostPlaceholder: 'localhost',
		databasePlaceholder: 'default',
		labels: { password: 'passwordOrToken' },
		authLabels: { password: 'basicOrBearer' },
	},
} as const satisfies ServerPlatform;

/** Chroma 0.5 / 0.6 (API v1) and 1.x (API v2): the tenant's databases are schemas. */
export const chroma = {
	id: 'chroma',
	dialect: 'vector',
	label: 'Chroma',
	icon: { hex: '#FF6446' },
	kind: 'server',
	defaultPort: 8000,
	authMethods: ['none', 'password'],
	cloudProviders: [],
	url: { schemes: ['chroma'], style: 'uri' },
	form: {
		hostPlaceholder: 'localhost',
		labels: { database: 'tenant', password: 'apiToken' },
		databasePlaceholder: 'default_tenant',
		hideUser: ['password'],
		authLabels: { password: 'apiToken' },
	},
} as const satisfies ServerPlatform;
