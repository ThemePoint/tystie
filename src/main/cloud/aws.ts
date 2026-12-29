import { Signer } from '@aws-sdk/rds-signer';
import { fromIni, fromNodeProviderChain } from '@aws-sdk/credential-providers';
import type { AwsTarget } from '../../shared/ipc';
import type { CloudResolver } from './types';

/**
 * Amazon RDS / Aurora with IAM database authentication: a 15-minute token signed with the AWS
 * credentials of a profile in ~/.aws (SSO profiles included), or the default credential chain.
 */
export const resolveAws: CloudResolver<AwsTarget> = async (connection, target) => {
	if (!connection.user) throw new Error('Enter the database user for IAM login in the connection settings.');
	const signer = new Signer({
		hostname: target.host,
		port: target.port,
		username: connection.user,
		region: target.region,
		credentials: target.profile ? fromIni({ profile: target.profile }) : fromNodeProviderChain(),
	});
	const token = await signer.getAuthToken();
	// RDS certificates are signed by Amazon's own CA, which is not in Node's trust store: encrypted, not verified.
	return { host: target.host, port: target.port, password: token, cleartextPassword: true, tls: 'require' };
};
