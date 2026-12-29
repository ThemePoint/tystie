import type { ServerPlatform } from './types';

/**
 * Azure Cosmos DB for NoSQL through its SDK (see main/drivers/cosmosdb): databases are schemas,
 * containers tables, the console runs Cosmos SQL (`SELECT * FROM orders o WHERE o.status = @status`).
 * Logs in with the account key (or a whole connection string in the key field) or with the Azure
 * sign-in (Entra ID). The host is the account endpoint, or the emulator on port 8081.
 */
export const cosmosdb = {
	id: 'cosmosdb',
	dialect: 'cosmos',
	highlight: 'standard',
	label: 'Azure Cosmos DB',
	// No brand mark in simple-icons: a planet with its ring in Azure's blue.
	icon: {
		hex: '#0078D4',
		path: 'M1 12a11 4 0 1 0 22 0a11 4 0 1 0-22 0zm2 0a9 2.4 0 1 1 18 0a9 2.4 0 1 1-18 0zm9-5.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11zM19 1.5l.6 1.4 1.4.6-1.4.6L19 5.5l-.6-1.4-1.4-.6 1.4-.6z',
	},
	kind: 'server',
	defaultPort: 443,
	authMethods: ['password', 'entra-id'],
	cloudProviders: [],
	url: { schemes: ['cosmosdb'], style: 'uri' },
	form: {
		labels: { host: 'endpoint', database: 'onlyDatabase', password: 'cosmosKey' },
		authLabels: { password: 'cosmosKey' },
		hostPlaceholder: 'myaccount.documents.azure.com',
		databasePlaceholder: 'optional',
		hideUser: true,
		extraFields: [{ param: 'tenantId', label: 'tenantId', placeholder: 'optional', auth: ['entra-id'] }],
	},
} as const satisfies ServerPlatform;
