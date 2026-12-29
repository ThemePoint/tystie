import type { IapProxy } from '../../shared/ipc';
import { cliTunnel, type CliTunnel, type CliTunnelEvents } from './cliTunnel';
import { missingToolMessage } from '../../shared/cliTools';
import { toolCommand } from './toolEnv';
import { platform } from '../platform';

/**
 * Google IAP TCP forwarding: `gcloud compute start-iap-tunnel`. To a Compute Engine instance (its own
 * port, `--zone`), or to an IP or name in a VPC network (`--region --network`, optionally
 * `--dest-group`). gcloud has no `--remote-host` that hops on from an instance: IAP only reaches the
 * instance itself or a host of a destination group. Credentials come from gcloud's login.
 */

const INSTALL = missingToolMessage('gcloud', platform);

/** The arguments of `gcloud compute start-iap-tunnel` to listen on 127.0.0.1:localPort. */
export function iapArgs(proxy: IapProxy, host: string | undefined, port: number, localPort: number): string[] {
	const where = proxy.instance ? [proxy.instance] : [host ?? ''];
	const scope = proxy.instance ? [`--zone=${proxy.zone ?? ''}`] : [`--region=${proxy.region ?? ''}`, `--network=${proxy.network ?? ''}`, ...(proxy.destGroup ? [`--dest-group=${proxy.destGroup}`] : [])];
	return ['compute', 'start-iap-tunnel', ...where, String(port), `--local-host-port=127.0.0.1:${localPort}`, `--project=${proxy.project}`, ...scope, '--quiet'];
}

/** What gcloud said, as a user can act on it. */
export function explainGcloud(output: string, port: number): string | undefined {
	if (/You do not currently have an active account|gcloud auth login|Reauthentication (is )?required|problem refreshing your current auth tokens|invalid_grant/i.test(output))
		return 'gcloud is not signed in or the login has expired. Run gcloud auth login and connect again';
	if (/4033|not authorized/i.test(output)) return `IAP refused the tunnel. Your account needs the role IAP-secured Tunnel User (roles/iap.tunnelResourceAccessor), and a firewall rule has to let 35.235.240.0/20 reach port ${port}`;
	if (/4003|failed to connect to backend/i.test(output)) return `IAP could not reach port ${port}. Check that the database listens there and that a firewall rule lets 35.235.240.0/20 in`;
	if (/4047|was not found|not found/i.test(output)) return 'The instance or destination was not found. Check project, zone and name';
	const error = output
		.split('\n')
		.map(l => l.trim())
		.filter(l => l.startsWith('ERROR:'))
		.pop();
	return error ? error.replace(/^ERROR:\s*(\(gcloud[^)]*\)\s*)?/, '') : undefined;
}

export function iapTunnel(proxy: IapProxy, target: { host?: string; port: number }, signal?: AbortSignal, events?: CliTunnelEvents): Promise<CliTunnel> {
	return cliTunnel(
		{
			name: 'gcloud compute start-iap-tunnel',
			command: toolCommand('gcloud'),
			args: localPort => iapArgs(proxy, target.host, target.port, localPort),
			localPort: proxy.localPort,
			missing: INSTALL,
			explain: output => explainGcloud(output, target.port),
			// gcloud starts slowly and tests the tunnel before it listens.
			readyTimeoutMs: 45_000,
		},
		signal,
		events,
	);
}
