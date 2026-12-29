import { execFile } from 'node:child_process';
import type { SsmProxy } from '../../shared/ipc';
import { cliTunnel, type CliTunnel, type CliTunnelEvents } from './cliTunnel';
import { missingToolMessage } from '../../shared/cliTools';
import { toolCommand, toolEnv } from './toolEnv';
import { commandInvocation, platform } from '../platform';

/**
 * AWS Systems Manager port forwarding: `aws ssm start-session` with the document
 * AWS-StartPortForwardingSessionToRemoteHost, through an EC2 instance to the database as the instance
 * sees it. The AWS CLI hands the session to session-manager-plugin, which listens on the local port.
 * Credentials come from the AWS CLI configuration (profile, SSO), never from tystie.
 */

export const SSM_DOCUMENT = 'AWS-StartPortForwardingSessionToRemoteHost';

const INSTALL_CLI = missingToolMessage('aws', platform);
const INSTALL_PLUGIN = missingToolMessage('session-manager-plugin', platform);

/** Options every aws call gets: region and, if set, the profile. `--flag=value`, so no value is read as an option. */
const common = (proxy: Pick<SsmProxy, 'region' | 'profile'>): string[] => [`--region=${proxy.region}`, ...(proxy.profile ? [`--profile=${proxy.profile}`] : [])];

/** The arguments of `aws ssm start-session` for a tunnel to host:port on 127.0.0.1:localPort. */
export function ssmArgs(proxy: Pick<SsmProxy, 'region' | 'profile'>, instanceId: string, host: string, port: number, localPort: number): string[] {
	const parameters = JSON.stringify({ host: [host], portNumber: [String(port)], localPortNumber: [String(localPort)] });
	return ['ssm', 'start-session', `--target=${instanceId}`, `--document-name=${SSM_DOCUMENT}`, `--parameters=${parameters}`, ...common(proxy)];
}

/** What the AWS CLI or the plugin said, as a user can act on it. */
export function explainAws(output: string, proxy: Pick<SsmProxy, 'profile'>): string | undefined {
	const profile = proxy.profile ? ` --profile ${proxy.profile}` : '';
	if (/SessionManagerPlugin is not found/i.test(output)) return INSTALL_PLUGIN;
	if (/Token has expired|SSO session .*(expired|invalid)|UnauthorizedSSOToken|Error when retrieving token from sso|refresh failed/i.test(output)) return `The AWS SSO login has expired. Run aws sso login${profile} and connect again`;
	if (/The config profile \((.*)\) could not be found/i.test(output)) return `The AWS profile ${proxy.profile ?? ''} does not exist in ~/.aws/config`;
	if (/Unable to locate credentials|NoCredentialProviders|could not be found.*credentials/i.test(output)) return `No AWS credentials found. Run aws configure${profile} or aws sso login${profile}`;
	if (/TargetNotConnected/i.test(output)) return 'The instance is not connected to Systems Manager. Is the SSM agent running there, and does the instance have a role with AmazonSSMManagedInstanceCore?';
	if (/AccessDenied|not authorized to perform/i.test(output)) return `AWS refused the session. Your role needs ssm:StartSession on the instance and on the document ${SSM_DOCUMENT}`;
	if (/InvalidDocument|document.*(not found|does not exist)/i.test(output)) return `The SSM document ${SSM_DOCUMENT} is not available. It needs SSM Agent 3.1.1374.0 or newer on the instance`;
	if (/InvalidTarget|is not valid|InvalidInstanceId/i.test(output)) return 'The instance ID is not valid in this region and account';
	if (/Could not connect to the endpoint URL/i.test(output)) return 'The AWS API of this region could not be reached. Check the region and your network';
	return undefined;
}

function aws(args: string[], timeout: number = 20_000): Promise<string> {
	return new Promise((resolve, reject) => {
		let run: ReturnType<typeof commandInvocation>;
		try {
			// An aws.cmd on Windows runs through cmd.exe with checked arguments (see platform.ts).
			run = commandInvocation(toolCommand('aws'), args);
		} catch (err) {
			return reject(err as Error);
		}
		execFile(run.file, run.args, { timeout, maxBuffer: 8 * 1024 * 1024, env: toolEnv(), windowsHide: true, windowsVerbatimArguments: run.windowsVerbatimArguments }, (err, stdout, stderr) => {
			if (!err) return resolve(stdout);
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new Error(INSTALL_CLI));
			reject(new Error(err.killed ? 'The AWS CLI did not answer in time' : (stderr || err.message).trim().split('\n').pop()));
		});
	});
}

/** Fails with the install hint when session-manager-plugin is missing (the AWS CLI only says so after a session was started). */
export function checkPlugin(): Promise<void> {
	return new Promise((resolve, reject) => {
		const run = commandInvocation(toolCommand('session-manager-plugin'), ['--version']);
		execFile(run.file, run.args, { timeout: 10_000, env: toolEnv(), windowsHide: true, windowsVerbatimArguments: run.windowsVerbatimArguments }, err => {
			if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') reject(new Error(INSTALL_PLUGIN));
			else resolve();
		});
	});
}

/** The running instance with this Name tag; one, or a clear error. */
export async function instanceByName(proxy: Pick<SsmProxy, 'region' | 'profile'>, name: string): Promise<string> {
	const filters = JSON.stringify([
		{ Name: 'tag:Name', Values: [name] },
		{ Name: 'instance-state-name', Values: ['running'] },
	]);
	const out = await aws(['ec2', 'describe-instances', `--filters=${filters}`, '--query=Reservations[].Instances[].InstanceId', '--output=json', ...common(proxy)]).catch((err: Error) => {
		throw new Error(explainAws(err.message, proxy) ?? `Could not look up the instance ${name}: ${err.message}`);
	});
	const ids = (JSON.parse(out || '[]') as unknown[]).filter((v): v is string => typeof v === 'string').sort();
	if (!ids.length) throw new Error(`No running instance with the Name tag ${name} in ${proxy.region}`);
	return ids[0];
}

/** Opens the SSM tunnel to host:port. Logs nothing itself; `step` texts come from the caller. */
export async function ssmTunnel(proxy: SsmProxy, target: { host: string; port: number }, signal?: AbortSignal, events?: CliTunnelEvents): Promise<CliTunnel & { instanceId: string }> {
	await checkPlugin();
	const instanceId = proxy.instanceId ?? (await instanceByName(proxy, proxy.instanceName ?? ''));
	const tunnel = await cliTunnel(
		{
			name: 'aws ssm start-session',
			command: toolCommand('aws'),
			args: localPort => ssmArgs(proxy, instanceId, target.host, target.port, localPort),
			localPort: proxy.localPort,
			missing: INSTALL_CLI,
			explain: output => explainAws(output, proxy),
		},
		signal,
		events,
	);
	return { ...tunnel, instanceId };
}
