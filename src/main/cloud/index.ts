import type { CloudProviderId, CloudTarget, Connection } from '../../shared/ipc';
import type { Endpoint } from '../drivers/types';
import { resolveAws } from './aws';
import { resolveAzure } from './azure';
import { resolveGcp } from './gcp';
import type { CloudResolver } from './types';
import type { AttemptLog } from '../logger';

/** One resolver per provider in shared/platforms/cloud.ts. */
const RESOLVERS: { [K in CloudProviderId]: CloudResolver<Extract<CloudTarget, { provider: K }>> } = {
	gcp: resolveGcp,
	aws: resolveAws,
	azure: resolveAzure,
};

export function resolveCloud(connection: Connection, target: CloudTarget, step: AttemptLog): Promise<Endpoint> {
	return (RESOLVERS[target.provider] as CloudResolver<CloudTarget>)(connection, target, step);
}
