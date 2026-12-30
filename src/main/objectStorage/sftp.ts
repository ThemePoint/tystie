import type { Client, SFTPWrapper, Stats } from 'ssh2';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Connection, SshAuthKind } from '../../shared/ipc';
import { sshConnect, type TrustedHostKey } from '../cloud/ssh';
import { param, type Endpoint } from '../drivers/types';
import { permissionsOf, type FileEntry, type FileServer } from './fileServer';

/**
 * SFTP over ssh2, with the same login and host key checks as the SSH tunnel (known_hosts, a key
 * trusted once for this connection, key file or agent). `sshAuth` picks the login. The password
 * field holds the password, or the key's passphrase.
 */

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

const call = <T>(run: (done: (err: Error | null | undefined, value?: T) => void) => void): Promise<T> => new Promise((resolve, reject) => run((err, value) => (err ? reject(err) : resolve(value as T))));

/** SFTP's status codes as a user can act on them. */
function friendly(err: Error & { code?: number }, path: string): Error {
	if (err.code === 2) return new Error(`${path} does not exist`);
	if (err.code === 3) return new Error(`The server does not allow this for ${path}`);
	return new Error(`${path}: ${err.message}`);
}

export async function openSftp(connection: Connection, endpoint: Endpoint, trusted: TrustedHostKey | undefined): Promise<FileServer> {
	const host = (connection.host ?? '').trim();
	const port = connection.port ?? 22;
	if (!host) throw new Error('Enter the host of the SFTP server');
	const auth = ((): SshAuthKind => {
		const kind = param(connection, 'sshAuth');
		return kind === 'key' || kind === 'agent' ? kind : 'password';
	})();
	const user = (endpoint.user ?? connection.user ?? '').trim();
	if (!user) throw new Error('Enter the user name for the SFTP server');
	const { client } = await sshConnect({
		host,
		port,
		user,
		auth,
		password: auth === 'password' ? (endpoint.password ?? '') : undefined,
		passphrase: auth === 'key' ? endpoint.password || undefined : undefined,
		keyPath: param(connection, 'keyPath'),
		trusted,
		// Through a tunnel: connect to its local end, check the key of the real host.
		...(endpoint.host && (endpoint.host !== host || endpoint.port !== port) ? { dial: { host: endpoint.host, port: endpoint.port ?? port } } : {}),
	});
	let sftp: SFTPWrapper;
	try {
		sftp = await call<SFTPWrapper>(done => (client as Client).sftp(done));
	} catch (err) {
		client.end();
		throw new Error(`The server ${host} has no SFTP subsystem: ${(err as Error).message}`);
	}

	const statOf = (path: string): Promise<Stats> => call<Stats>(done => sftp.stat(path, done)).catch(err => Promise.reject(friendly(err as Error, path)));
	const entryOf = (name: string, attrs: Stats): FileEntry => ({
		name,
		directory: (attrs.mode & S_IFMT) === S_IFDIR,
		size: Number(attrs.size ?? 0),
		modified: attrs.mtime ? new Date(attrs.mtime * 1000) : null,
		permissions: permissionsOf(attrs.mode),
		owner: `${attrs.uid}:${attrs.gid}`,
	});

	async function list(path: string): Promise<FileEntry[]> {
		const items = await call<{ filename: string; attrs: Stats }[]>(done => sftp.readdir(path, done)).catch(err => Promise.reject(friendly(err as Error, path)));
		const entries: FileEntry[] = [];
		for (const item of items) {
			if (item.filename === '.' || item.filename === '..') continue;
			let attrs = item.attrs;
			// A link to a folder is shown as the folder. A broken link stays a file.
			if ((attrs.mode & S_IFMT) === S_IFLNK) attrs = await statOf(`${path.replace(/\/$/, '')}/${item.filename}`).catch(() => attrs);
			entries.push(entryOf(item.filename, attrs));
		}
		return entries;
	}

	async function removeTree(path: string): Promise<void> {
		for (const entry of await list(path)) {
			const child = `${path}/${entry.name}`;
			if (entry.directory) await removeTree(child);
			else await call<void>(done => sftp.unlink(child, done));
		}
		await call<void>(done => sftp.rmdir(path, done)).catch(err => Promise.reject(friendly(err as Error, path)));
	}

	return {
		label: `SFTP · ${host}`,
		uriBase: `sftp://${encodeURIComponent(user)}@${host.includes(':') ? `[${host}]` : host}${port === 22 ? '' : `:${port}`}`,
		async root() {
			const start = connection.database?.trim();
			// Empty: the user's home folder, as the server resolves ".".
			return call<string>(done => sftp.realpath(start || '.', done)).catch(err => Promise.reject(friendly(err as Error, start || '~')));
		},
		list,
		async stat(path: string) {
			return entryOf(path.slice(path.lastIndexOf('/') + 1), await statOf(path));
		},
		async read(path: string, bytes: number | null) {
			const chunks: Buffer[] = [];
			const stream = sftp.createReadStream(path, bytes ? { start: 0, end: bytes - 1 } : {});
			for await (const chunk of stream) chunks.push(chunk as Buffer);
			return Buffer.concat(chunks);
		},
		stream: async (path: string) => sftp.createReadStream(path) as Readable,
		async write(path: string, body: Readable | Buffer) {
			if (Buffer.isBuffer(body)) return call<void>(done => sftp.writeFile(path, body, done));
			await pipeline(body, sftp.createWriteStream(path));
		},
		async mkdir(path: string) {
			const existing = await statOf(path).catch(() => null);
			if (existing && (existing.mode & S_IFMT) === S_IFDIR) return;
			if (existing) throw new Error(`${path} is a file, not a folder`);
			await call<void>(done => sftp.mkdir(path, done)).catch(err => Promise.reject(friendly(err as Error, path)));
		},
		removeFile: (path: string) => call<void>(done => sftp.unlink(path, done)).catch(err => Promise.reject(friendly(err as Error, path))),
		removeTree,
		close: () => client.end(),
	};
}
