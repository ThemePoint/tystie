import type { ServerPlatform } from './types';

/**
 * Databricks SQL warehouses through the Statement Execution API (see main/drivers/databricks). The host
 * is the workspace, `httpPath` names the warehouse, the database an optional Unity Catalog catalog
 * (empty: every catalog). Logs in with a personal access token, or as a service principal (OAuth M2M).
 */
export const databricks = {
	id: 'databricks',
	dialect: 'databricks',
	highlight: 'mysql',
	formatter: 'spark',
	label: 'Databricks SQL',
	icon: {
		hex: '#FF3621',
		path: 'M.95 14.184L12 20.403l9.919-5.55v2.21L12 22.662l-10.484-5.96-.565.308v.77L12 24l11.05-6.218v-4.317l-.515-.309L12 19.118l-9.867-5.653v-2.21L12 16.805l11.05-6.218V6.32l-.565-.308L12 11.974 2.646 6.681 12 1.388l7.76 4.368.668-.411v-.566L12 0 .95 6.27v.72L12 13.207l9.919-5.55v2.26L12 15.52 1.516 9.56l-.565.308Z',
	},
	kind: 'server',
	defaultPort: 443,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['databricks'], style: 'uri' },
	form: {
		labels: { host: 'workspaceHost', database: 'catalog', user: 'clientId' },
		hostPlaceholder: 'dbc-a1b2c3d4-e5f6.cloud.databricks.com',
		databasePlaceholder: 'main',
		extraFields: [
			{ param: 'httpPath', label: 'httpPath', placeholder: '/sql/1.0/warehouses/abc123def456' },
			{
				param: 'oauth',
				label: 'databricksLogin',
				options: [
					{ value: '', label: 'databricksToken' },
					{ value: 'm2m', label: 'databricksM2m' },
				],
			},
		],
		loginVariants: {
			param: 'oauth',
			variants: {
				'': { user: false, secret: 'token' },
				m2m: { user: true, secret: 'clientSecret' },
			},
		},
		hideUser: true,
	},
} as const satisfies ServerPlatform;
