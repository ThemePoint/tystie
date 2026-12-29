import type { CloudTarget, Connection } from '../../shared/ipc';
import type { Endpoint } from '../drivers/types';
import type { AttemptLog } from '../logger';

/** Turns a cloud target into something a driver can connect to (host/socket + short-lived credentials). */
export type CloudResolver<T extends CloudTarget> = (connection: Connection, target: T, step: AttemptLog) => Promise<Endpoint>;
