import type { ServerPlatform } from './types';

/**
 * Amazon DynamoDB through the AWS API: the region is the one schema, tables are tables, the console
 * runs PartiQL. Logs in with an AWS profile (~/.aws, SSO included) or an access key; the host is the
 * endpoint (`dynamodb.<region>.amazonaws.com`, or DynamoDB Local).
 */
export const dynamodb = {
	id: 'dynamodb',
	dialect: 'dynamodb',
	highlight: 'standard',
	label: 'Amazon DynamoDB',
	// No brand mark in simple-icons: a plain stack of tables in DynamoDB's blue.
	icon: {
		hex: '#4053D6',
		path: 'M12 2C7 2 3 3.6 3 5.5v13C3 20.4 7 22 12 22s9-1.6 9-3.5v-13C21 3.6 17 2 12 2zm0 2c4.4 0 7 1.2 7 1.5S16.4 7 12 7 5 5.8 5 5.5 7.6 4 12 4zM5 8.3C6.7 9 9.2 9.5 12 9.5s5.3-.5 7-1.2v3.2c0 .3-2.6 1.5-7 1.5s-7-1.2-7-1.5zm0 6c1.7.7 4.2 1.2 7 1.2s5.3-.5 7-1.2v4.2c0 .3-2.6 1.5-7 1.5s-7-1.2-7-1.5z',
	},
	kind: 'server',
	defaultPort: 443,
	authMethods: ['aws-iam', 'password'],
	cloudProviders: [],
	url: { schemes: ['dynamodb'], style: 'uri' },
	form: {
		labels: { host: 'endpoint', database: 'region', user: 'accessKeyId', password: 'secretAccessKey' },
		hostPlaceholder: 'dynamodb.eu-central-1.amazonaws.com',
		databasePlaceholder: 'eu-central-1',
		hideUser: ['aws-iam'],
		extraFields: [{ param: 'profile', label: 'awsProfile', placeholder: 'default', auth: ['aws-iam'] }],
	},
} as const satisfies ServerPlatform;
