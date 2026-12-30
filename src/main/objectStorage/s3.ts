import { DeleteObjectsCommand, GetObjectCommand, GetObjectTaggingCommand, HeadObjectCommand, ListBucketsCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { fromIni, fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { Readable } from 'node:stream';
import type { Connection } from '../../shared/ipc';
import { STORAGE_DELIMITER } from '../../shared/objectStorage';
import { CONNECT_TIMEOUT_MS, param, type Endpoint } from '../drivers/types';
import { present, type ObjectStore } from './store';

/** "true", "1", "yes" → true; anything else → `fallback`. */
const flag = (value: string | undefined, fallback: boolean): boolean => (value === undefined || value === '' ? fallback : /^(1|true|yes|on)$/i.test(value));

/**
 * Amazon S3 and everything that speaks its API: MinIO, Cloudflare R2, Wasabi, DigitalOcean Spaces,
 * Hetzner, Backblaze B2, GCS (HMAC interop). The host is the endpoint (empty = AWS), the database the
 * region; `pathStyle` puts the bucket into the path (MinIO and most self-hosted stores need that).
 */
export function openS3(connection: Connection, endpoint: Endpoint, defaults: { pathStyle: boolean; label: string }): ObjectStore {
	const host = (endpoint.host ?? connection.host ?? '').trim();
	const port = endpoint.port ?? connection.port ?? 443;
	const region = connection.database?.trim() || /s3[.-]([a-z0-9-]+)\.amazonaws\.com/.exec(host)?.[1] || 'us-east-1';
	const profile = param(connection, 'profile');
	const tls = flag(param(connection, 'tls'), port === 443 || port === 0);
	const aws = !host || /amazonaws\.com$/.test(host);
	const client = new S3Client({
		region,
		...(aws ? {} : { endpoint: `${tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}${(tls && port === 443) || (!tls && port === 80) ? '' : `:${port}`}` }),
		forcePathStyle: flag(param(connection, 'pathStyle'), defaults.pathStyle),
		// Buckets live in their own region; S3 tells which, the client follows.
		followRegionRedirects: true,
		credentials: connection.auth === 'password' ? { accessKeyId: connection.user ?? '', secretAccessKey: endpoint.password ?? '' } : profile ? fromIni({ profile }) : fromNodeProviderChain(),
		requestHandler: { connectionTimeout: CONNECT_TIMEOUT_MS, requestTimeout: 300_000 },
		maxAttempts: 2,
	});
	/** Credentials limited to one bucket can't list buckets: the bucket is named in the connection then. */
	const only = param(connection, 'bucket')?.trim();

	return {
		label: `${defaults.label}${aws ? ` · ${region}` : ` · ${host}`}`,
		uriOf: (bucket: string, key: string) => `s3://${bucket}/${key}`,
		async buckets() {
			if (only) return [only];
			const { Buckets } = await client.send(new ListBucketsCommand({}));
			return (Buckets ?? []).map(b => b.Name ?? '').filter(Boolean);
		},
		async list(bucket: string, prefix: string, token: string | null, limit: number, recursive?: boolean) {
			const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix || undefined, Delimiter: recursive ? undefined : STORAGE_DELIMITER, ContinuationToken: token ?? undefined, MaxKeys: limit }));
			return {
				folders: (page.CommonPrefixes ?? []).map(p => p.Prefix ?? '').filter(Boolean),
				objects: (page.Contents ?? []).map(o => ({ key: o.Key ?? '', size: o.Size ?? 0, modified: o.LastModified?.toISOString() ?? null, etag: o.ETag?.replace(/"/g, ''), storageClass: o.StorageClass })),
				next: page.IsTruncated ? (page.NextContinuationToken ?? null) : null,
			};
		},
		async details(bucket: string, key: string) {
			const [head, tags] = await Promise.all([
				client.send(new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: 'ENABLED' })),
				// Tags need their own permission (s3:GetObjectTagging): without it there are none to show.
				client.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: key })).then(
					t => t.TagSet ?? [],
					() => [],
				),
			]);
			const checksum = head.ChecksumSHA256
				? `SHA-256 ${head.ChecksumSHA256}`
				: head.ChecksumSHA1
					? `SHA-1 ${head.ChecksumSHA1}`
					: head.ChecksumCRC64NVME
						? `CRC64NVME ${head.ChecksumCRC64NVME}`
						: head.ChecksumCRC32C
							? `CRC32C ${head.ChecksumCRC32C}`
							: head.ChecksumCRC32
								? `CRC32 ${head.ChecksumCRC32}`
								: undefined;
			const properties = present({
				versionId: head.VersionId && head.VersionId !== 'null' ? head.VersionId : undefined,
				encryption: head.ServerSideEncryption,
				kmsKey: head.SSEKMSKeyId,
				checksum,
				objectLock: head.ObjectLockMode ? `${head.ObjectLockMode}${head.ObjectLockRetainUntilDate ? ` · ${head.ObjectLockRetainUntilDate.toISOString()}` : ''}` : undefined,
				legalHold: head.ObjectLockLegalHoldStatus,
				tags: tags.length ? tags.map(t => `${t.Key}=${t.Value}`).join(', ') : undefined,
				contentDisposition: head.ContentDisposition,
				contentLanguage: head.ContentLanguage,
				expires: head.ExpiresString ?? head.Expires?.toISOString(),
				restore: head.Restore,
				replication: head.ReplicationStatus,
			});
			return {
				properties,
				key,
				size: head.ContentLength ?? 0,
				modified: head.LastModified?.toISOString() ?? null,
				etag: head.ETag?.replace(/"/g, ''),
				storageClass: head.StorageClass ?? 'STANDARD',
				contentType: head.ContentType,
				cacheControl: head.CacheControl,
				contentEncoding: head.ContentEncoding,
				metadata: head.Metadata ?? {},
			};
		},
		async read(bucket: string, key: string, bytes: number | null) {
			const { Body } = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: bytes ? `bytes=0-${bytes - 1}` : undefined }));
			return Buffer.from((await Body?.transformToByteArray()) ?? []);
		},
		async stream(bucket: string, key: string) {
			const { Body } = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
			if (!Body) throw new Error('Empty response');
			return Body as Readable;
		},
		async put(bucket: string, key: string, body: Readable | Buffer, size: number, contentType: string) {
			await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentLength: size, ContentType: contentType }));
		},
		async remove(bucket: string, keys: string[]) {
			for (let i = 0; i < keys.length; i += 1000) {
				const { Errors } = await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys.slice(i, i + 1000).map(Key => ({ Key })), Quiet: true } }));
				if (Errors?.length) throw new Error(`${Errors.length} could not be deleted: ${Errors[0].Message ?? Errors[0].Code}`);
			}
		},
		link: (bucket: string, key: string, seconds: number) => getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: seconds }),
		close: () => client.destroy(),
	};
}
