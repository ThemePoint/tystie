import type { Readable } from 'node:stream';
import { guessType, STORAGE_DELIMITER, type StorageListing, type StorageObject } from '../../shared/objectStorage';
import { present, type ObjectStore } from './store';

/**
 * File servers (SFTP, FTP, WebDAV) in the bucket browser. They have real folders instead of keys:
 * the connection's start folder is the one "bucket", and a key is the path below it. Each protocol
 * only implements the few calls below, on absolute paths.
 */

export interface FileEntry {
	name: string;
	directory: boolean;
	size: number;
	modified: Date | null;
	/** e.g. `rwxr-xr-x`, when the server says. */
	permissions?: string;
	/** User and group (names or ids), when the server says. */
	owner?: string;
	created?: Date | null;
	etag?: string;
	contentType?: string;
}

export interface FileServer {
	/** Shown as the server version, e.g. "SFTP · host". */
	label: string;
	/** The start folder as an absolute path (the home folder when none is set). */
	root(): Promise<string>;
	/** The entries of a folder, without `.` and `..`. */
	list(path: string): Promise<FileEntry[]>;
	stat(path: string): Promise<FileEntry>;
	/** The first `bytes` (all when null). */
	read(path: string, bytes: number | null): Promise<Buffer>;
	stream(path: string): Promise<Readable>;
	/** Writes a file. The folder exists already. */
	write(path: string, body: Readable | Buffer, size: number): Promise<void>;
	/** Creates one folder. Its parent exists already. An existing folder is no error. */
	mkdir(path: string): Promise<void>;
	removeFile(path: string): Promise<void>;
	/** Removes a folder with everything in it. */
	removeTree(path: string): Promise<void>;
	/** e.g. `sftp://user@host:22`, put before the absolute path. */
	uriBase: string;
	close(): void;
}

/** `/a/b` + `c/d` → `/a/b/c/d`. Keys never climb above the start folder. */
export function joinPath(root: string, key: string): string {
	const parts = key.split(STORAGE_DELIMITER).filter(p => p && p !== '.' && p !== '..');
	const base = root.endsWith('/') ? root.slice(0, -1) : root;
	return parts.length ? `${base}/${parts.join('/')}` : base || '/';
}

/** 0o755 → `rwxr-xr-x`. */
export function permissionsOf(mode: number): string {
	const bits = 'rwxrwxrwx';
	return [...bits].map((c, i) => (mode & (1 << (8 - i)) ? c : '-')).join('');
}

const byName = (a: FileEntry, b: FileEntry): number => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

export function fileServerStore(server: FileServer): ObjectStore {
	let rootPath: Promise<string> | null = null;
	const root = (): Promise<string> =>
		(rootPath ??= server.root().catch(err => {
			rootPath = null;
			throw err;
		}));

	/** Every file and folder below `dir` (a key ending in `/` or empty), folders as `name/`. */
	async function walk(dir: string, out: StorageObject[]): Promise<void> {
		for (const entry of (await server.list(joinPath(await root(), dir))).sort(byName)) {
			const key = dir + entry.name + (entry.directory ? STORAGE_DELIMITER : '');
			out.push({ key, size: entry.directory ? 0 : entry.size, modified: entry.modified?.toISOString() ?? null });
			if (entry.directory) await walk(key, out);
		}
	}

	/** Creates the folders of a key that do not exist yet, from the start folder down. */
	async function ensureFolders(key: string): Promise<void> {
		const parts = key.split(STORAGE_DELIMITER).filter(Boolean);
		const base = await root();
		let path = '';
		for (const part of parts) {
			path += part + STORAGE_DELIMITER;
			await server.mkdir(joinPath(base, path));
		}
	}

	return {
		label: server.label,
		// The bucket is the start folder.
		uriOf: (bucket: string, key: string) => `${server.uriBase}${encodeURI(joinPath(bucket, key))}`,
		buckets: async () => [await root()],
		async list(_bucket: string, prefix: string, token: string | null, limit: number, recursive?: boolean): Promise<StorageListing> {
			const at = prefix.lastIndexOf(STORAGE_DELIMITER) + 1;
			const dir = prefix.slice(0, at);
			if (recursive) {
				const objects: StorageObject[] = [];
				await walk(dir, objects);
				return { folders: [], objects, next: null };
			}
			// What follows the folder is a search: names that start with it, in any case.
			const start = prefix.slice(at).toLowerCase();
			const entries = (await server.list(joinPath(await root(), dir))).filter(e => e.name.toLowerCase().startsWith(start)).sort(byName);
			const folders = entries.filter(e => e.directory);
			const files = entries.filter(e => !e.directory);
			// Folders all come on the first page, the files in pages after them.
			const offset = Number(token) || 0;
			const page = files.slice(offset, offset + limit);
			return {
				folders: offset ? [] : folders.map(f => dir + f.name + STORAGE_DELIMITER),
				objects: page.map(f => ({ key: dir + f.name, size: f.size, modified: f.modified?.toISOString() ?? null, ...(f.etag ? { etag: f.etag } : {}) })),
				next: offset + limit < files.length ? String(offset + limit) : null,
			};
		},
		async details(_bucket: string, key: string) {
			const entry = await server.stat(joinPath(await root(), key));
			return {
				key,
				size: entry.size,
				modified: entry.modified?.toISOString() ?? null,
				...(entry.etag ? { etag: entry.etag } : {}),
				// SFTP and FTP know no types (WebDAV may): then the name tells, when it can.
				...(entry.contentType ? { contentType: entry.contentType } : guessType(key) !== 'application/octet-stream' ? { contentType: guessType(key) } : {}),
				metadata: {},
				properties: present({ permissions: entry.permissions, owner: entry.owner, created: entry.created?.toISOString() }),
			};
		},
		read: async (_bucket: string, key: string, bytes: number | null) => server.read(joinPath(await root(), key), bytes),
		stream: async (_bucket: string, key: string) => server.stream(joinPath(await root(), key)),
		async put(_bucket: string, key: string, body: Readable | Buffer, size: number) {
			// A key ending in `/` is a new folder (the bucket browser's "New folder").
			if (key.endsWith(STORAGE_DELIMITER)) return ensureFolders(key);
			await ensureFolders(key.slice(0, key.lastIndexOf(STORAGE_DELIMITER) + 1));
			await server.write(joinPath(await root(), key), body, size);
		},
		async remove(_bucket: string, keys: string[]) {
			const base = await root();
			// A folder goes as a whole: what lies inside it is not deleted on its own first.
			const folders = keys.filter(k => k.endsWith(STORAGE_DELIMITER));
			const outermost = folders.filter(f => !folders.some(o => o !== f && f.startsWith(o)));
			const inside = (key: string): boolean => outermost.some(f => key !== f && key.startsWith(f));
			for (const key of keys) if (!key.endsWith(STORAGE_DELIMITER) && !inside(key)) await server.removeFile(joinPath(base, key));
			for (const folder of outermost) {
				// The start folder itself is never removed.
				if (joinPath(base, folder) === joinPath(base, '')) throw new Error('The start folder cannot be deleted');
				await server.removeTree(joinPath(base, folder));
			}
		},
		link: async () => {
			throw new Error('File servers have no shareable links');
		},
		close: () => server.close(),
	};
}
