import type { HostForm, ServerPlatform } from './types';

/**
 * OpenSearch and Elasticsearch over their REST API (see main/drivers/opensearch): one driver for
 * both, which reads the distribution and version from `GET /`. Indices are tables, aliases and data
 * streams views; the console takes Dev Tools requests (`GET orders/_search` + JSON body) and SQL
 * (the SQL plugin / Elasticsearch SQL). The database field is an optional index pattern.
 *
 * Logins: user & password (Basic), an API key (password with an empty user; Elasticsearch only),
 * AWS SigV4 (Amazon OpenSearch Service and Serverless, with an AWS profile) or none.
 */
const form = {
	labels: { database: 'indexPattern', password: 'passwordOrApiKey' },
	hostPlaceholder: 'localhost',
	databasePlaceholder: '* (all indices)',
	hideUser: ['aws-iam'],
	authLabels: { password: 'passwordOrApiKey' },
	extraFields: [
		{ param: 'region', label: 'region', placeholder: 'eu-central-1', auth: ['aws-iam'] },
		{ param: 'profile', label: 'awsProfile', placeholder: 'default', auth: ['aws-iam'] },
	],
} as const satisfies HostForm;

export const opensearch = {
	id: 'opensearch',
	dialect: 'opensearch',
	highlight: 'standard',
	label: 'OpenSearch',
	icon: {
		hex: '#005EB8',
		path: 'M23.1515 8.8125a.8484.8484 0 0 0-.8484.8485c0 6.982-5.6601 12.6421-12.6421 12.6421a.8485.8485 0 0 0 0 1.6969C17.5802 24 24 17.5802 24 9.661a.8485.8485 0 0 0-.8485-.8485Zm-5.121 5.4375c.816-1.3311 1.6051-3.1058 1.4498-5.5905-.3216-5.1468-4.9832-9.0512-9.3851-8.6281C8.372.1971 6.6025 1.6017 6.7598 4.1177c.0683 1.0934.6034 1.7386 1.473 2.2348.8279.4722 1.8914.7713 3.097 1.1104 1.4563.4096 3.1455.8697 4.4438 1.8265 1.5561 1.1467 2.6198 2.4759 2.2569 4.9606Zm-16.561-9C.6535 6.581-.1355 8.3558.0197 10.8405c.3216 5.1468 4.9832 9.0512 9.385 8.6281 1.7233-.1657 3.4927-1.5703 3.3355-4.0863-.0683-1.0934-.6034-1.7386-1.4731-2.2348-.8278-.4722-1.8913-.7713-3.0969-1.1104-1.4563-.4096-3.1455-.8697-4.4438-1.8265-1.5561-1.1467-2.6198-2.476-2.257-4.9606Z',
	},
	kind: 'server',
	defaultPort: 9200,
	authMethods: ['password', 'none', 'aws-iam'],
	cloudProviders: [],
	url: { schemes: ['opensearch'], style: 'uri' },
	form,
} as const satisfies ServerPlatform;

/** Elasticsearch: the OpenSearch driver, which adapts to what `GET /` reports (see there for the differences). */
export const elasticsearch = {
	id: 'elasticsearch',
	dialect: 'opensearch',
	highlight: 'standard',
	label: 'Elasticsearch',
	icon: {
		hex: '#005571',
		path: 'M13.394 0C8.683 0 4.609 2.716 2.644 6.667h15.641a4.77 4.77 0 0 0 3.073-1.11c.446-.375.864-.785 1.247-1.243l.001-.002A11.974 11.974 0 0 0 13.394 0zM1.804 8.889a12.009 12.009 0 0 0 0 6.222h14.7a3.111 3.111 0 1 0 0-6.222zm.84 8.444C4.61 21.283 8.684 24 13.395 24c3.701 0 7.011-1.677 9.212-4.312l-.001-.002a9.958 9.958 0 0 0-1.247-1.243 4.77 4.77 0 0 0-3.073-1.11z',
	},
	kind: 'server',
	defaultPort: 9200,
	authMethods: ['password', 'none'],
	cloudProviders: [],
	url: { schemes: ['elasticsearch'], style: 'uri' },
	form: { ...form, extraFields: [] },
} as const satisfies ServerPlatform;
