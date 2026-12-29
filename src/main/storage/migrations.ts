import { CONFIG_VERSION } from './schema';

/**
 * Migrations from one format version to the next, keyed by the version they start from:
 * `migrations[1]` turns a v1 document into v2, and so on. Each one gets the raw (unvalidated)
 * document and returns the next version; validation runs once after the last step.
 *
 * Example for a future v2:
 *   1: doc => ({ ...doc, formatVersion: 2, connections: doc.connections.map(c => ({ ...c, sshTunnel: null })) }),
 */
const migrations: Record<number, (doc: Record<string, unknown>) => Record<string, unknown>> = {};

export class FutureVersionError extends Error {
	constructor(readonly version: number) {
		super(`config.json has format version ${version}, this app only knows up to ${CONFIG_VERSION}`);
	}
}

export function migrate(doc: Record<string, unknown>): Record<string, unknown> {
	let current = doc;
	let version = typeof current.formatVersion === 'number' ? current.formatVersion : 0;
	// Written by a newer app version: don't touch it, a downgrade must not destroy data.
	if (version > CONFIG_VERSION) throw new FutureVersionError(version);
	while (version < CONFIG_VERSION) {
		const step = migrations[version];
		if (!step) throw new Error(`No migration from config format version ${version}`);
		current = step(current);
		version++;
	}
	return current;
}
