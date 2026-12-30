import type { ServerPlatform } from './types';

// Glyphs drawn for tystie (24×24): messages in a row leaving a queue, a topic fanning out to
// subscribers, messages driven into an arrow.
const QUEUE_GLYPH = 'M3 5.5A1.5 1.5 0 0 1 4.5 4h3A1.5 1.5 0 0 1 9 5.5v13A1.5 1.5 0 0 1 7.5 20h-3A1.5 1.5 0 0 1 3 18.5zm7.5 0A1.5 1.5 0 0 1 12 4h3a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 15 20h-3a1.5 1.5 0 0 1-1.5-1.5zM18 7l4 5-4 5z';
const FANOUT_GLYPH =
	'M12 9.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5zM4.5 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4zm15 0a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM12 18.5a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM12.47 11.41l-.94 1.18-7.5-6 .94-1.18zm-.94 0 7.5-6 .94 1.18-7.5 6zM11.25 12h1.5v8h-1.5z';
const BUS_GLYPH = 'M2 8h3v8H2zm5 0h3v8H7zm5-4 10 8-10 8z';
/** Three streams of records flowing right. */
const STREAM_GLYPH = 'M2 4.5h13l3.5 2.5L15 9.5H2zm0 6h16l3.5 2.5-3.5 2.5H2zm0 6h13l3.5 2.5-3.5 2.5H2z';

/**
 * Amazon SQS through the AWS SDK (see main/drivers/sqs): the region is the one schema, its queues
 * the tables. Logs in with an AWS profile (~/.aws, SSO included) or an access key; the host is the
 * endpoint (`sqs.<region>.amazonaws.com`, or LocalStack and ElasticMQ on their port).
 */
export const sqs = {
	id: 'sqs',
	dialect: 'cloudqueue',
	label: 'Amazon SQS',
	icon: { hex: '#E7157B', path: QUEUE_GLYPH },
	kind: 'server',
	defaultPort: 443,
	authMethods: ['aws-iam', 'password'],
	cloudProviders: [],
	url: { schemes: ['sqs'], style: 'uri' },
	form: {
		labels: { host: 'endpoint', database: 'region', user: 'accessKeyId', password: 'secretAccessKey' },
		authLabels: { password: 'accessKey' },
		hostPlaceholder: 'sqs.eu-central-1.amazonaws.com',
		databasePlaceholder: 'eu-central-1',
		hideUser: ['aws-iam'],
		extraFields: [{ param: 'profile', label: 'awsProfile', placeholder: 'default', auth: ['aws-iam'] }],
	},
} as const satisfies ServerPlatform;

/**
 * Google Cloud Pub/Sub through its REST API (see main/drivers/pubsub): the project is the one schema,
 * topics and subscriptions its tables. Logs in with the Google account (gcloud ADC) or a service
 * account key (kept in the vault). Without a login it talks plain HTTP to the emulator at the host
 * (or at PUBSUB_EMULATOR_HOST when the host is left at pubsub.googleapis.com).
 */
export const pubsub = {
	id: 'pubsub',
	dialect: 'cloudqueue',
	label: 'Google Cloud Pub/Sub',
	icon: { hex: '#4285F4', path: FANOUT_GLYPH },
	kind: 'server',
	defaultPort: 443,
	authMethods: ['google-iam', 'password', 'none'],
	cloudProviders: [],
	url: { schemes: ['pubsub'], style: 'uri' },
	form: {
		labels: { host: 'endpoint', database: 'project', password: 'serviceAccountKey' },
		authLabels: { password: 'serviceAccountKey', none: 'emulatorNoAuth' },
		hostPlaceholder: 'pubsub.googleapis.com',
		databasePlaceholder: 'my-gcp-project',
		hideUser: true,
	},
} as const satisfies ServerPlatform;

/**
 * Azure Service Bus through @azure/service-bus (AMQP, see main/drivers/servicebus): the namespace is
 * the one schema, queues, topics and subscriptions its tables. Logs in with a connection string (kept
 * in the vault; also the emulator's, with UseDevelopmentEmulator=true) or the Azure sign-in (Entra ID).
 * `managementPort`: where the emulator's administration API is mapped to (default 5300).
 */
export const servicebus = {
	id: 'servicebus',
	dialect: 'cloudqueue',
	label: 'Azure Service Bus',
	icon: { hex: '#0078D4', path: BUS_GLYPH },
	kind: 'server',
	defaultPort: 5671,
	authMethods: ['password', 'entra-id'],
	cloudProviders: [],
	url: { schemes: ['servicebus'], style: 'uri' },
	form: {
		labels: { host: 'namespace', password: 'connectionString' },
		authLabels: { password: 'connectionString' },
		hostPlaceholder: 'my-namespace.servicebus.windows.net',
		hideUser: true,
		hideDatabase: true,
		extraFields: [
			{ param: 'tenantId', label: 'tenantId', placeholder: 'optional', auth: ['entra-id'] },
			{ param: 'managementPort', label: 'managementPort', placeholder: '5300', auth: ['password'] },
		],
	},
} as const satisfies ServerPlatform;

/**
 * Amazon Kinesis Data Streams through the AWS SDK (see main/drivers/kinesis), in the cloud queue
 * dashboard: the region is the one schema, its streams the tables. Logs in like SQS: an AWS profile
 * (~/.aws, SSO included) or an access key. The host is the endpoint (`kinesis.<region>.amazonaws.com`,
 * or LocalStack and kinesis-mock on their port).
 */
export const kinesis = {
	id: 'kinesis',
	dialect: 'cloudqueue',
	label: 'Amazon Kinesis Data Streams',
	icon: { hex: '#8C4FFF', path: STREAM_GLYPH },
	kind: 'server',
	defaultPort: 443,
	authMethods: ['aws-iam', 'password'],
	cloudProviders: [],
	url: { schemes: ['kinesis'], style: 'uri' },
	form: {
		labels: { host: 'endpoint', database: 'region', user: 'accessKeyId', password: 'secretAccessKey' },
		authLabels: { password: 'accessKey' },
		hostPlaceholder: 'kinesis.eu-central-1.amazonaws.com',
		databasePlaceholder: 'eu-central-1',
		hideUser: ['aws-iam'],
		extraFields: [{ param: 'profile', label: 'awsProfile', placeholder: 'default', auth: ['aws-iam'] }],
	},
} as const satisfies ServerPlatform;
