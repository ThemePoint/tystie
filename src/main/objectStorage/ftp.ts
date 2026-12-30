import { Client, FileType, type FileInfo } from 'basic-ftp';
import { PassThrough, Writable, type Readable } from 'node:stream';
import type { Connection } from '../../shared/ipc';
import { CONNECT_TIMEOUT_MS, type Endpoint } from '../drivers/types';
import { nodeTls, tlsOf } from '../drivers/tls';
import { permissionsOf, type FileEntry, type FileServer } from './fileServer';

/**
 * FTP and FTPS over basic-ftp. TLS comes from the SSL/TLS tab: off is plain FTP, otherwise explicit
 * TLS (AUTH TLS), or implicit TLS on port 990. An FTP connection does one thing at a time, so the
 * calls wait for each other. A connection the server closed while idle is opened again.
 */

/** Runs one call after the other. */
function queue(): <T>(work: () => Promise<T>) => Promise<T> {
	let tail: Promise<unknown> = Promise.resolve();
	return <T>(work: () => Promise<T>): Promise<T> => {
		const run = tail.then(work, work);
		tail = run.catch(() => undefined);
		return run;
	};
}

const modeOf = (info: FileInfo): number | undefined => {
	const p = info.permissions;
	return p ? (p.user << 6) | (p.group << 3) | p.world : undefined;
};

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/**
 * The date of a Unix LIST line ("Dec 30 15:07" or "Dec 30 2025") when the server has no MLSD. Without
 * a year it is the last such day, so never in the future. Server time, read as UTC.
 */
export function listDate(raw: string | undefined, now: Date = new Date()): Date | null {
	const m = /^([a-z]{3})\s+(\d{1,2})\s+(?:(\d{1,2}):(\d{2})|(\d{4}))$/i.exec(raw?.trim() ?? '');
	const month = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
	if (!m || month < 0) return null;
	if (m[5]) return new Date(Date.UTC(Number(m[5]), month, Number(m[2])));
	const date = new Date(Date.UTC(now.getUTCFullYear(), month, Number(m[2]), Number(m[3]), Number(m[4])));
	if (date.getTime() > now.getTime() + 86_400_000) date.setUTCFullYear(date.getUTCFullYear() - 1);
	return date;
}

/** FTP replies as a user can act on them. */
function friendly(err: Error & { code?: number | string }, path?: string): Error {
	const where = path ? `${path}: ` : '';
	if (err.code === 530) return new Error('The FTP server refused the login. Check user and password');
	if (err.code === 550) return new Error(`${where}not found, or not allowed (${err.message.replace(/^550\s*/, '')})`);
	if (err.code === 'ECONNREFUSED') return new Error('Nothing answers on this host and port. Check them, and whether the server speaks FTP there');
	if (/wrong version number|EPROTO/i.test(err.message)) return new Error('The server does not speak TLS here. Choose the mode disable in the SSL/TLS tab, or the port for implicit TLS (990)');
	return new Error(`${where}${err.message}`);
}

export async function openFtp(connection: Connection, endpoint: Endpoint): Promise<FileServer> {
	const host = (endpoint.host ?? connection.host ?? '').trim();
	const port = endpoint.port ?? connection.port ?? 21;
	if (!host) throw new Error('Enter the host of the FTP server');
	const tls = tlsOf(endpoint);
	const secure: boolean | 'implicit' = !tls || tls.mode === 'disable' ? false : port === 990 ? 'implicit' : true;
	const anonymous = connection.auth === 'none';
	const user = anonymous ? 'anonymous' : (endpoint.user ?? connection.user ?? '').trim() || 'anonymous';
	const password = anonymous ? 'anonymous@' : (endpoint.password ?? '');

	async function connect(): Promise<Client> {
		const client = new Client(CONNECT_TIMEOUT_MS);
		try {
			await client.access({ host, port, user, password, secure, ...(tls && secure ? { secureOptions: nodeTls(tls, endpoint.servername ?? connection.host) } : {}) });
			return client;
		} catch (err) {
			client.close();
			throw friendly(err as Error);
		}
	}

	let client: Client = await connect();
	const serial = queue();
	/** Runs `work` on the connection, opening it again once when the server had closed it. */
	const withClient = <T>(work: (c: Client) => Promise<T>, path?: string): Promise<T> =>
		serial(async () => {
			if (client.closed) client = await connect();
			try {
				return await work(client);
			} catch (err) {
				if (!client.closed) throw friendly(err as Error, path);
				client = await connect();
				return work(client).catch(e => Promise.reject(friendly(e as Error, path)));
			}
		});

	const entryOf = (info: FileInfo): FileEntry => {
		const mode = modeOf(info);
		return {
			name: info.name,
			// FTP does not say where a link points: a link counts as a file.
			directory: info.type === FileType.Directory,
			size: info.size,
			modified: info.modifiedAt ?? listDate(info.rawModifiedAt),
			...(mode !== undefined ? { permissions: permissionsOf(mode) } : {}),
			...(info.user ? { owner: info.group ? `${info.user}:${info.group}` : info.user } : {}),
		};
	};

	const list = (path: string): Promise<FileEntry[]> => withClient(async c => (await c.list(path)).filter(i => i.name !== '.' && i.name !== '..').map(entryOf), path);

	return {
		label: `${secure ? 'FTPS' : 'FTP'} · ${host}`,
		uriBase: `${secure ? 'ftps' : 'ftp'}://${anonymous ? '' : `${encodeURIComponent(user)}@`}${host.includes(':') ? `[${host}]` : host}${port === 21 ? '' : `:${port}`}`,
		async root() {
			const start = connection.database?.trim();
			return withClient(async c => {
				if (!start) return c.pwd();
				await c.cd(start);
				return c.pwd();
			}, start);
		},
		list,
		async stat(path: string) {
			const name = path.slice(path.lastIndexOf('/') + 1);
			const parent = path.slice(0, path.lastIndexOf('/')) || '/';
			const entry = (await list(parent)).find(e => e.name === name);
			if (!entry) throw new Error(`${path} does not exist`);
			return entry;
		},
		async read(path: string, bytes: number | null) {
			const chunks: Buffer[] = [];
			let length = 0;
			if (!bytes) {
				await withClient(c => c.downloadTo(new Writable({ write: (chunk: Buffer, _e, done) => void (chunks.push(chunk), done()) }), path), path);
				return Buffer.concat(chunks);
			}
			// Only the start: FTP cannot stop a download in the middle and go on, so a connection of its own
			// reads it and is closed after the first bytes.
			const own = await connect();
			try {
				await own
					.downloadTo(
						new Writable({
							write(chunk: Buffer, _encoding: BufferEncoding, done: (err?: Error | null) => void) {
								chunks.push(chunk);
								length += chunk.length;
								done();
								if (length >= bytes) own.close();
							},
						}),
						path,
					)
					.catch(err => {
						if (length < bytes) throw friendly(err as Error, path);
					});
			} finally {
				own.close();
			}
			return Buffer.concat(chunks).subarray(0, bytes);
		},
		async stream(path: string) {
			const out = new PassThrough();
			// Holds the connection until the download is done.
			void withClient(c => c.downloadTo(out, path), path).catch(err => out.destroy(err as Error));
			return out as Readable;
		},
		async write(path: string, body: Readable | Buffer) {
			const source = Buffer.isBuffer(body) ? new PassThrough().end(body) : body;
			await withClient(c => c.uploadFrom(source as Readable, path), path);
		},
		async mkdir(path: string) {
			await withClient(async c => {
				const at = path.lastIndexOf('/');
				const parent = path.slice(0, at) || '/';
				const name = path.slice(at + 1);
				const existing = (await c.list(parent)).find(i => i.name === name);
				if (existing && existing.type !== FileType.File) return;
				if (existing) throw new Error(`${path} is a file, not a folder`);
				await c.send(`MKD ${path}`);
			}, path);
		},
		removeFile: async (path: string) => void (await withClient(c => c.remove(path), path)),
		async removeTree(path: string) {
			// removeDir changes the working folder; the next call uses absolute paths anyway.
			await withClient(c => c.removeDir(path), path);
		},
		close: () => client.close(),
	};
}
