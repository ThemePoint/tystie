import { createHash, createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import ssh2, { type Client, type ConnectConfig, type ServerHostKeyAlgorithm } from 'ssh2';
import type { HostKeyQuestion, SshAuthKind } from '../../shared/ipc';
import { readSecretFile } from '../drivers/tls';
import { isWindows } from '../platform';

/**
 * A local port forwarded through an SSH jump host (like `ssh -L`): every connection to 127.0.0.1:port
 * becomes a channel to the target as the jump host sees it. The host key is checked against the
 * known_hosts files and, failing that, against the key the user trusted for this connection before.
 */

export interface TrustedHostKey {
	host: string;
	port: number;
	fingerprint: string;
}

/** An SSH login: who, where, and the key trusted for that host before. */
export interface SshLogin {
	/** The host as it is known (known_hosts, the trusted key, messages). */
	host: string;
	port: number;
	user: string;
	auth: SshAuthKind;
	password?: string;
	keyPath?: string;
	passphrase?: string;
	/** The key trusted for this connection before (vault). */
	trusted?: TrustedHostKey;
	/** Where to actually connect, when not `host`:`port` (the local end of a tunnel). */
	dial?: { host: string; port: number };
}

export interface SshTunnelOptions extends SshLogin {
	/** The database as seen from the jump host. */
	target: { host: string; port: number };
	localPort?: number;
}

export interface TunnelEvents {
	/** The SSH connection broke and is being opened again. */
	lost?: (reason: string) => void;
	/** It is open again, on the same local port. */
	restored?: () => void;
	/** Opening it again failed for good (e.g. the host key changed meanwhile). */
	failed?: (reason: string) => void;
	/** The jump host could not open a connection to the target. */
	forwardFailed?: (reason: string) => void;
}

export interface Tunnel {
	port: number;
	stop: () => void;
	/** Why the jump host could not reach the target lately, if it said so. */
	lastError: () => string | undefined;
}

/** The host key was not accepted; `question` is set when the user may trust it. */
export class HostKeyError extends Error {
	constructor(
		message: string,
		readonly question?: HostKeyQuestion,
	) {
		super(message);
	}
}

const READY_TIMEOUT_MS = 20_000;
const RESTART_DELAYS_MS = [500, 1000, 2000, 5000, 10_000, 30_000];

export const fingerprintOf = (key: Buffer): string => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;

/** The key type at the start of an SSH public key blob (`ssh-ed25519`, `ecdsa-sha2-nistp256`, …). */
function keyTypeOf(key: Buffer): string {
	try {
		const length = key.readUInt32BE(0);
		return key.subarray(4, 4 + length).toString('ascii');
	} catch {
		return 'unknown';
	}
}

// ---- known_hosts ----

interface KnownKey {
	type: string;
	key: Buffer;
	revoked: boolean;
}

const glob = (pattern: string): RegExp =>
	new RegExp(
		`^${pattern
			.replace(/[.+^${}()|[\]\\]/g, '\\$&')
			.replace(/\*/g, '.*')
			.replace(/\?/g, '.')}$`,
		'i',
	);

/** Whether a known_hosts host field (`a,b,[c]:2222,|1|salt|hash`, patterns, negations) names host:port. */
function matchesHost(field: string, host: string, port: number): boolean {
	const name = port === 22 ? host.toLowerCase() : `[${host.toLowerCase()}]:${port}`;
	let match = false;
	for (const raw of field.split(',')) {
		const negated = raw.startsWith('!');
		const pattern = negated ? raw.slice(1) : raw;
		let hit: boolean;
		if (pattern.startsWith('|1|')) {
			const [, , salt, hash] = pattern.split('|');
			hit = !!salt && !!hash && createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64') === hash;
		} else hit = glob(pattern).test(name);
		if (hit && negated) return false;
		if (hit) match = true;
	}
	return match;
}

async function knownKeys(host: string, port: number): Promise<KnownKey[]> {
	// The system-wide file: /etc/ssh on macOS and Linux, %ProgramData%\ssh with Windows' OpenSSH.
	const system = isWindows ? path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'ssh', 'ssh_known_hosts') : '/etc/ssh/ssh_known_hosts';
	const files = [path.join(os.homedir(), '.ssh', 'known_hosts'), path.join(os.homedir(), '.ssh', 'known_hosts2'), system];
	const keys: KnownKey[] = [];
	for (const file of files) {
		const text = await readFile(file, 'utf8').catch(() => '');
		for (const raw of text.split('\n')) {
			const line = raw.trim();
			if (!line || line.startsWith('#')) continue;
			const parts = line.split(/\s+/);
			const marker = parts[0].startsWith('@') ? parts.shift() : undefined;
			const [hosts, type, base64] = parts;
			if (!base64 || marker === '@cert-authority' || !matchesHost(hosts, host, port)) continue;
			keys.push({ type, key: Buffer.from(base64, 'base64'), revoked: marker === '@revoked' });
		}
	}
	return keys;
}

const ED25519 = ((): boolean => {
	try {
		sign(null, Buffer.from('x'), generateKeyPairSync('ed25519').privateKey);
		return true;
	} catch {
		return false;
	}
})();
const HOST_KEY_ALGORITHMS: ServerHostKeyAlgorithm[] = [...(ED25519 ? (['ssh-ed25519'] as const) : []), 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'];

/** Like OpenSSH: the key types known_hosts has for the host come first, so a known key is the one offered. */
function hostKeyOrder(known: KnownKey[]): ServerHostKeyAlgorithm[] | undefined {
	const wanted = new Set(known.filter(k => !k.revoked).flatMap(k => (k.type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [k.type])));
	if (!wanted.size) return undefined;
	return [...HOST_KEY_ALGORITHMS.filter(a => wanted.has(a)), ...HOST_KEY_ALGORITHMS.filter(a => !wanted.has(a))];
}

type Verdict = { ok: true; note: string } | { ok: false; error: HostKeyError };

function verifyHostKey(key: Buffer, o: SshLogin, known: KnownKey[]): Verdict {
	const fingerprint = fingerprintOf(key);
	const keyType = keyTypeOf(key);
	const where = `${o.host}:${o.port}`;
	if (known.some(k => k.revoked && k.key.equals(key))) return { ok: false, error: new HostKeyError(`The SSH host key of ${where} (${fingerprint}) is marked as revoked in known_hosts`) };
	if (known.some(k => !k.revoked && k.key.equals(key))) return { ok: true, note: `${keyType} ${fingerprint}, found in known_hosts` };
	// known_hosts knows another key of the same type: someone may be in between. Never offered for trust.
	if (known.some(k => !k.revoked && k.type === keyType))
		return {
			ok: false,
			error: new HostKeyError(`The SSH host key of ${where} does not match the one in known_hosts. It is now ${keyType} ${fingerprint}. If the server was set up again, remove the old key with ssh-keygen -R and connect once with ssh`),
		};
	const trusted = o.trusted && o.trusted.host === o.host && o.trusted.port === o.port ? o.trusted : undefined;
	if (trusted?.fingerprint === fingerprint) return { ok: true, note: `${keyType} ${fingerprint}, trusted for this connection` };
	const question: HostKeyQuestion = { host: o.host, port: o.port, fingerprint, keyType, changed: !!trusted };
	return trusted
		? { ok: false, error: new HostKeyError(`The SSH host key of ${where} changed. It was ${trusted.fingerprint}, it is now ${fingerprint}`, question) }
		: { ok: false, error: new HostKeyError(`The SSH host key of ${where} is not known yet (${keyType} ${fingerprint}). Trust it to connect`, question) };
}

// ---- connecting ----

/** ssh2's errors, as a user can act on them. */
function friendly(err: Error & { level?: string; code?: string }, o: SshLogin): Error {
	const where = `${o.host}:${o.port}`;
	if (err.level === 'client-authentication' || /authentication methods failed/i.test(err.message)) {
		const what = o.auth === 'password' ? 'the password' : o.auth === 'key' ? 'the key' : 'the keys in your SSH agent';
		return new Error(`The SSH host ${where} refused the login of ${o.user}. Check the user and ${what}`);
	}
	if (err.code === 'ECONNREFUSED') return new Error(`The SSH host ${where} refused the connection. Is sshd running on that port?`);
	if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return new Error(`SSH host not found: ${o.host}`);
	if (err.level === 'client-timeout' || err.code === 'ETIMEDOUT' || /timed out/i.test(err.message)) return new Error(`The SSH host ${where} did not answer in time`);
	return new Error(`SSH ${where}: ${err.message}`);
}

async function authOf(o: SshLogin): Promise<Partial<ConnectConfig>> {
	if (o.auth === 'password') return { password: o.password ?? '', tryKeyboard: true };
	if (o.auth === 'agent') {
		// Windows: the OpenSSH agent service listens on a named pipe without setting SSH_AUTH_SOCK.
		const agent = process.env.SSH_AUTH_SOCK || (isWindows ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
		if (!agent) throw new Error('No SSH agent found: SSH_AUTH_SOCK is not set. Start ssh-agent or choose a key file');
		return { agent };
	}
	if (!o.keyPath) throw new Error('Choose the SSH key file');
	const privateKey = await readSecretFile(o.keyPath, 'SSH key');
	const parsed = ssh2.utils.parseKey(privateKey, o.passphrase || undefined);
	if (parsed instanceof Error) {
		if (!o.passphrase && /passphrase|encrypted/i.test(parsed.message)) throw new Error('The SSH key is protected by a passphrase. Enter its passphrase');
		if (o.passphrase && /passphrase|decrypt|bad/i.test(parsed.message)) throw new Error('The SSH key could not be unlocked. Check its passphrase');
		throw new Error(`The file ${o.keyPath} is not a private SSH key that tystie can read (${parsed.message})`);
	}
	return { privateKey, ...(o.passphrase ? { passphrase: o.passphrase } : {}) };
}

function connectOnce(o: SshLogin, known: KnownKey[], auth: Partial<ConnectConfig>, signal?: AbortSignal): Promise<{ client: Client; note: string }> {
	return new Promise((resolve, reject) => {
		const client = new ssh2.Client();
		let verdict: Verdict | undefined;
		let settled = false;
		const finish = (err: Error | null): void => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener('abort', onAbort);
			if (!err) return resolve({ client, note: verdict?.ok ? verdict.note : '' });
			client.end();
			reject(err);
		};
		const onAbort = (): void => finish(new Error('Connecting was cancelled'));
		if (signal?.aborted) return onAbort();
		signal?.addEventListener('abort', onAbort, { once: true });
		client.on('ready', () => finish(null));
		client.on('error', (err: Error & { level?: string; code?: string }) => finish(verdict && !verdict.ok ? verdict.error : friendly(err, o)));
		client.on('close', () => finish(verdict && !verdict.ok ? verdict.error : new Error(`The SSH host ${o.host}:${o.port} closed the connection`)));
		// Servers that ask for the password as a keyboard-interactive prompt.
		client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, answer) => answer(prompts.map(() => o.password ?? '')));
		const order = hostKeyOrder(known);
		try {
			client.connect({
				host: o.dial?.host ?? o.host,
				port: o.dial?.port ?? o.port,
				username: o.user,
				readyTimeout: READY_TIMEOUT_MS,
				keepaliveInterval: 15_000,
				keepaliveCountMax: 4,
				...(order ? { algorithms: { serverHostKey: order } } : {}),
				hostVerifier: (key: Buffer): boolean => {
					verdict = verifyHostKey(key, o, known);
					return verdict.ok;
				},
				...auth,
			});
		} catch (err) {
			finish(err as Error);
		}
	});
}

function listen(server: net.Server, port: number | undefined): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once('error', (err: NodeJS.ErrnoException) => reject(err.code === 'EADDRINUSE' ? new Error(`Local port ${port} is already in use. Choose another one or leave it empty`) : err));
		server.listen(port ?? 0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
	});
}

/**
 * One SSH connection with the same checks as a tunnel (known_hosts, the trusted key, key file or agent),
 * e.g. for SFTP. `note` says how the host key was accepted.
 */
export async function sshConnect(o: SshLogin, signal?: AbortSignal): Promise<{ client: Client; note: string }> {
	const known = await knownKeys(o.host, o.port);
	return connectOnce(o, known, await authOf(o), signal);
}

/**
 * Opens the SSH connection and the local port. If the SSH connection breaks later it is opened again
 * (same checks, same local port), so the database driver can simply reconnect.
 */
export async function sshTunnel(o: SshTunnelOptions, signal?: AbortSignal, events: TunnelEvents = {}, verified?: (note: string) => void): Promise<Tunnel> {
	const known = await knownKeys(o.host, o.port);
	const auth = await authOf(o);
	const first = await connectOnce(o, known, auth, signal);
	verified?.(first.note);
	let client: Client | null = first.client;
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;
	let lastError: string | undefined;
	const sockets = new Set<net.Socket>();
	const target = `${o.target.host}:${o.target.port}`;

	const server = net.createServer(socket => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
		socket.on('error', () => undefined);
		// While the SSH connection is being opened again the driver gets a closed socket and retries.
		if (!client) return void socket.destroy();
		client.forwardOut('127.0.0.1', socket.remotePort ?? 0, o.target.host, o.target.port, (err, stream) => {
			if (err) {
				lastError = `The SSH host could not open a connection to ${target}: ${err.message}. Host and port of the connection are used as the jump host sees them`;
				events.forwardFailed?.(lastError);
				return void socket.destroy();
			}
			lastError = undefined;
			stream.on('error', () => socket.destroy());
			stream.on('close', () => socket.destroy());
			socket.on('close', () => stream.destroy());
			socket.pipe(stream).pipe(socket);
		});
	});

	let port: number;
	try {
		port = await listen(server, o.localPort);
	} catch (err) {
		first.client.end();
		throw err;
	}

	const watch = (c: Client): void => {
		c.on('error', () => undefined);
		c.on('close', () => {
			if (stopped || c !== client) return;
			client = null;
			events.lost?.('the SSH connection closed');
			restart(0);
		});
	};
	const restart = (attempt: number): void => {
		timer = setTimeout(
			() => {
				if (stopped) return;
				connectOnce(o, known, auth).then(
					next => {
						if (stopped) return void next.client.end();
						client = next.client;
						watch(next.client);
						events.restored?.();
					},
					(err: Error) => {
						if (stopped) return;
						// A different host key now: never connect to it without asking.
						if (err instanceof HostKeyError) return void events.failed?.(err.message);
						restart(attempt + 1);
					},
				);
			},
			RESTART_DELAYS_MS[Math.min(attempt, RESTART_DELAYS_MS.length - 1)],
		);
	};
	watch(first.client);

	return {
		port,
		lastError: () => lastError,
		stop: () => {
			stopped = true;
			clearTimeout(timer);
			server.close();
			for (const socket of sockets) socket.destroy();
			client?.end();
			client = null;
		},
	};
}
