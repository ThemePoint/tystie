import type { AuthMethod } from './types';

/**
 * Cloud connectors ("Connect via → Cloud"). Each provider has its own target shape, stored in
 * `Connection.cloud` and told apart by `provider`.
 *
 * Adding a provider (e.g. AWS RDS IAM, Azure Entra ID):
 *   1. add its target interface and include it in `CloudTarget`,
 *   2. add its definition to `CLOUD_PROVIDERS`,
 *   3. add its zod schema in main/storage/schema.ts and its form in renderer/components/connections/cloud/,
 *   4. list its id in the `cloudProviders` of the platforms it supports.
 */

export interface GcpTarget {
	provider: 'gcp';
	/** `project:region:instance` */
	instanceConnectionName: string;
	ipType: 'PUBLIC' | 'PRIVATE' | 'PSC';
	/**
	 * `connector` (default): straight to the instance, or through the connection's proxy (a Cloud SQL proxy
	 * in a cluster). `dataapi`: statements run through the Cloud SQL Admin API, no network path needed.
	 */
	route?: 'connector' | 'dataapi';
}

/** Amazon RDS / Aurora with IAM database authentication. */
export interface AwsTarget {
	provider: 'aws';
	/** Instance, cluster or RDS Proxy endpoint, e.g. `orders.abc123.eu-central-1.rds.amazonaws.com`. */
	host: string;
	port: number;
	/** Signs the auth token; usually part of the endpoint. */
	region: string;
	/** Named profile from ~/.aws (SSO works too); omitted = default credential chain. */
	profile?: string;
}

/** Azure Database for PostgreSQL / MySQL (flexible server) and Azure SQL, signed in with Entra ID. */
export interface AzureTarget {
	provider: 'azure';
	/** Server FQDN, e.g. `orders.postgres.database.azure.com` or `orders.database.windows.net`. */
	host: string;
	port: number;
	/** Directory to sign in to (GUID or domain); omitted = the account's home tenant. */
	tenantId?: string;
}

export type CloudTarget = GcpTarget | AwsTarget | AzureTarget;
export type CloudProviderId = CloudTarget['provider'];

export interface CloudProviderDefinition {
	id: CloudProviderId;
	/** Product name; not translated. */
	label: string;
	/** Logins this connector supports, first = default. */
	authMethods: readonly AuthMethod[];
	/** Short, human-readable location of a target (for the explorer search and the overview). */
	describe: (target: CloudTarget) => string;
}

export const GCP_INSTANCE_PATTERN = /^[^:\s]+:[^:\s]+:[^:\s]+$/;
/** DNS name (no scheme, no port). */
export const HOSTNAME_PATTERN = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
/** e.g. `eu-central-1`, `us-gov-west-1`. */
export const AWS_REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d+$/;
export const AWS_PROFILE_PATTERN = /^[\w.+@-]{1,64}$/;
/** Tenant GUID or domain (`contoso.onmicrosoft.com`). */
export const AZURE_TENANT_PATTERN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9.-]+\.[a-z]{2,})$/i;

/** The region inside an RDS endpoint, if it has one. */
export function awsRegionFromHost(host: string): string | null {
	return /\.([a-z]{2}(?:-[a-z]+)+-\d+)\.rds\.amazonaws\.com$/i.exec(host.trim())?.[1]?.toLowerCase() ?? null;
}

const hostAndPort = (t: { host: string; port: number }): string => `${t.host}:${t.port}`;

export const CLOUD_PROVIDERS: Record<CloudProviderId, CloudProviderDefinition> = {
	gcp: { id: 'gcp', label: 'Google Cloud SQL', authMethods: ['google-iam'], describe: t => (t.provider === 'gcp' ? `${t.instanceConnectionName}${t.route === 'dataapi' ? ' via Data API' : ''}` : '') },
	aws: { id: 'aws', label: 'AWS RDS & Aurora', authMethods: ['aws-iam'], describe: t => (t.provider === 'aws' ? hostAndPort(t) : '') },
	azure: { id: 'azure', label: 'Microsoft Azure', authMethods: ['entra-id'], describe: t => (t.provider === 'azure' ? hostAndPort(t) : '') },
};

export const getCloudProvider = (id: CloudProviderId): CloudProviderDefinition => CLOUD_PROVIDERS[id];
