import { DefaultAzureCredential } from '@azure/identity';
import type { AzureTarget } from '../../shared/ipc';
import type { CloudResolver } from './types';

/** Token audiences: Azure Database for PostgreSQL / MySQL share one, Azure SQL has its own. */
const SCOPES = {
	ossrdbms: 'https://ossrdbms-aad.database.windows.net/.default',
	sql: 'https://database.windows.net/.default',
};

/**
 * Microsoft Entra ID: an access token from the local Azure sign-in (Azure CLI `az login`, VS Code,
 * environment, …) via DefaultAzureCredential.
 */
export const resolveAzure: CloudResolver<AzureTarget> = async (connection, target) => {
	const credential = new DefaultAzureCredential(target.tenantId ? { tenantId: target.tenantId } : {});
	const isSqlServer = connection.engine === 'sqlserver';
	let token: string;
	try {
		token = (await credential.getToken(isSqlServer ? SCOPES.sql : SCOPES.ossrdbms)).token;
	} catch {
		throw new Error('No Azure sign-in found. Run `az login` and try again.');
	}
	const base = { host: target.host, port: target.port, tls: 'verify' as const };
	if (isSqlServer) return { ...base, accessToken: token };
	if (!connection.user) throw new Error('Enter the Entra user or group in the connection settings.');
	return { ...base, user: connection.user, password: token, cleartextPassword: true };
};
