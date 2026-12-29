import net from 'node:net';
import tls from 'node:tls';

/**
 * A SOCKS5 or HTTP (CONNECT) proxy in front of a connection. tystie listens on a local port, and every
 * connection to it becomes a tunnel through the proxy to the database. The database's host name is
 * sent to the proxy as it is (SOCKS5 with a domain address, CONNECT with host:port), so the proxy
 * resolves it: names of a private network work, and the local DNS never sees them.
 */

const HANDSHAKE_TIMEOUT_MS = 15_000;
const HEADER_MAX = 16 * 1024;

export interface RelayOptions {
	kind: 'socks5' | 'http';
	host: string;
	port: number;
	user?: string;
	password?: string;
	/** HTTP only: TLS to the proxy itself. */
	tls?: boolean;
	/** The database as the proxy sees it. */
	target: { host: string; port: number };
	localPort?: number;
}

export interface RelayEvents {
	/** The proxy could not open a tunnel for a new connection. */
	forwardFailed?: (reason: string) => void;
}

export interface Relay {
	port: number;
	stop: () => void;
	lastError: () => string | undefined;
}

const label = (o: RelayOptions): string => `${o.kind === 'socks5' ? 'SOCKS5' : o.tls ? 'HTTPS' : 'HTTP'} proxy ${o.host}:${o.port}`;
const authority = (host: string, port: number): string => `${net.isIPv6(host) ? `[${host}]` : host}:${port}`;

/** Bytes from a socket in the sizes a handshake needs; `release` hands back what came after it. */
function reader(socket: net.Socket) {
	let buffer = Buffer.alloc(0);
	let failure: Error | null = null;
	let wake: (() => void) | null = null;
	const onData = (chunk: Buffer): void => {
		buffer = Buffer.concat([buffer, chunk]);
		wake?.();
	};
	const onClose = (): void => {
		failure ??= new Error('closed the connection during the handshake');
		wake?.();
	};
	const onError = (err: Error): void => {
		failure ??= err;
		wake?.();
	};
	socket.on('data', onData);
	socket.on('close', onClose);
	socket.on('error', onError);
	const until = async (ready: () => number): Promise<Buffer> => {
		for (;;) {
			const n = ready();
			if (n >= 0) {
				const part = buffer.subarray(0, n);
				buffer = buffer.subarray(n);
				return part;
			}
			if (failure) throw failure;
			await new Promise<void>(r => (wake = r));
			wake = null;
		}
	};
	return {
		read: (n: number): Promise<Buffer> => until(() => (buffer.length >= n ? n : -1)),
		/** Up to and including `separator`. */
		readUntil: (separator: string, max: number): Promise<Buffer> =>
			until(() => {
				const at = buffer.indexOf(separator);
				if (at >= 0) return at + separator.length;
				if (buffer.length > max) {
					failure ??= new Error('answered with a header that is too long');
					return -1;
				}
				return -1;
			}),
		release: (): Buffer => {
			socket.off('data', onData);
			socket.off('close', onClose);
			socket.off('error', onError);
			socket.pause();
			return buffer;
		},
	};
}

/** Connection errors of the proxy itself, as a user can act on them. */
function friendly(err: NodeJS.ErrnoException, o: RelayOptions): Error {
	const where = label(o);
	if (err.code === 'ECONNREFUSED') return new Error(`The ${where} refused the connection. Is the proxy running on that port?`);
	if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') return new Error(`Proxy host not found: ${o.host}`);
	if (err.code === 'ETIMEDOUT' || /timed out/i.test(err.message)) return new Error(`The ${where} did not answer in time`);
	// Node appends advice about its own command line options after a semicolon: not for tystie's users.
	if (/certificate|self[- ]signed|SSL|TLS|EPROTO/i.test(`${err.code ?? ''} ${err.message}`)) return new Error(`TLS to the ${where} failed: ${err.message.split(';')[0]}`);
	return new Error(`${where}: ${err.message}`);
}

const SOCKS_REPLIES: Record<number, string> = {
	1: 'a general failure',
	2: 'that its rules do not allow this connection',
	3: 'that the network is unreachable',
	4: 'that the host is unreachable',
	5: 'that the connection was refused',
	6: 'that the connection timed out',
	7: 'that it does not support CONNECT',
	8: 'that it does not support this address type',
};

async function socksHandshake(socket: net.Socket, o: RelayOptions): Promise<Buffer> {
	const r = reader(socket);
	const where = label(o);
	const withLogin = !!o.user;
	socket.write(Buffer.from(withLogin ? [5, 2, 0, 2] : [5, 1, 0]));
	const [version, method] = await r.read(2);
	if (version !== 5) throw new Error(`${o.host}:${o.port} is not a SOCKS5 proxy`);
	if (method === 0xff) throw new Error(withLogin ? `The ${where} accepts none of the offered logins` : `The ${where} wants a login. Enter user and password`);
	if (method === 2) {
		if (!withLogin) throw new Error(`The ${where} wants a login. Enter user and password`);
		const user = Buffer.from(o.user ?? '', 'utf8');
		const password = Buffer.from(o.password ?? '', 'utf8');
		if (user.length > 255 || password.length > 255) throw new Error('SOCKS5 user and password can have at most 255 bytes each');
		socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([password.length]), password]));
		const [, status] = await r.read(2);
		if (status !== 0) throw new Error(`The ${where} refused the login of ${o.user}. Check user and password`);
	} else if (method !== 0) throw new Error(`The ${where} asked for a login method tystie does not know (${method})`);

	const { host, port } = o.target;
	const family = net.isIP(host);
	const name = Buffer.from(host, 'utf8');
	if (!family && name.length > 255) throw new Error('The database host name is too long for SOCKS5');
	const address = family === 4 ? Buffer.from([1, ...host.split('.').map(Number)]) : family === 6 ? Buffer.concat([Buffer.from([4]), ipv6Bytes(host)]) : Buffer.concat([Buffer.from([3, name.length]), name]);
	const portBytes = Buffer.alloc(2);
	portBytes.writeUInt16BE(port);
	socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address, portBytes]));
	const [, reply, , type] = await r.read(4);
	// The bound address that follows, then the port.
	const length = type === 1 ? 4 : type === 4 ? 16 : (await r.read(1))[0];
	await r.read(length + 2);
	if (reply !== 0) throw new Error(`The ${where} could not reach ${authority(host, port)}: it reports ${SOCKS_REPLIES[reply] ?? `error ${reply}`}`);
	return r.release();
}

function ipv6Bytes(address: string): Buffer {
	const [head, tail = ''] = address.split('::');
	const parts = (s: string): string[] => (s ? s.split(':') : []);
	const left = parts(head);
	const right = parts(tail);
	const groups = address.includes('::') ? [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right] : left;
	const out = Buffer.alloc(16);
	groups.forEach((g, i) => out.writeUInt16BE(parseInt(g, 16) || 0, i * 2));
	return out;
}

async function connectHandshake(socket: net.Socket, o: RelayOptions): Promise<Buffer> {
	const r = reader(socket);
	const where = label(o);
	const target = authority(o.target.host, o.target.port);
	const login = o.user ? `Proxy-Authorization: Basic ${Buffer.from(`${o.user}:${o.password ?? ''}`, 'utf8').toString('base64')}\r\n` : '';
	socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${login}\r\n`);
	const head = (await r.readUntil('\r\n\r\n', HEADER_MAX)).toString('latin1');
	const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? NaN);
	if (Number.isNaN(status)) throw new Error(`${o.host}:${o.port} did not answer like an HTTP proxy`);
	if (status === 407) throw new Error(o.user ? `The ${where} refused the login of ${o.user}. Check user and password` : `The ${where} wants a login. Enter user and password`);
	if (status === 403) throw new Error(`The ${where} does not allow a tunnel to ${target}. Many proxies only allow CONNECT to port 443`);
	if (status === 502 || status === 503 || status === 504) throw new Error(`The ${where} could not reach ${target} (HTTP ${status})`);
	if (status < 200 || status > 299) throw new Error(`The ${where} answered CONNECT with HTTP ${status}`);
	return r.release();
}

/** One tunnel through the proxy to the target; resolves with a socket that speaks to the database. */
export function openThrough(o: RelayOptions): Promise<net.Socket> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const secure = o.kind === 'http' && o.tls;
		const socket: net.Socket = secure ? tls.connect({ host: o.host, port: o.port, ...(net.isIP(o.host) ? {} : { servername: o.host }) }) : net.connect({ host: o.host, port: o.port });
		const finish = (err: Error | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.off('error', onError);
			if (err) {
				socket.destroy();
				reject(err);
			}
		};
		const onError = (err: NodeJS.ErrnoException): void => finish(friendly(err, o));
		const timer = setTimeout(() => finish(new Error(`The ${label(o)} did not answer in time`)), HANDSHAKE_TIMEOUT_MS);
		socket.on('error', onError);
		socket.once(secure ? 'secureConnect' : 'connect', () => {
			(o.kind === 'socks5' ? socksHandshake(socket, o) : connectHandshake(socket, o)).then(
				rest => {
					if (settled) return;
					finish(null);
					if (rest.length) socket.unshift(rest);
					resolve(socket);
				},
				(err: Error) => finish(err.message.startsWith('The ') || err.message.includes(o.host) ? err : new Error(`The ${label(o)} ${err.message}`)),
			);
		});
	});
}

function listen(server: net.Server, port: number | undefined): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once('error', (err: NodeJS.ErrnoException) => reject(err.code === 'EADDRINUSE' ? new Error(`Local port ${port} is already in use. Choose another one or leave it empty`) : err));
		server.listen(port ?? 0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
	});
}

/**
 * Checks proxy, login and the way to the database once, then listens on the local port. Every connection
 * there gets its own tunnel, so a broken one only affects itself.
 */
export async function relay(o: RelayOptions, events: RelayEvents = {}): Promise<Relay> {
	(await openThrough(o)).destroy();
	let lastError: string | undefined;
	const sockets = new Set<net.Socket>();
	const server = net.createServer(local => {
		sockets.add(local);
		local.pause();
		local.on('error', () => undefined);
		local.on('close', () => sockets.delete(local));
		openThrough(o).then(
			remote => {
				lastError = undefined;
				if (local.destroyed) return void remote.destroy();
				sockets.add(remote);
				remote.on('error', () => local.destroy());
				remote.on('close', () => {
					sockets.delete(remote);
					local.destroy();
				});
				local.on('close', () => remote.destroy());
				local.pipe(remote).pipe(local);
				local.resume();
				remote.resume();
			},
			(err: Error) => {
				lastError = err.message;
				events.forwardFailed?.(err.message);
				local.destroy();
			},
		);
	});
	const port = await listen(server, o.localPort);
	return {
		port,
		lastError: () => lastError,
		stop: () => {
			server.close();
			for (const socket of sockets) socket.destroy();
		},
	};
}
