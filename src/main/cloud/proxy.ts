import type { Connection, HttpProxy, IapProxy, KubectlProxy, Socks5Proxy, SshProxy, SsmProxy } from '../../shared/ipc';
import { describeProxy } from '../../shared/proxies';
import type { AttemptLog } from '../logger';
import { getVaultData, secretKeys } from '../storage/vaultStore';
import { iapTunnel } from './iap';
import { findProxies, pickPod, podServes, portForward, readSecret } from './kube';
import { relay } from './relay';
import { sshTunnel, type TrustedHostKey, type TunnelEvents } from './ssh';
import { ssmTunnel } from './ssm';

export interface OpenTunnel {
	port: number;
	stop: () => void;
	/** Why the tunnel could not reach the database lately (SSH, SOCKS5, HTTP). */
	lastError?: () => string | undefined;
	/** Login read while opening (a Kubernetes Secret); replaces the stored one. Never logged. */
	credentials?: { user?: string; password: string };
}

/** The host key the user trusted for a connection's jump host (or, for `sftp`, its SFTP server), if any. */
export function trustedHostKey(connectionId: string, of: 'ssh' | 'sftp' = 'ssh'): TrustedHostKey | undefined {
	const raw = getVaultData().secrets[of === 'sftp' ? secretKeys.sftpHostKey(connectionId) : secretKeys.sshHostKey(connectionId)];
	if (!raw) return undefined;
	try {
		const value = JSON.parse(raw) as TrustedHostKey;
		return typeof value.host === 'string' && typeof value.port === 'number' && typeof value.fingerprint === 'string' ? value : undefined;
	} catch {
		return undefined;
	}
}

async function openSsh(connection: Connection, proxy: SshProxy, step: AttemptLog, signal?: AbortSignal, events?: TunnelEvents): Promise<OpenTunnel> {
	if (!connection.host || !connection.port) throw new Error('The SSH tunnel needs the database host and port as seen from the jump host');
	const secrets = getVaultData().secrets;
	const tunnel = await sshTunnel(
		{
			host: proxy.host,
			port: proxy.port,
			user: proxy.user,
			auth: proxy.auth,
			password: secrets[secretKeys.sshPassword(connection.id)],
			keyPath: proxy.keyPath,
			passphrase: secrets[secretKeys.sshPassphrase(connection.id)],
			target: { host: connection.host, port: connection.port },
			localPort: proxy.localPort,
			trusted: trustedHostKey(connection.id),
		},
		signal,
		events,
		note => step.ok(`SSH ${proxy.user}@${proxy.host}:${proxy.port} · host key ${note}`),
	);
	step.ok(`SSH tunnel to ${connection.host}:${connection.port} → 127.0.0.1:${tunnel.port}`);
	return tunnel;
}

/** The database as the other end of the tunnel sees it: the connection's own host and port. */
function hostTarget(connection: Connection, what: string): { host: string; port: number } {
	if (!connection.host || !connection.port) throw new Error(`${what} needs the database host and port as seen from the other end`);
	return { host: connection.host, port: connection.port };
}

async function openSsm(connection: Connection, proxy: SsmProxy, step: AttemptLog, signal?: AbortSignal, events?: TunnelEvents): Promise<OpenTunnel> {
	const target = hostTarget(connection, 'SSM port forwarding');
	const tunnel = await ssmTunnel(proxy, target, signal, events);
	step.ok(`${describeProxy(proxy)} · instance ${tunnel.instanceId} · ${target.host}:${target.port} → 127.0.0.1:${tunnel.port}`);
	return tunnel;
}

async function openIap(connection: Connection, proxy: IapProxy, step: AttemptLog, signal?: AbortSignal, events?: TunnelEvents): Promise<OpenTunnel> {
	if (!connection.port) throw new Error('IAP needs the port of the database');
	if (!proxy.instance && !connection.host) throw new Error('IAP to a network needs the host of the database');
	const tunnel = await iapTunnel(proxy, { host: connection.host, port: connection.port }, signal, events);
	step.ok(`${describeProxy(proxy)} · ${proxy.instance ? `port ${connection.port}` : `${connection.host}:${connection.port}`} → 127.0.0.1:${tunnel.port}`);
	return tunnel;
}

async function openRelay(connection: Connection, proxy: Socks5Proxy | HttpProxy, step: AttemptLog, events?: TunnelEvents): Promise<OpenTunnel> {
	const target = hostTarget(connection, proxy.kind === 'socks5' ? 'The SOCKS5 proxy' : 'The HTTP proxy');
	const password = proxy.user ? getVaultData().secrets[secretKeys.proxyPassword(connection.id)] : undefined;
	const tunnel = await relay({ kind: proxy.kind, host: proxy.host, port: proxy.port, user: proxy.user, password, tls: proxy.kind === 'http' && !!proxy.tls, target, localPort: proxy.localPort }, events);
	step.ok(`${describeProxy(proxy)}${proxy.user ? ' · login accepted' : ''} · ${target.host}:${target.port} reached → 127.0.0.1:${tunnel.port}`);
	return tunnel;
}

async function openKubectl(connection: Connection, proxy: KubectlProxy, step: AttemptLog, signal?: AbortSignal, events?: TunnelEvents): Promise<OpenTunnel> {
	let { context, namespace, target, port } = proxy;
	const instance = connection.cloud?.provider === 'gcp' ? connection.cloud.instanceConnectionName : undefined;
	if (instance && (!target || !port)) {
		// A fixed context limits the search to that cluster; without one every context is scanned.
		const { routes, errors } = await findProxies(instance, false, context);
		const route = target ? routes.find(r => r.context === context && r.namespace === namespace && `deployment/${r.deployment}` === target) : routes[0];
		if (!route) {
			const why = target ? 'The chosen proxy no longer serves this instance.' : context ? `No Cloud SQL proxy for this instance was found in context ${context}.` : 'No Cloud SQL proxy for this instance was found in your kubectl contexts.';
			throw new Error(`${why}${errors.length ? ` Contexts that could not be read: ${errors.join('; ')}` : ''}`);
		}
		({ context, namespace } = route);
		target = `deployment/${route.deployment}`;
		port = port ?? route.targetPort;
	}
	const selector = proxy.selector;
	if (!context || !namespace || !(target || selector) || !port) throw new Error('The proxy needs a context, a namespace, a target and a port');
	const [ctx, ns] = [context, namespace];
	// The login first: a missing Secret or key fails before a tunnel is opened.
	let credentials: OpenTunnel['credentials'];
	if (proxy.secret) {
		credentials = await readSecret(ctx, ns, proxy.secret);
		step.ok(`login from Secret ${proxy.secret.name} (${[proxy.secret.userKey && 'user', 'password'].filter(Boolean).join(' and ')})`);
	}
	if (selector) {
		target = await pickPod(ctx, ns, selector);
		step.ok(`label selector ${selector} → ${target}`);
	}
	const forward = await portForward(
		{ context: ctx, namespace: ns, target: target as string, port, localPort: proxy.localPort, ...(selector ? { resolveTarget: () => pickPod(ctx, ns, selector), stillServes: (pod: string) => podServes(ctx, ns, pod) } : {}) },
		signal,
		events,
	);
	step.ok(`kubectl port-forward ${ctx}/${ns}/${target}:${port} → 127.0.0.1:${forward.port}`);
	return { ...forward, ...(credentials ? { credentials } : {}) };
}

/**
 * Opens the tunnel of a connection's proxy and tells where it listens locally. kubectl forwards to
 * something in a cluster; SSH, SSM, IAP, SOCKS5 and HTTP forward to the connection's own host and port.
 * For Cloud SQL, an empty kubectl target picks the Cloud SQL proxy that serves the instance, and a
 * target without a port takes the port from that proxy's arguments.
 */
export async function openProxy(connection: Connection, step: AttemptLog, signal?: AbortSignal, events?: TunnelEvents): Promise<OpenTunnel> {
	const proxy = connection.proxy;
	if (!proxy) throw new Error('No proxy configured');
	switch (proxy.kind) {
		case 'ssh':
			return openSsh(connection, proxy, step, signal, events);
		case 'ssm':
			return openSsm(connection, proxy, step, signal, events);
		case 'iap':
			return openIap(connection, proxy, step, signal, events);
		case 'socks5':
		case 'http':
			return openRelay(connection, proxy, step, events);
		case 'kubectl':
			return openKubectl(connection, proxy, step, signal, events);
	}
}
