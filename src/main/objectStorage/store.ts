import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
	baseName,
	guessType,
	isImage,
	isTextLike,
	PREVIEW_BYTES,
	PREVIEW_IMAGE_BYTES,
	MEDIA_VIEW_BYTES,
	TEXT_VIEW_BYTES,
	STORAGE_DELIMITER,
	STORAGE_PAGE,
	type StorageDetails,
	type StorageListing,
	type StorageObject,
	type StorageProp,
	type StoragePreview,
	type StorageRequest,
	type StorageResponse,
} from '../../shared/objectStorage';

/**
 * What every object store (S3 and compatible, GCS, Azure Blob) offers; the bucket browser's
 * requests are built on it in `handleStorage`, so a store only talks to its API.
 */
export interface ObjectStore {
	/** Shown as the server version, e.g. "Amazon S3 · eu-central-1". */
	label: string;
	/** `s3://bucket/key`, `gs://…`, or the blob's https URL. */
	uriOf(bucket: string, key: string): string;
	buckets(): Promise<string[]>;
	/** One page below `prefix`, folders split off at `/`; `recursive` lists every key below it instead. */
	list(bucket: string, prefix: string, token: string | null, limit: number, recursive?: boolean): Promise<StorageListing>;
	details(bucket: string, key: string): Promise<Omit<StorageDetails, 'uri'>>;
	/** The first `bytes` (all when null). */
	read(bucket: string, key: string, bytes: number | null): Promise<Buffer>;
	stream(bucket: string, key: string): Promise<Readable>;
	put(bucket: string, key: string, body: Readable | Buffer, size: number, contentType: string): Promise<void>;
	remove(bucket: string, keys: string[]): Promise<void>;
	link(bucket: string, key: string, seconds: number): Promise<string>;
	close(): void;
}

/** Native dialogs for downloads and uploads, provided by the IPC handler (main owns the files). */
export interface StorageUi {
	pickFolder(): Promise<string | null>;
	pickFiles(): Promise<string[]>;
	/** Loads a file into the local cache once (`object` names its version) and gives the page's address for it. */
	cache(object: string, name: string, size: number, contentType: string, open: () => Promise<Readable>): Promise<string>;
}

/** The properties that have a value (empty strings and undefined dropped). */
export function present(values: Partial<Record<StorageProp, string | undefined>>): Partial<Record<StorageProp, string>> {
	return Object.fromEntries(Object.entries(values).filter(([, v]) => typeof v === 'string' && v.trim() !== '')) as Partial<Record<StorageProp, string>>;
}

/** Runs `work` over `items`, `limit` at a time. */
export async function eachLimit<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) await work(items[next++]);
	});
	await Promise.all(runners);
}

/** Every object below a prefix (a folder's content), without the store's page limits. */
async function everything(store: ObjectStore, bucket: string, prefix: string): Promise<StorageObject[]> {
	const all: StorageObject[] = [];
	let token: string | null = null;
	do {
		const page = await store.list(bucket, prefix, token, 1000, true);
		all.push(...page.objects);
		token = page.next;
	} while (token);
	return all;
}

/** Keys and folders (ending in `/`) expanded to the objects they stand for. */
async function expand(store: ObjectStore, bucket: string, keys: string[]): Promise<StorageObject[]> {
	const out: StorageObject[] = [];
	for (const key of keys) {
		if (key.endsWith(STORAGE_DELIMITER)) out.push(...(await everything(store, bucket, key)));
		else out.push({ key, size: 0, modified: null });
	}
	return out;
}

/** A local path that stays inside `root`, whatever the key contains (`..`, absolute parts). */
function inside(root: string, path: string): string {
	const target = resolve(
		root,
		path
			.split(STORAGE_DELIMITER)
			.filter(p => p && p !== '.' && p !== '..')
			.join(sep),
	);
	if (target !== root && !target.startsWith(root + sep)) throw new Error('Refusing to write outside the chosen folder');
	return target;
}

/** Files below the given paths (folders walked), with the name relative to what was picked. */
async function localFiles(paths: string[]): Promise<{ path: string; name: string; size: number }[]> {
	const files: { path: string; name: string; size: number }[] = [];
	async function walk(path: string, base: string): Promise<void> {
		const info = await stat(path);
		if (info.isDirectory()) {
			for (const entry of await readdir(path)) if (entry !== '.DS_Store') await walk(join(path, entry), base);
		} else if (info.isFile()) {
			files.push({ path, name: relative(base, path).split(sep).join(STORAGE_DELIMITER), size: info.size });
		}
	}
	for (const path of paths) await walk(path, dirname(path));
	return files;
}

async function preview(store: ObjectStore, bucket: string, key: string): Promise<StoragePreview> {
	const details = await store.details(bucket, key);
	const type = details.contentType && details.contentType !== 'application/octet-stream' ? details.contentType : guessType(key);
	if (isImage(key, type) && details.size <= PREVIEW_IMAGE_BYTES) {
		const bytes = await store.read(bucket, key, null);
		return { kind: 'image', content: `data:${type};base64,${bytes.toString('base64')}`, truncated: false, contentType: type };
	}
	// PDFs, audio and video are shown in the file tab, never as text (a PDF can be plain ASCII).
	if (/^(application\/pdf|audio\/|video\/)/.test(type)) return { kind: 'binary', content: '', truncated: true, contentType: type };
	const bytes = await store.read(bucket, key, Math.min(details.size, PREVIEW_BYTES) || PREVIEW_BYTES);
	const truncated = details.size > bytes.length;
	// Text when it says so, or when the first bytes look like text (no NUL, valid UTF-8 mostly).
	const sample = bytes.subarray(0, 4096);
	const looksText = !sample.includes(0) && !/�/.test(sample.toString('utf8').slice(0, -4));
	if (isTextLike(key, type) || looksText) {
		// A cut can split a UTF-8 sequence: drop the broken end.
		const text = bytes.toString('utf8');
		return { kind: 'text', content: truncated ? text.replace(/�+$/, '') : text, truncated, contentType: type };
	}
	return { kind: 'binary', content: bytes.subarray(0, 512).toString('hex'), truncated: true, contentType: type };
}

/** The bucket browser's requests on top of a store; `readOnly` connections only read. */
export async function handleStorage(store: ObjectStore, request: StorageRequest, ui: StorageUi, readOnly: boolean): Promise<StorageResponse> {
	const writes = request.op === 'delete' || request.op === 'mkdir' || request.op === 'upload';
	if (writes && readOnly) throw new Error('This connection is read-only');
	switch (request.op) {
		case 'list': {
			const prefix = request.prefix + (request.search ?? '');
			const listing = await store.list(request.bucket, prefix, request.token ?? null, STORAGE_PAGE);
			// The folder's own marker object ("folder/") is the folder, not a file in it.
			return { op: 'list', listing: { ...listing, objects: listing.objects.filter(o => o.key !== request.prefix) } };
		}
		case 'details': {
			const details = await store.details(request.bucket, request.key);
			return { op: 'details', details: { ...details, uri: store.uriOf(request.bucket, request.key) } };
		}
		case 'preview':
			return { op: 'preview', preview: await preview(store, request.bucket, request.key) };
		case 'delete': {
			const objects = await expand(store, request.bucket, request.keys);
			// Folder markers go too, so the folder disappears.
			const keys = [...new Set([...objects.map(o => o.key), ...request.keys.filter(k => k.endsWith(STORAGE_DELIMITER))])];
			await store.remove(request.bucket, keys);
			return { op: 'delete', deleted: objects.length };
		}
		case 'mkdir': {
			const name = request.prefix.endsWith(STORAGE_DELIMITER) ? request.prefix : request.prefix + STORAGE_DELIMITER;
			await store.put(request.bucket, name, Buffer.alloc(0), 0, 'application/x-directory');
			return { op: 'mkdir' };
		}
		case 'link':
			return { op: 'link', url: await store.link(request.bucket, request.key, request.seconds) };
		case 'text': {
			const { size } = await store.details(request.bucket, request.key);
			const bytes = size ? await store.read(request.bucket, request.key, Math.min(size, TEXT_VIEW_BYTES)) : Buffer.alloc(0);
			const truncated = size > bytes.length;
			// Without a byte order mark; a cut can split a UTF-8 sequence at the end.
			const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
			return { op: 'text', content: truncated ? text.replace(/\uFFFD+$/, '') : text, truncated, size };
		}
		case 'open': {
			const details = await store.details(request.bucket, request.key);
			if (details.size > MEDIA_VIEW_BYTES) throw new Error(`The file is too large to show here (${Math.round(details.size / 1024 / 1024)} MB). Download it instead`);
			const contentType = details.contentType && details.contentType !== 'application/octet-stream' ? details.contentType : guessType(request.key);
			const version = `${request.bucket}|${request.key}|${details.size}|${details.etag ?? details.modified ?? ''}`;
			const url = await ui.cache(version, baseName(request.key), details.size, contentType, () => store.stream(request.bucket, request.key));
			return { op: 'open', url, size: details.size, contentType };
		}
		case 'download': {
			const folder = await ui.pickFolder();
			if (!folder) return { op: 'download', count: 0, folder: null };
			let count = 0;
			for (const key of request.keys) {
				// A folder keeps its name and structure; a file lands directly in the chosen folder.
				const parent = key.endsWith(STORAGE_DELIMITER) ? key.slice(0, key.slice(0, -1).lastIndexOf(STORAGE_DELIMITER) + 1) : key.slice(0, key.lastIndexOf(STORAGE_DELIMITER) + 1);
				const objects = key.endsWith(STORAGE_DELIMITER) ? await everything(store, request.bucket, key) : [{ key, size: 0, modified: null }];
				for (const object of objects) {
					if (object.key.endsWith(STORAGE_DELIMITER)) continue;
					const target = inside(folder, object.key.slice(parent.length));
					await mkdir(dirname(target), { recursive: true });
					await pipeline(await store.stream(request.bucket, object.key), createWriteStream(target));
					count++;
				}
			}
			return { op: 'download', count, folder };
		}
		case 'upload': {
			const paths = request.paths?.length ? request.paths : await ui.pickFiles();
			const files = await localFiles(paths);
			await eachLimit(files, 4, async file => {
				const key = request.prefix + file.name;
				await store.put(request.bucket, key, file.size ? createReadStream(file.path) : Buffer.alloc(0), file.size, guessType(basename(file.path)));
			});
			return { op: 'upload', count: files.length };
		}
	}
}

export { baseName };
