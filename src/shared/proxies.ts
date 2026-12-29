import type { ConnectionProxy } from './ipc';

/**
 * Names and rules of the proxy kinds that are not kubectl: where they forward to and what their
 * fields may hold. Every value that ends up in the arguments of a spawned CLI (aws, gcloud, kubectl)
 * is checked against one of these patterns, in the renderer and again in main (storage/schema.ts).
 * None of them can start with `-`, so no value turns into an option.
 */

/** EC2 instance (`i-…`) or a hybrid managed node (`mi-…`). */
export const SSM_INSTANCE_ID_PATTERN = /^(i|mi)-[0-9a-f]{8,17}$/;
/** The value of an instance's `Name` tag, to find it by. Sent inside a JSON filter, never as an option. */
export const SSM_INSTANCE_NAME_PATTERN = /^[\w.:/+=@][\w .:/+=@-]{0,254}$/;

/** `my-project` or the legacy domain-scoped `example.com:my-project`. */
export const GCP_PROJECT_PATTERN = /^([a-z0-9][a-z0-9.-]{0,62}:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
export const GCP_ZONE_PATTERN = /^[a-z]+(-[a-z]+)*[0-9]+-[a-z]$/;
export const GCP_REGION_PATTERN = /^[a-z]+(-[a-z]+)*[0-9]+$/;
/** Instance, network and destination group names (RFC 1035 labels). */
export const GCP_NAME_PATTERN = /^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/;

const LABEL_KEY = '(?:[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?/)?[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?';
const LABEL_VALUE = '(?:[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?)?';
const LABEL_TERM = `(?:!?${LABEL_KEY}|${LABEL_KEY}(?:==|=|!=)${LABEL_VALUE})`;
/** Equality-based label selector: `app=postgres`, `app=postgres,tier!=cache`, `role`, `!canary`. */
export const KUBE_SELECTOR_PATTERN = new RegExp(`^(?=.{1,500}$)${LABEL_TERM}(?:,${LABEL_TERM})*$`);
/** Secret names are DNS subdomains. */
export const KUBE_SECRET_PATTERN = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
/** Keys inside a Secret's data. */
export const KUBE_SECRET_KEY_PATTERN = /^[\w.][\w.-]{0,252}$/;

/** Usual ports of the relay proxies, prefilled in the form. */
export const RELAY_DEFAULT_PORTS = { socks5: 1080, http: 3128 } as const;

/**
 * Whether a proxy forwards to the connection's own host and port, which are then the database as the
 * proxy sees it. kubectl forwards to something in the cluster instead.
 */
export function forwardsToHost(proxy: Pick<ConnectionProxy, 'kind'> | undefined): boolean {
	return !!proxy && proxy.kind !== 'kubectl';
}

/** IAP to a Compute Engine instance: the port is the instance's own, the host is not used for routing. */
export const iapToInstance = (proxy: ConnectionProxy | undefined): boolean => proxy?.kind === 'iap' && !!proxy.instance;

/** Short description for the log and the connection overview (never credentials). */
export function describeProxy(proxy: ConnectionProxy): string {
	switch (proxy.kind) {
		case 'kubectl':
			return `kubectl ${proxy.context ?? ''}/${proxy.namespace ?? ''}/${proxy.selector ? `-l ${proxy.selector}` : (proxy.target ?? '')}`;
		case 'ssh':
			return `SSH ${proxy.user}@${proxy.host}:${proxy.port} (${proxy.auth})`;
		case 'ssm':
			return `SSM ${proxy.instanceId ?? `Name=${proxy.instanceName ?? ''}`} (${proxy.region}${proxy.profile ? `, profile ${proxy.profile}` : ''})`;
		case 'iap':
			return proxy.instance ? `IAP ${proxy.project}/${proxy.zone ?? ''}/${proxy.instance}` : `IAP ${proxy.project}/${proxy.region ?? ''}/${proxy.network ?? ''}${proxy.destGroup ? `/${proxy.destGroup}` : ''}`;
		case 'socks5':
			return `SOCKS5 ${proxy.user ? `${proxy.user}@` : ''}${proxy.host}:${proxy.port}`;
		case 'http':
			return `HTTP${proxy.tls ? 'S' : ''} proxy ${proxy.user ? `${proxy.user}@` : ''}${proxy.host}:${proxy.port}`;
	}
}
