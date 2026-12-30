import { GoogleAuth } from 'google-auth-library';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Connection } from '../../shared/ipc';
import { STORAGE_DELIMITER } from '../../shared/objectStorage';
import { param } from '../drivers/types';
import { eachLimit, present, type ObjectStore } from './store';

const SCOPES = ['https://www.googleapis.com/auth/devstorage.read_write'];

interface GcsObject {
	name: string;
	size?: string;
	updated?: string;
	etag?: string;
	storageClass?: string;
	contentType?: string;
	cacheControl?: string;
	contentEncoding?: string;
	metadata?: Record<string, string>;
	generation?: string;
	metageneration?: string;
	timeCreated?: string;
	crc32c?: string;
	md5Hash?: string;
	kmsKeyName?: string;
	customerEncryption?: { encryptionAlgorithm?: string };
	contentDisposition?: string;
	contentLanguage?: string;
	temporaryHold?: boolean;
	eventBasedHold?: boolean;
	retentionExpirationTime?: string;
	retention?: { mode?: string; retainUntilTime?: string };
}

/** RFC 3986 encoding, as V4 signing wants it. */
const rfc3986 = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Google Cloud Storage through its JSON API, logged in with the Google account (gcloud application
 * default credentials). The database is the project whose buckets are listed; `apiEndpoint` points
 * at an emulator (fake-gcs-server), which needs no login.
 */
export function openGcs(connection: Connection): ObjectStore {
	const project = connection.database.trim();
	const only = param(connection, 'bucket')?.trim();
	if (!project && !only) throw new Error('Enter the Google Cloud project that holds the buckets');
	const emulator = param(connection, 'apiEndpoint')?.replace(/\/+$/, '');
	const root = emulator ?? 'https://storage.googleapis.com';
	const auth = emulator ? null : new GoogleAuth({ scopes: SCOPES });

	async function headers(extra: Record<string, string> = {}): Promise<Headers> {
		const all = new Headers(extra);
		if (auth) {
			const client = await auth.getClient();
			new Headers((await client.getRequestHeaders()) as HeadersInit).forEach((v, k) => all.set(k, v));
		}
		return all;
	}
	async function call(url: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Response> {
		const response = await fetch(url, { ...init, headers: await headers(init.headers), signal: init.signal ?? AbortSignal.timeout(300_000) });
		if (!response.ok) {
			const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
			throw new Error(body.error?.message ?? `HTTP ${response.status}`);
		}
		return response;
	}
	const json = async <T>(url: string, init?: RequestInit & { headers?: Record<string, string> }): Promise<T> => (await (await call(url, init)).json()) as T;
	const objectUrl = (bucket: string, key: string): string => `${root}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(key)}`;

	return {
		label: `Google Cloud Storage${project ? ` · ${project}` : ''}`,
		uriOf: (bucket: string, key: string) => `gs://${bucket}/${key}`,
		async buckets() {
			if (only) return [only];
			const names: string[] = [];
			let token: string | undefined;
			do {
				const page = await json<{ items?: { name: string }[]; nextPageToken?: string }>(`${root}/storage/v1/b?project=${encodeURIComponent(project)}&maxResults=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`);
				names.push(...(page.items ?? []).map(b => b.name));
				token = page.nextPageToken;
			} while (token);
			return names.sort((a, b) => a.localeCompare(b));
		},
		async list(bucket: string, prefix: string, token: string | null, limit: number, recursive?: boolean) {
			const query = new URLSearchParams({ maxResults: String(limit), fields: 'items(name,size,updated,etag,storageClass),prefixes,nextPageToken' });
			if (prefix) query.set('prefix', prefix);
			if (!recursive) query.set('delimiter', STORAGE_DELIMITER);
			if (token) query.set('pageToken', token);
			const page = await json<{ items?: GcsObject[]; prefixes?: string[]; nextPageToken?: string }>(`${root}/storage/v1/b/${encodeURIComponent(bucket)}/o?${query}`);
			return {
				folders: page.prefixes ?? [],
				objects: (page.items ?? []).map(o => ({ key: o.name, size: Number(o.size ?? 0), modified: o.updated ?? null, etag: o.etag, storageClass: o.storageClass })),
				next: page.nextPageToken ?? null,
			};
		},
		async details(bucket: string, key: string) {
			const o = await json<GcsObject>(objectUrl(bucket, key));
			const holds = [o.temporaryHold ? 'temporary' : '', o.eventBasedHold ? 'event-based' : ''].filter(Boolean).join(', ');
			const properties = present({
				generation: o.generation ? `${o.generation}${o.metageneration ? ` · metageneration ${o.metageneration}` : ''}` : undefined,
				created: o.timeCreated,
				encryption: o.kmsKeyName ? 'Cloud KMS' : o.customerEncryption ? `Customer-supplied (${o.customerEncryption.encryptionAlgorithm ?? 'AES256'})` : 'Google-managed',
				kmsKey: o.kmsKeyName,
				crc32c: o.crc32c,
				md5: o.md5Hash,
				objectLock: o.retention?.mode ? `${o.retention.mode}${o.retention.retainUntilTime ? ` · ${o.retention.retainUntilTime}` : ''}` : o.retentionExpirationTime ? `retained until ${o.retentionExpirationTime}` : undefined,
				legalHold: holds || undefined,
				contentDisposition: o.contentDisposition,
				contentLanguage: o.contentLanguage,
			});
			return {
				key,
				size: Number(o.size ?? 0),
				modified: o.updated ?? null,
				etag: o.etag,
				storageClass: o.storageClass,
				contentType: o.contentType,
				cacheControl: o.cacheControl,
				contentEncoding: o.contentEncoding,
				metadata: o.metadata ?? {},
				properties,
			};
		},
		async read(bucket: string, key: string, bytes: number | null) {
			const response = await call(`${objectUrl(bucket, key)}?alt=media`, { headers: bytes ? { Range: `bytes=0-${bytes - 1}` } : {} });
			return Buffer.from(await response.arrayBuffer());
		},
		async stream(bucket: string, key: string) {
			const response = await call(`${objectUrl(bucket, key)}?alt=media`);
			if (!response.body) throw new Error('Empty response');
			return Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
		},
		async put(bucket: string, key: string, body: Readable | Buffer, size: number, contentType: string) {
			const url = `${root}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?uploadType=media&name=${encodeURIComponent(key)}`;
			const data = Buffer.isBuffer(body) ? body : (Readable.toWeb(body) as unknown as BodyInit);
			await call(url, { method: 'POST', body: data, headers: { 'Content-Type': contentType, 'Content-Length': String(size) }, ...(Buffer.isBuffer(body) ? {} : { duplex: 'half' }) } as RequestInit & { headers: Record<string, string> });
		},
		async remove(bucket: string, keys: string[]) {
			await eachLimit(keys, 8, async key => {
				try {
					await call(objectUrl(bucket, key), { method: 'DELETE' });
				} catch (err) {
					// Gone already (e.g. a folder marker that never existed) is fine.
					if (!/not ?found|404/i.test(String(err))) throw err;
				}
			});
		},
		async link(bucket: string, key: string, seconds: number) {
			if (!auth) throw new Error('The emulator has no signed links');
			// V4 signing (https://cloud.google.com/storage/docs/access-control/signing-urls-manually); the
			// signature comes from the service account, its key or IAM signBlob. User logins can't sign.
			const credentials = await auth.getCredentials();
			const email = credentials.client_email;
			if (!email) throw new Error('Signed links need a service account login (gcloud auth application-default login --impersonate-service-account=…)');
			const now = new Date();
			const datetime = now
				.toISOString()
				.replace(/[-:]/g, '')
				.replace(/\.\d{3}/, '');
			const date = datetime.slice(0, 8);
			const scope = `${date}/auto/storage/goog4_request`;
			const host = 'storage.googleapis.com';
			const path = `/${rfc3986(bucket)}/${key.split('/').map(rfc3986).join('/')}`;
			const query: [string, string][] = [
				['X-Goog-Algorithm', 'GOOG4-RSA-SHA256'],
				['X-Goog-Credential', `${email}/${scope}`],
				['X-Goog-Date', datetime],
				['X-Goog-Expires', String(seconds)],
				['X-Goog-SignedHeaders', 'host'],
			];
			const canonicalQuery = query
				.map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`)
				.sort()
				.join('&');
			const canonical = ['GET', path, canonicalQuery, `host:${host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
			const toSign = ['GOOG4-RSA-SHA256', datetime, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
			const signature = Buffer.from(await auth.sign(toSign), 'base64').toString('hex');
			return `https://${host}${path}?${canonicalQuery}&X-Goog-Signature=${signature}`;
		},
		close: () => undefined,
	};
}
