import { XMLParser } from 'fast-xml-parser';
import http from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import type { Connection } from '../../shared/ipc';
import { friendlyHttpError, wantsTls } from '../drivers/httpApi';
import { nodeTls, tlsOf } from '../drivers/tls';
import type { Endpoint } from '../drivers/types';
import type { FileEntry, FileServer } from './fileServer';

/**
 * WebDAV (Nextcloud, ownCloud, Apache, nginx, Hetzner Storage Box, …) over HTTP(S) with Basic auth.
 * The database field is the path of the WebDAV root on the server (Nextcloud:
 * /remote.php/dav/files/<user>). HTTPS when the SSL/TLS tab or port 443 say so.
 */

const PROPFIND = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/><d:getcontenttype/><d:creationdate/></d:prop></d:propfind>`;

const parser = new XMLParser({ removeNSPrefix: true, ignoreAttributes: true, parseTagValue: false, isArray: name => name === 'response' || name === 'propstat' });

type Prop = { resourcetype?: { collection?: unknown } | string; getcontentlength?: string; getlastmodified?: string; getetag?: string; getcontenttype?: string; creationdate?: string };
type Response = { href?: string; propstat?: { prop?: Prop; status?: string }[] };

/** `/a b/` → `/a%20b/`, segment by segment. */
const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');
const decodeHref = (href: string): string => {
	const path = /^https?:\/\//i.test(href) ? new URL(href).pathname : href;
	try {
		return decodeURIComponent(path);
	} catch {
		return path;
	}
};
const trimSlash = (path: string): string => (path.length > 1 ? path.replace(/\/+$/, '') : path);

function statusError(status: number, path: string): Error {
	if (status === 401) return new Error('The WebDAV server refused the login. Check user and password');
	if (status === 403) return new Error(`The server does not allow this for ${path}`);
	if (status === 404) return new Error(`${path} does not exist. Check the path of the WebDAV root`);
	if (status === 405) return new Error(`The server does not allow this method for ${path}. Is this a WebDAV address?`);
	if (status === 507) return new Error('The server has no space left');
	return new Error(`${path}: the server answered ${status}`);
}

export function openWebdav(connection: Connection, endpoint: Endpoint): FileServer {
	const host = (endpoint.host ?? connection.host ?? '').trim();
	const port = endpoint.port ?? connection.port ?? 443;
	if (!host) throw new Error('Enter the host of the WebDAV server');
	const tls = wantsTls(endpoint, host, port, /^$/);
	const own = tlsOf(endpoint);
	const agent = tls ? new https.Agent({ keepAlive: true, ...(own ? nodeTls(own, endpoint.servername) : {}) }) : new http.Agent({ keepAlive: true });
	const origin = `${tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}${(tls && port === 443) || (!tls && port === 80) ? '' : `:${port}`}`;
	const user = connection.auth === 'none' ? '' : (endpoint.user ?? connection.user ?? '');
	const authorization = user || endpoint.password ? `Basic ${Buffer.from(`${user}:${endpoint.password ?? ''}`).toString('base64')}` : undefined;
	const base = trimSlash(`/${(connection.database ?? '').trim().replace(/^\/+/, '')}`);

	/** One request; the response comes back unread, so downloads can stream. */
	function send(method: string, path: string, options: { headers?: Record<string, string>; body?: Buffer | Readable; length?: number } = {}): Promise<http.IncomingMessage> {
		const url = new URL(encodePath(path), origin);
		const lib = tls ? https : http;
		return new Promise((resolve, reject) => {
			const req = lib.request(
				url,
				{
					method,
					agent,
					timeout: 60_000,
					headers: {
						...(authorization ? { authorization } : {}),
						...(options.length !== undefined ? { 'content-length': String(options.length) } : {}),
						...options.headers,
					},
				},
				resolve,
			);
			req.on('timeout', () => req.destroy(new Error('The server did not answer in time')));
			req.on('error', err => reject(friendlyHttpError(err as NodeJS.ErrnoException, tls)));
			if (options.body && !Buffer.isBuffer(options.body)) {
				options.body.on('error', err => req.destroy(err));
				options.body.pipe(req);
			} else req.end(options.body);
		});
	}
	const drain = (res: http.IncomingMessage): Promise<string> =>
		new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			res.on('data', (c: Buffer) => chunks.push(c));
			res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
			res.on('error', reject);
		});
	/** Sends, reads the body, and fails on anything but `ok`. */
	async function expect(method: string, path: string, ok: number[], options?: Parameters<typeof send>[2]): Promise<{ status: number; text: string; res: http.IncomingMessage }> {
		const res = await send(method, path, options);
		const text = await drain(res);
		// A folder named without its trailing slash: some servers (Apache) redirect to it. Followed once,
		// on the same server, when the body can be sent again.
		const location = res.headers.location;
		if ([301, 302, 307, 308].includes(res.statusCode ?? 0) && location && !(options?.body && !Buffer.isBuffer(options.body)) && !path.endsWith('/')) {
			const target = new URL(location, origin);
			if (target.origin === origin && decodeHref(target.pathname) === `${path}/`) return expect(method, `${path}/`, ok, options);
		}
		if (!ok.includes(res.statusCode ?? 0)) throw statusError(res.statusCode ?? 0, path);
		return { status: res.statusCode ?? 0, text, res };
	}

	async function propfind(path: string, depth: 0 | 1): Promise<{ path: string; entry: FileEntry }[]> {
		const { text } = await expect('PROPFIND', path, [207], { headers: { depth: String(depth), 'content-type': 'application/xml; charset=utf-8' }, body: Buffer.from(PROPFIND), length: Buffer.byteLength(PROPFIND) });
		const doc = parser.parse(text) as { multistatus?: { response?: Response[] } };
		return (doc.multistatus?.response ?? []).flatMap(r => {
			const prop = r.propstat?.find(p => /\s200\s/.test(` ${p.status ?? ''} `))?.prop ?? r.propstat?.[0]?.prop;
			if (!r.href || !prop) return [];
			const full = trimSlash(decodeHref(r.href));
			const type = prop.resourcetype;
			return [
				{
					path: full,
					entry: {
						name: full.slice(full.lastIndexOf('/') + 1),
						directory: typeof type === 'object' && type !== null && 'collection' in type,
						size: Number(prop.getcontentlength ?? 0) || 0,
						modified: prop.getlastmodified ? new Date(prop.getlastmodified) : null,
						...(prop.getetag ? { etag: prop.getetag.replace(/^W\//, '').replace(/"/g, '') } : {}),
						...(prop.getcontenttype ? { contentType: prop.getcontenttype } : {}),
						...(prop.creationdate && !Number.isNaN(Date.parse(prop.creationdate)) ? { created: new Date(prop.creationdate) } : {}),
					},
				},
			];
		});
	}

	async function stat(path: string): Promise<FileEntry> {
		const [hit] = await propfind(path, 0);
		if (!hit) throw new Error(`${path} does not exist`);
		return hit.entry;
	}

	return {
		label: `WebDAV · ${host}`,
		uriBase: origin,
		async root() {
			// Proves the login and that the path is a WebDAV folder.
			const [self] = await propfind(base, 0);
			if (self && !self.entry.directory) throw new Error(`${base} is a file, not a WebDAV folder`);
			return base;
		},
		async list(path: string) {
			const self = trimSlash(path);
			return (await propfind(path.endsWith('/') ? path : `${path}/`, 1)).filter(r => r.path !== self).map(r => r.entry);
		},
		stat,
		async read(path: string, bytes: number | null) {
			const res = await send('GET', path, { headers: bytes ? { range: `bytes=0-${bytes - 1}` } : {} });
			if (res.statusCode !== 200 && res.statusCode !== 206) {
				await drain(res);
				throw statusError(res.statusCode ?? 0, path);
			}
			const chunks: Buffer[] = [];
			let length = 0;
			for await (const chunk of res) {
				chunks.push(chunk as Buffer);
				length += (chunk as Buffer).length;
				// A server without ranges sends everything: stop reading after the first bytes.
				if (bytes && length >= bytes) break;
			}
			const all = Buffer.concat(chunks);
			return bytes ? all.subarray(0, bytes) : all;
		},
		async stream(path: string) {
			const res = await send('GET', path);
			if (res.statusCode !== 200) {
				await drain(res);
				throw statusError(res.statusCode ?? 0, path);
			}
			return res;
		},
		async write(path: string, body: Readable | Buffer, size: number) {
			await expect('PUT', path, [200, 201, 204], { body, length: size });
		},
		async mkdir(path: string) {
			// 405: there is something already. Only a folder is fine.
			// With the trailing slash: some servers (Apache) redirect a folder without it.
			const { status } = await expect('MKCOL', path.endsWith('/') ? path : `${path}/`, [201, 405]);
			if (status === 405 && !(await stat(path)).directory) throw new Error(`${path} is a file, not a folder`);
		},
		removeFile: async (path: string) => void (await expect('DELETE', path, [200, 204, 404])),
		// DELETE on a folder takes everything in it.
		removeTree: async (path: string) => void (await expect('DELETE', path.endsWith('/') ? path : `${path}/`, [200, 204, 404])),
		close: () => agent.destroy(),
	};
}
