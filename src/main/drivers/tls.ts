import { readFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ConnectionOptions } from 'node:tls';
import type { TlsMode, TlsSettings } from '../../shared/ipc';
import type { Endpoint } from './types';

/**
 * A connection's SSL/TLS settings, ready for the drivers: the files are read once when connecting, so
 * a missing or unreadable file is reported before the driver tries anything.
 */
export interface LoadedTls {
	mode: TlsMode;
	ca?: Buffer;
	cert?: Buffer;
	key?: Buffer;
	passphrase?: string;
	/** The paths as given (Couchbase wants the trust store as a file). */
	caFile?: string;
}

/** `~/…` as the shell would read it. */
export const expandHome = (file: string): string => (file === '~' ? os.homedir() : file.startsWith('~/') ? path.join(os.homedir(), file.slice(2)) : file);

/** Reads a certificate or key file; the error says which file and why, never its content. */
export async function readSecretFile(file: string, what: string): Promise<Buffer> {
	let data: Buffer;
	try {
		data = await readFile(expandHome(file));
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'ENOENT') throw new Error(`The ${what} ${file} does not exist`);
		if (code === 'EACCES' || code === 'EPERM') throw new Error(`tystie is not allowed to read the ${what} ${file}`);
		if (code === 'EISDIR') throw new Error(`The ${what} ${file} is a folder, not a file`);
		throw new Error(`Could not read the ${what} ${file}: ${(err as Error).message}`);
	}
	if (!data.length) throw new Error(`The ${what} ${file} is empty`);
	return data;
}

export async function loadTls(settings: TlsSettings, passphrase: string | undefined): Promise<LoadedTls> {
	if (settings.mode === 'disable') return { mode: 'disable' };
	if (!!settings.certFile !== !!settings.keyFile) throw new Error('A client certificate needs its key file, and a key file its certificate');
	const [ca, cert, key] = await Promise.all([
		settings.caFile ? readSecretFile(settings.caFile, 'CA file') : undefined,
		settings.certFile ? readSecretFile(settings.certFile, 'client certificate') : undefined,
		settings.keyFile ? readSecretFile(settings.keyFile, 'client key') : undefined,
	]);
	return {
		mode: settings.mode,
		...(ca ? { ca, caFile: expandHome(settings.caFile!) } : {}),
		...(cert ? { cert } : {}),
		...(key ? { key } : {}),
		...(key && passphrase ? { passphrase } : {}),
	};
}

/**
 * The TLS a driver has to do: what a cloud login forces, else the connection's own settings.
 * Undefined: neither, the driver keeps its defaults and the TLS options of the URL.
 */
export function tlsOf(endpoint: Endpoint): LoadedTls | undefined {
	if (endpoint.tls) return { mode: endpoint.tls === 'verify' ? 'verify-full' : 'require' };
	return endpoint.tlsSettings;
}

export const verifies = (tls: LoadedTls): boolean => tls.mode === 'verify-ca' || tls.mode === 'verify-full';

/**
 * Node TLS options for a mode that encrypts. `verify-ca` checks the chain but not the host name.
 * `servername`: the host the certificate is for, when the driver connects to a tunnel's local end.
 */
export function nodeTls(tls: LoadedTls, servername?: string): ConnectionOptions {
	return {
		rejectUnauthorized: verifies(tls),
		...(tls.ca ? { ca: tls.ca } : {}),
		...(tls.cert ? { cert: tls.cert } : {}),
		...(tls.key ? { key: tls.key } : {}),
		...(tls.passphrase ? { passphrase: tls.passphrase } : {}),
		...(servername && !net.isIP(servername) ? { servername } : {}),
		...(tls.mode === 'verify-ca' ? { checkServerIdentity: () => undefined } : {}),
	};
}
