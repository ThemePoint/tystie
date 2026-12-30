import { app, protocol } from 'electron';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, readdirSync, rmSync } from 'node:fs';
import { rename, rm, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import log from '../logger';

/**
 * Files of object stores and file servers for the file tab: loaded once into a folder of their own
 * in the system's temp folder, then served to the page as `tystie-file://cache/<token>/<name>`, with
 * ranges, so video and audio can seek and pdf.js can read in parts. Tokens are random and only known
 * to the page that asked. The folder goes when the app quits (and leftovers when it starts).
 */

export const FILE_SCHEME = 'tystie-file';
const FOLDER_PREFIX = 'tystie-files-';
/** Kept at most: the least recently shown go first. */
const MAX_FILES = 24;
const MAX_BYTES = 4 * 1024 * 1024 * 1024;

interface Entry {
	path: string;
	size: number;
	contentType: string;
	used: number;
}

const entries = new Map<string, Entry>();
/** The token of a cached version of an object (connection, bucket, key, size and etag or time). */
const byObject = new Map<string, string>();
/** Loads in progress, so two tabs of one file share one download. */
const loading = new Map<string, Promise<string>>();

const folder = (): string => path.join(app.getPath('temp'), `${FOLDER_PREFIX}${process.pid}`);

/** Before the app is ready: the scheme may stream and serve fetch() (pdf.js) and ranges. */
export function registerFileScheme(): void {
	protocol.registerSchemesAsPrivileged([{ scheme: FILE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } }]);
}

function evict(): void {
	const list = [...entries.entries()].sort((a, b) => a[1].used - b[1].used);
	let total = list.reduce((sum, [, e]) => sum + e.size, 0);
	while (list.length && (list.length > MAX_FILES || total > MAX_BYTES)) {
		const [token, entry] = list.shift()!;
		entries.delete(token);
		for (const [object, t] of byObject) if (t === token) byObject.delete(object);
		total -= entry.size;
		void rm(entry.path, { force: true });
	}
}

/**
 * The address of an object in the cache, loading it first when needed. `object` identifies the
 * version (a changed file is loaded again), `open` streams its content.
 */
export async function cachedUrl(object: string, name: string, size: number, contentType: string, open: () => Promise<Readable>): Promise<string> {
	const url = (token: string): string => `${FILE_SCHEME}://cache/${token}/${encodeURIComponent(name || 'file')}`;
	const known = byObject.get(object);
	const entry = known ? entries.get(known) : undefined;
	if (known && entry) {
		entry.used = Date.now();
		return url(known);
	}
	const running = loading.get(object);
	if (running) return url(await running);
	const load = (async (): Promise<string> => {
		const token = randomBytes(16).toString('hex');
		await mkdir(folder(), { recursive: true, mode: 0o700 });
		const target = path.join(folder(), token);
		const partial = `${target}.part`;
		try {
			await pipeline(await open(), createWriteStream(partial, { mode: 0o600 }));
			await rename(partial, target);
		} catch (err) {
			await rm(partial, { force: true });
			throw err;
		}
		entries.set(token, { path: target, size, contentType, used: Date.now() });
		byObject.set(object, token);
		evict();
		return token;
	})();
	loading.set(object, load);
	try {
		return url(await load);
	} finally {
		loading.delete(object);
	}
}

/** `bytes=a-b`, `bytes=a-`, `bytes=-n` → the first and last byte, or null for the whole file. */
function rangeOf(header: string | null, size: number): { start: number; end: number } | 'invalid' | null {
	const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
	if (!m || (!m[1] && !m[2])) return null;
	const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
	const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
	return start > end || start >= size ? 'invalid' : { start, end };
}

/** After the app is ready: answers the page's requests for cached files. */
export function serveCachedFiles(): void {
	protocol.handle(FILE_SCHEME, request => {
		const url = new URL(request.url);
		const token = url.pathname.split('/')[1] ?? '';
		const entry = url.hostname === 'cache' ? entries.get(token) : undefined;
		if (!entry) return new Response('Not found', { status: 404 });
		entry.used = Date.now();
		const common = { 'content-type': entry.contentType, 'accept-ranges': 'bytes', 'access-control-allow-origin': '*', 'access-control-expose-headers': 'content-range, content-length, accept-ranges', 'cache-control': 'no-store' };
		const range = rangeOf(request.headers.get('range'), entry.size);
		if (range === 'invalid') return new Response(null, { status: 416, headers: { ...common, 'content-range': `bytes */${entry.size}` } });
		const { start, end } = range ?? { start: 0, end: Math.max(0, entry.size - 1) };
		const length = entry.size ? end - start + 1 : 0;
		const body = request.method === 'HEAD' || !length ? null : (Readable.toWeb(createReadStream(entry.path, { start, end })) as ReadableStream);
		return new Response(body, { status: range ? 206 : 200, headers: { ...common, 'content-length': String(length), ...(range ? { 'content-range': `bytes ${start}-${end}/${entry.size}` } : {}) } });
	});
	// Folders of earlier runs that could not clean up (a crash). Not those of another tystie that
	// still runs (the installed app next to a development build).
	const running = (pid: number): boolean => {
		try {
			process.kill(pid, 0);
			return true;
		} catch (err) {
			return (err as NodeJS.ErrnoException).code === 'EPERM';
		}
	};
	try {
		for (const name of readdirSync(app.getPath('temp'))) {
			const pid = Number(name.slice(FOLDER_PREFIX.length));
			if (name.startsWith(FOLDER_PREFIX) && pid !== process.pid && !(Number.isInteger(pid) && pid > 0 && running(pid))) rmSync(path.join(app.getPath('temp'), name), { recursive: true, force: true });
		}
	} catch (err) {
		log.warn('[files] could not clear old cache folders', err);
	}
	app.on('will-quit', () => rmSync(folder(), { recursive: true, force: true }));
}
