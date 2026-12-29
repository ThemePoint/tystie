import type { ServerPlatform } from './types';

// Glyphs drawn for tystie (24×24): a bucket, storage drawers, a stack of blobs.
const BUCKET =
	'M12 2C7.6 2 4 3.3 4 5c0 .1 0 .2.1.3L6 19.4C6.2 21 8.8 22 12 22s5.8-1 6-2.6l1.9-14.1c.1-.1.1-.2.1-.3 0-1.7-3.6-3-8-3zm0 2c3.6 0 5.6.8 6 1-.4.2-2.4 1-6 1s-5.6-.8-6-1c.4-.2 2.4-1 6-1zm-5.7 3.6C7.9 8.2 9.9 8.5 12 8.5s4.1-.3 5.7-.9L16 19.2c-.3.3-1.7.8-4 .8s-3.7-.5-4-.8z';
const DRAWERS = 'M4 3h16a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm2 3v2h5V6zm-2 7h16a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1zm2 3v2h5v-2z';
const BLOBS =
	'M5 3h5a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zm9 0h5a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM5 14h5a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2zm9 0h5a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2h-5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2z';

/**
 * Amazon S3 and S3-compatible stores (Cloudflare R2, Wasabi, DigitalOcean Spaces, Hetzner, Backblaze
 * B2, GCS via HMAC keys): buckets in the explorer, objects in the bucket browser. The host is the
 * endpoint; outside AWS the bucket goes into the path.
 */
export const s3 = {
	id: 's3',
	dialect: 'storage',
	label: 'Amazon S3',
	icon: { hex: '#569A31', path: BUCKET },
	kind: 'server',
	defaultPort: 443,
	authMethods: ['aws-iam', 'password'],
	cloudProviders: [],
	url: { schemes: ['s3'], style: 'uri' },
	form: {
		labels: { host: 'endpoint', database: 'region', user: 'accessKeyId', password: 'secretAccessKey' },
		authLabels: { password: 'accessKey' },
		hostPlaceholder: 's3.eu-central-1.amazonaws.com',
		databasePlaceholder: 'eu-central-1',
		hideUser: ['aws-iam'],
		extraFields: [
			{ param: 'profile', label: 'awsProfile', placeholder: 'default', auth: ['aws-iam'] },
			{ param: 'bucket', label: 'onlyBucket', placeholder: 'optional' },
		],
	},
} as const satisfies ServerPlatform;

/** MinIO (and other self-hosted S3): the S3 driver with path-style buckets on port 9000. */
export const minio = {
	id: 'minio',
	dialect: 'storage',
	label: 'MinIO',
	icon: { hex: '#C72E49', path: BUCKET },
	kind: 'server',
	defaultPort: 9000,
	authMethods: ['password'],
	cloudProviders: [],
	url: { schemes: ['minio'], style: 'uri' },
	form: {
		labels: { host: 'endpoint', database: 'region', user: 'accessKeyId', password: 'secretAccessKey' },
		authLabels: { password: 'accessKey' },
		hostPlaceholder: 'minio.internal',
		databasePlaceholder: 'us-east-1',
		extraFields: [{ param: 'bucket', label: 'onlyBucket', placeholder: 'optional' }],
	},
} as const satisfies ServerPlatform;

/** Google Cloud Storage through its JSON API, logged in with the Google account (gcloud ADC). */
export const gcs = {
	id: 'gcs',
	dialect: 'storage',
	label: 'Google Cloud Storage',
	icon: { hex: '#4285F4', path: DRAWERS },
	kind: 'server',
	defaultPort: 443,
	authMethods: ['google-iam'],
	cloudProviders: [],
	url: { schemes: ['gs'], style: 'uri' },
	form: {
		labels: { database: 'project' },
		databasePlaceholder: 'my-gcp-project',
		fixedHost: { host: 'storage.googleapis.com', port: 443 },
		hideUser: true,
		extraFields: [{ param: 'bucket', label: 'onlyBucket', placeholder: 'optional' }],
	},
} as const satisfies ServerPlatform;

/** Azure Blob Storage: containers as buckets; account key or Azure sign-in (Entra ID). */
export const azureblob = {
	id: 'azureblob',
	dialect: 'storage',
	label: 'Azure Blob Storage',
	icon: { hex: '#0078D4', path: BLOBS },
	kind: 'server',
	defaultPort: 443,
	authMethods: ['entra-id', 'password'],
	cloudProviders: [],
	url: { schemes: ['azblob'], style: 'uri' },
	form: {
		labels: { database: 'storageAccount', password: 'accountKey' },
		authLabels: { password: 'accountKey' },
		hostPlaceholder: 'myaccount.blob.core.windows.net',
		databasePlaceholder: 'myaccount',
		hideUser: true,
		extraFields: [
			{ param: 'tenantId', label: 'tenantId', placeholder: 'optional', auth: ['entra-id'] },
			{ param: 'bucket', label: 'onlyContainer', placeholder: 'optional' },
		],
	},
} as const satisfies ServerPlatform;
