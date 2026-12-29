import { AuthTypes, Connector, IpAddressTypes } from '@google-cloud/cloud-sql-connector';
import { GoogleAuth } from 'google-auth-library';
import type { Connection, GcpTarget } from '../../shared/ipc';
import type { Endpoint } from '../drivers/types';
import type { AttemptLog } from '../logger';
import type { CloudResolver } from './types';
import { openProxy } from './proxy';
import { dataApiDriver } from './gcpDataApi';

/**
 * Google Cloud SQL through the Cloud SQL Node.js connector with automatic IAM database login.
 * Credentials come from Application Default Credentials (`gcloud auth application-default login`).
 */

/** The signed-in Google account, for connections that leave the IAM user empty. */
async function currentAccount(): Promise<string> {
	const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/sqlservice.admin', 'https://www.googleapis.com/auth/userinfo.email'] });
	const credentials = await auth.getCredentials();
	if (credentials.client_email) return credentials.client_email;
	const client = await auth.getClient();
	const { token } = await client.getAccessToken();
	const info = token ? await (client as unknown as { getTokenInfo: (t: string) => Promise<{ email?: string }> }).getTokenInfo(token) : {};
	if (!info.email) throw new Error('Could not tell which Google account is signed in. Enter the IAM user in the connection settings.');
	return info.email;
}

/** Cloud SQL's IAM user names: Postgres drops `.gserviceaccount.com`, MySQL keeps only the part before `@`. */
function iamUser(email: string, engine: string): string {
	if (engine === 'mysql') return email.split('@')[0];
	return email.replace(/\.gserviceaccount\.com$/, '');
}

/**
 * Through a Cloud SQL proxy inside a GKE cluster (for instances with only a private IP). That proxy does not
 * log in by itself, so the client sends the IAM user with a Google access token as password.
 */
async function viaProxy(connection: Connection, step: AttemptLog): Promise<Endpoint> {
	const forward = await openProxy(connection, step);
	try {
		const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
		const { token } = await (await auth.getClient()).getAccessToken();
		if (!token) throw new Error('No Google access token received. Run `gcloud auth application-default login` and try again.');
		const email = connection.user || (await currentAccount());
		// The proxy listens unencrypted on the pod; the tunnel to it is kubectl's.
		return { host: '127.0.0.1', port: forward.port, user: iamUser(email, connection.engine), password: token, cleartextPassword: connection.engine === 'mysql', dispose: forward.stop };
	} catch (err) {
		forward.stop();
		throw err;
	}
}

export const resolveGcp: CloudResolver<GcpTarget> = async (connection, target, step) => {
	if (connection.proxy && target.route !== 'dataapi') return viaProxy(connection, step);
	if (target.route === 'dataapi') {
		step.info('Statements run through the Cloud SQL Data API (no direct network connection)');
		return { driver: dataApiDriver(target) };
	}
	const connector = new Connector({ userAgent: 'tystie' });
	try {
		const options = await connector.getOptions({ instanceConnectionName: target.instanceConnectionName, ipType: target.ipType as IpAddressTypes, authType: AuthTypes.IAM });
		const email = connection.user || (await currentAccount());
		return { user: iamUser(email, connection.engine), stream: options.stream, dispose: () => connector.close() };
	} catch (err) {
		connector.close();
		const message = (err as Error).message ?? String(err);
		if (/default credentials|could not load the default/i.test(message)) throw new Error('No Google sign-in found. Run `gcloud auth application-default login` and try again.');
		throw err;
	}
};
