import { inject, type ComputedRef, type InjectionKey } from 'vue';
import type { AuthMethod, CloudProviderId, PlatformDefinition, PlatformId, Transport } from '../../../shared/platforms';
import type { UrlFields } from '../../../shared/connectionUrl';
import type { CloudFormStates } from './cloud';
import type { ConnectionProxy, Environment, SshAuthKind, TlsMode } from '../../../shared/ipc';

/** Everything the connection form edits. Provider-specific cloud fields live in `cloud[provider]`. */
export interface ConnectionFormState {
	engine: PlatformId;
	name: string;
	categoryId: string;
	transport: Transport;
	// host
	host: string;
	port: string;
	auth: AuthMethod;
	database: string;
	user: string;
	password: string;
	/** Extra driver options taken over from a pasted URL. */
	params: Record<string, string>;
	/** Secret extra fields typed in (Confluent's Schema Registry secret): kept in the vault, never in params. */
	paramSecrets: Record<string, string>;
	// file
	filePath: string;
	// safety
	environment: Environment | '';
	readOnly: boolean;
	// cloud
	cloudProvider: CloudProviderId;
	cloud: CloudFormStates;
	/** kubectl port-forward (host, or Cloud SQL through its connector route) or an SSH tunnel (host) in front of the connection. */
	proxy: ProxyFormState;
	/** SSL/TLS of host connections. */
	tls: TlsFormState;
}

export type ProxyKind = 'none' | ConnectionProxy['kind'];

export interface ProxyFormState {
	kind: ProxyKind;
	// kubectl
	context: string;
	namespace: string;
	target: string;
	port: string;
	/** Empty: kubectl picks a free local port. */
	localPort: string;
	/** Forward to a named target, or to a pod a label selector picks. */
	targetMode: 'name' | 'selector';
	selector: string;
	/** Login from a Kubernetes Secret; empty name: the login of the Connection tab. */
	secretName: string;
	secretPasswordKey: string;
	secretUserKey: string;
	ssh: SshFormState;
	ssm: SsmFormState;
	iap: IapFormState;
	/** SOCKS5 and HTTP proxy. */
	relay: RelayFormState;
}

export interface SsmFormState {
	/** Instance by its ID, or by its Name tag. */
	by: 'id' | 'name';
	instanceId: string;
	instanceName: string;
	/** Empty: taken from an RDS host name, if it has one. */
	region: string;
	profile: string;
	localPort: string;
}

export interface IapFormState {
	/** A Compute Engine instance, or a host in a VPC network. */
	to: 'instance' | 'network';
	project: string;
	zone: string;
	instance: string;
	region: string;
	network: string;
	destGroup: string;
	localPort: string;
}

export interface RelayFormState {
	host: string;
	port: string;
	user: string;
	/** Empty while editing: the stored one is kept. */
	password: string;
	/** HTTP: TLS to the proxy. */
	tls: boolean;
	localPort: string;
}

export interface SshFormState {
	host: string;
	port: string;
	user: string;
	auth: SshAuthKind;
	keyPath: string;
	/** Empty while editing: the stored one is kept. */
	password: string;
	passphrase: string;
	/** Empty: a free local port is picked. */
	localPort: string;
}

export interface TlsFormState {
	/** Empty: no own settings, the driver's default and the TLS options of the URL apply. */
	mode: TlsMode | '';
	caFile: string;
	certFile: string;
	keyFile: string;
	/** Empty while editing: the stored one is kept. */
	keyPassword: string;
}

/** Field name → message. */
export type FieldErrors = Record<string, string>;

/** Shared with the section components (host, file, cloud, provider forms) via provide/inject. */
export interface ConnectionFormContext {
	form: ConnectionFormState;
	/** Editing an existing connection (an empty password then keeps the stored one). */
	editing: boolean;
	platform: ComputedRef<PlatformDefinition>;
	/** Error of a field, once the user has tried to submit. */
	shown: (field: string) => string | undefined;
	/** Fill the fields from a parsed connection URL. */
	applyUrl: (fields: UrlFields) => void;
}

export const CONNECTION_FORM: InjectionKey<ConnectionFormContext> = Symbol('connection-form');

export function useConnectionForm(): ConnectionFormContext {
	const context = inject(CONNECTION_FORM);
	if (!context) throw new Error('useConnectionForm() outside of a connection form');
	return context;
}
