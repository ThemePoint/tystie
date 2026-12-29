import { promises as dns } from 'node:dns';
import net from 'node:net';
import { GoogleAuth } from 'google-auth-library';
import type { Connection, GcpTarget } from '../../shared/ipc';
import type { AttemptLog } from '../logger';
import { findProxies } from '../cloud/kube';
import { dataApiAccess } from '../cloud/gcpDataApi';
import { forwardsToHost } from '../../shared/proxies';

/**
 * Runs after a failed connect and logs, step by step, how far the connection got: name resolution,
 * TCP reachability and — for Cloud SQL — what the instance offers. Never logs credentials.
 */

const PROBE_TIMEOUT_MS = 5000;
type Logger = AttemptLog;
const report = (l: Logger, ok: boolean, text: string): void => (ok ? l.ok(text) : l.fail(text));

/** Resolves a host name; logs and returns the addresses (empty when it fails). */
async function resolve(l: Logger, host: string): Promise<string[]> {
	if (net.isIP(host)) return [host];
	try {
		const addresses = (await dns.lookup(host, { all: true })).map(a => a.address);
		l.ok(`DNS ${host} → ${addresses.join(', ')}`);
		return addresses;
	} catch (err) {
		l.fail(`DNS ${host} failed (${(err as { code?: string }).code ?? (err as Error).message}): the host name does not exist or no DNS server answers (VPN/private zone?).`);
		return [];
	}
}

/** Opens and closes a plain TCP connection. */
function tcpProbe(address: string, port: number): Promise<{ ok: boolean; detail: string }> {
	return new Promise(done => {
		const started = Date.now();
		const socket = net.connect({ host: address, port });
		const finish = (ok: boolean, detail: string): void => {
			socket.destroy();
			done({ ok, detail });
		};
		socket.setTimeout(PROBE_TIMEOUT_MS);
		socket.once('connect', () => finish(true, `open (${Date.now() - started} ms)`));
		socket.once('timeout', () => finish(false, `no answer within ${PROBE_TIMEOUT_MS / 1000} s — packets are dropped: firewall, missing VPN, wrong IP type or the server is not listening on a reachable interface`));
		socket.once('error', (err: NodeJS.ErrnoException) => {
			const reasons: Record<string, string> = {
				ECONNREFUSED: 'refused — the host is reachable but nothing listens on this port (wrong port, server stopped)',
				EHOSTUNREACH: 'host unreachable — no route to this address (VPN, network)',
				ENETUNREACH: 'network unreachable — no route to this network (VPN, IPv6 without connectivity)',
				ECONNRESET: 'reset by the remote side or a firewall',
			};
			finish(false, reasons[err.code ?? ''] ?? `${err.code ?? ''} ${err.message}`.trim());
		});
	});
}

async function probeHost(l: Logger, host: string, port: number): Promise<void> {
	const addresses = await resolve(l, host);
	for (const address of addresses.slice(0, 3)) {
		const result = await tcpProbe(address, port);
		report(l, result.ok, `TCP ${address}:${port} ${result.detail}`);
		if (result.ok) {
			l.info('The port is reachable, so the problem is after the network: TLS settings, user/password, database name or permissions — see the error above.');
			return;
		}
	}
}

interface ConnectSettings {
	ipAddresses?: { type: string; ipAddress: string }[];
	dnsName?: string;
	pscEnabled?: boolean;
	databaseVersion?: string;
	region?: string;
}

const IP_TYPE_NAMES: Record<string, string> = { PRIMARY: 'public', PRIVATE: 'private', OUTGOING: 'outgoing' };

async function probeGcp(l: Logger, target: GcpTarget): Promise<void> {
	const [project, region, instance] = target.instanceConnectionName.split(':');
	let settings: ConnectSettings;
	try {
		const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/sqlservice.admin'] });
		const client = await auth.getClient();
		const response = await client.request<ConnectSettings>({ url: `https://sqladmin.googleapis.com/sql/v1beta4/projects/${encodeURIComponent(project)}/instances/${encodeURIComponent(instance)}/connectSettings` });
		settings = response.data;
	} catch (err) {
		const status = (err as { response?: { status?: number } }).response?.status;
		const reasons: Record<number, string> = {
			403: 'access denied — your account needs the "Cloud SQL Client" role (cloudsql.instances.connect) and the Cloud SQL Admin API must be enabled in the project',
			404: 'instance not found — check project, region and instance name',
		};
		l.fail(`Cloud SQL Admin API: ${(status && reasons[status]) || (err as Error).message}`);
		return;
	}
	const ips = settings.ipAddresses ?? [];
	l.ok(
		`Cloud SQL instance ${instance} (${settings.databaseVersion ?? '?'}, ${settings.region ?? region}): ${ips.map(ip => `${IP_TYPE_NAMES[ip.type] ?? ip.type} ${ip.ipAddress}`).join(', ') || 'no IP addresses'}${settings.pscEnabled ? ', Private Service Connect enabled' : ''}`,
	);

	let address: string | undefined;
	if (target.ipType === 'PSC') {
		if (!settings.pscEnabled || !settings.dnsName) {
			l.fail('IP type is PSC, but the instance has no Private Service Connect endpoint.');
			return;
		}
		address = (await resolve(l, settings.dnsName))[0];
	} else {
		const wanted = target.ipType === 'PUBLIC' ? 'PRIMARY' : 'PRIVATE';
		address = ips.find(ip => ip.type === wanted)?.ipAddress;
		if (!address) {
			const other = ips.filter(ip => ip.type !== 'OUTGOING').map(ip => IP_TYPE_NAMES[ip.type] ?? ip.type);
			l.fail(`The connection uses IP type ${target.ipType}, but the instance has no ${IP_TYPE_NAMES[wanted]} IP.${other.length ? ` Available: ${other.join(', ')} — change the IP type in the connection settings.` : ''}`);
			return;
		}
	}
	if (!address) return;
	const result = await tcpProbe(address, 3307);
	report(l, result.ok, `TCP ${address}:3307 (Cloud SQL connector port) ${result.detail}`);
	if (result.ok) l.info('The instance is reachable, so the problem is after the network: IAM database user, permissions or database name — see the error above.');
	else if (target.ipType === 'PRIVATE') {
		const hasPublic = ips.some(ip => ip.type === 'PRIMARY');
		const proxies = await findProxies(target.instanceConnectionName).catch(() => ({ routes: [], errors: [] }));
		const options = [
			...(proxies.routes[0] ? [`Connect through the Kubernetes cluster: set the route to Kubernetes (proxy ${proxies.routes[0].id} was found).`] : []),
			...(hasPublic ? ['Switch the IP type to Public: the instance also has a public IP address.'] : []),
			'Use the Cloud SQL Data API as the route: statements run through Google, no network path needed (the API must be enabled on the instance).',
			'Connect to the VPC network, for example through a VPN.',
			...(hasPublic ? [] : ['Enable a public IP address on the instance. Access is still authorized through IAM; no authorized networks are needed.']),
		];
		l.info(`The instance can only be reached on its private IP address ${address}, which is not accessible from this network.\n${options.map(o => `• ${o}`).join('\n')}`);
	}
}

/** Data API: is it enabled on the instance? (The error of the attempt already says what the API answered.) */
async function probeDataApi(l: Logger, target: GcpTarget): Promise<void> {
	try {
		const access = await dataApiAccess(target);
		if (access === 'ALLOW_DATA_API') {
			l.ok('The Data API is enabled on the instance.');
			l.info('Check that your account has the permission cloudsql.instances.executesql and is an IAM database user of the instance.');
		} else {
			const [project, , instance] = target.instanceConnectionName.split(':');
			l.fail('The Data API is not enabled on the instance.');
			l.info(`An administrator can enable it with:\ngcloud sql instances patch ${instance} --project=${project} --data-api-access=ALLOW_DATA_API`);
		}
	} catch (err) {
		l.fail(`Could not read the instance settings: ${(err as Error).message}`);
	}
}

/** Through a cluster proxy: shows which proxies serve the instance. */
async function probeKubernetes(l: Logger, target: GcpTarget): Promise<void> {
	const { routes, errors } = await findProxies(target.instanceConnectionName, true);
	if (routes.length) l.ok(`Cloud SQL proxies for this instance: ${routes.map(r => `${r.id} (port ${r.targetPort}${r.ready ? '' : ', no running pod'})`).join(', ')}`);
	else l.fail('No Cloud SQL proxy for this instance was found in your kubectl contexts.');
	for (const error of errors) l.info(`Context not readable: ${error}`);
	if (routes.length && !routes.some(r => r.ready)) l.info('None of the proxies has a running pod. Check the deployment in the cluster.');
}

/** What the error says about TLS, and what to change in the SSL/TLS tab. */
const TLS_HINTS: [RegExp, string][] = [
	[/certificate has expired|CERT_HAS_EXPIRED/i, 'The server certificate has expired. It has to be renewed on the server. Until then the mode require encrypts without checking it.'],
	[
		/self[- ]signed|unable to verify the first certificate|unable to get local issuer|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|not trusted/i,
		'The server certificate is not trusted. Choose the CA file that signed it in the SSL/TLS tab, or use the mode require to encrypt without checking the certificate.',
	],
	[/Hostname\/IP does not match|altnames|ALTNAME_INVALID|host name mismatch/i, 'The certificate is made out for another host name. Connect with a name the certificate names, or use the mode verify-ca, which checks the CA but not the host name.'],
	[/bad decrypt|BAD_DECRYPT|unable to load private key|bad password read|PEM_read/i, 'The client key could not be read. Check the key password in the SSL/TLS tab and that the key file is in PEM format.'],
	[/key values mismatch|KEY_VALUES_MISMATCH/i, 'The client key does not belong to the client certificate.'],
	[/certificate required|alert number 116|alert bad certificate|alert unknown ca|certificate unknown/i, 'The server wants a client certificate it trusts. Choose certificate and key in the SSL/TLS tab.'],
	[/does not support SSL|not support secure connection|HANDSHAKE_NO_SSL_SUPPORT|wrong version number|packet length too long|EPROTO/i, 'The server does not speak TLS on this port. Use the mode disable, or prefer where offered.'],
	[/no pg_hba\.conf entry.*(SSL off|no encryption)|SSL connection is required|requires (SSL|secure transport)|insecure transport/i, 'The server only takes encrypted connections. Choose at least the mode require in the SSL/TLS tab.'],
];

/** SSH: the jump host, and hints for what the error says. */
async function probeSsh(l: Logger, connection: Connection, message: string): Promise<void> {
	if (connection.proxy?.kind !== 'ssh') return;
	const proxy = connection.proxy;
	if (/could not open a connection to/i.test(message)) {
		l.ok(`SSH login at ${proxy.host}:${proxy.port} worked.`);
		l.info(
			`The jump host could not reach ${connection.host}:${connection.port}. Host and port of the connection are resolved by the jump host, so localhost means the jump host itself. Check them there, e.g. with nc -vz ${connection.host} ${connection.port}.`,
		);
		return;
	}
	if (/refused the login/i.test(message)) {
		if (proxy.auth === 'agent') l.info('ssh-add -l lists the keys your SSH agent offers. The server needs one of them in ~/.ssh/authorized_keys of this user.');
		else if (proxy.auth === 'key') l.info('The public half of the key has to be in ~/.ssh/authorized_keys of this user on the jump host.');
		else l.info('Some servers do not take passwords at all (PasswordAuthentication no). Then use a key or the SSH agent.');
		return;
	}
	if (/^(The )?SSH|SSH host/.test(message)) await probeHost(l, proxy.host, proxy.port);
	else l.info('The SSH tunnel was open, so the problem is behind it: TLS settings, user and password or the database name. See the error above.');
}

/** SOCKS5 and HTTP proxies: the proxy itself, and hints for what the error says. */
async function probeRelay(l: Logger, connection: Connection, message: string): Promise<void> {
	const proxy = connection.proxy;
	if (proxy?.kind !== 'socks5' && proxy?.kind !== 'http') return;
	const name = proxy.kind === 'socks5' ? 'SOCKS5 proxy' : 'HTTP proxy';
	if (/refused the login|wants a login|accepts none of the offered logins/i.test(message)) {
		l.ok(`The ${name} at ${proxy.host}:${proxy.port} answered.`);
		l.info(proxy.user ? 'Check user and password of the proxy in the Proxy tab.' : 'Enter a user and password for the proxy in the Proxy tab.');
		return;
	}
	if (/could not reach|does not allow a tunnel|answered CONNECT/i.test(message)) {
		l.ok(`The ${name} at ${proxy.host}:${proxy.port} answered and accepted the login.`);
		l.info(`The proxy resolves ${connection.host} itself and connects to port ${connection.port}. Check that it can reach them and that its rules allow that port.`);
		return;
	}
	if (/proxy|not a SOCKS5|like an HTTP proxy/i.test(message)) await probeHost(l, proxy.host, proxy.port);
	else l.info('The proxy tunnel was open, so the problem is behind it: TLS settings, user and password or the database name. See the error above.');
}

/** SSM and IAP: the CLI explained the problem already; say what the tunnel needs. */
function hintCliTunnel(l: Logger, connection: Connection, message: string): void {
	const proxy = connection.proxy;
	if (proxy?.kind === 'ssm') {
		if (/not installed|SSO|credentials|profile/i.test(message)) return;
		if (/aws ssm start-session|SSM|instance/i.test(message))
			l.info(
				`SSM needs the AWS CLI with session-manager-plugin, a role with ssm:StartSession, and an instance with a running SSM agent that can reach ${connection.host}:${connection.port}. Try it in a terminal with aws ssm start-session --target <instance> --document-name AWS-StartPortForwardingSessionToRemoteHost.`,
			);
		else l.info('The SSM session was open, so the problem is behind it: TLS settings, user and password or the database name. See the error above.');
	} else if (proxy?.kind === 'iap') {
		if (/not installed|not signed in/i.test(message)) return;
		if (/gcloud|IAP/i.test(message)) l.info('IAP needs a firewall rule that lets 35.235.240.0/20 reach the port, and the role IAP-secured Tunnel User for your account. Try it in a terminal with gcloud compute start-iap-tunnel.');
		else l.info('The IAP tunnel was open, so the problem is behind it: TLS settings, user and password or the database name. See the error above.');
	}
}

/** kubectl: hints for selectors and Secrets. */
function hintKubectl(l: Logger, connection: Connection, message: string): void {
	const proxy = connection.proxy;
	if (proxy?.kind !== 'kubectl') return;
	if (/Secret/.test(message)) return void l.info('The login is read from the Secret when connecting. Your kubectl user needs get on secrets in that namespace.');
	if (/label selector|matching/.test(message)) return void l.info(`kubectl get pods -l ${proxy.selector ?? ''} -n ${proxy.namespace ?? ''} shows which pods the selector matches.`);
	l.info(`Connected through kubectl port-forward. Check the context, namespace, ${proxy.selector ? 'label selector' : 'target'} and port of the proxy${proxy.secret ? ', and the keys of the Secret' : ''}.`);
}

/** Logs what can be found out about why `connection` failed. Errors in here are swallowed. */
export async function diagnose(connection: Connection, l: AttemptLog, message: string = ''): Promise<void> {
	try {
		l.info('checking why the connection failed');
		const cloud = connection.cloud;
		// A file that could not be read says everything already.
		if (/^(The|Could not read the) (CA file|client certificate|client key|SSH key)|^tystie is not allowed to read/.test(message)) return;
		// The proxy's own certificate, not the database's: the SSL/TLS tab does not apply.
		if (/^TLS to the HTTPS proxy/.test(message)) return void l.info('The certificate of the proxy itself is checked against the public certificate authorities. A proxy with a certificate of its own CA can not be used with TLS yet.');
		const tlsHint = TLS_HINTS.find(([pattern]) => pattern.test(message))?.[1];
		if (tlsHint) {
			l.info(tlsHint);
			if (forwardsToHost(connection.proxy) && /host name/.test(tlsHint)) l.info('Through the tunnel the certificate is checked against the host of the connection, as the other end sees it.');
			return;
		}
		if (cloud?.provider === 'gcp' && cloud.route === 'dataapi') await probeDataApi(l, cloud);
		else if (cloud?.provider === 'gcp' && connection.proxy) await probeKubernetes(l, cloud);
		else if (connection.proxy?.kind === 'ssh') await probeSsh(l, connection, message);
		else if (connection.proxy?.kind === 'socks5' || connection.proxy?.kind === 'http') await probeRelay(l, connection, message);
		else if (connection.proxy?.kind === 'ssm' || connection.proxy?.kind === 'iap') hintCliTunnel(l, connection, message);
		else if (connection.proxy) hintKubectl(l, connection, message);
		else if (cloud?.provider === 'gcp') await probeGcp(l, cloud);
		else if (cloud) await probeHost(l, cloud.host, cloud.port);
		else if (connection.host && connection.port) await probeHost(l, connection.host, connection.port);
	} catch (err) {
		l.info(`check aborted: ${(err as Error).message}`);
	}
}
