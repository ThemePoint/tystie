import { DefaultAzureCredential } from '@azure/identity';
import { BlobSASPermissions, BlobServiceClient, generateBlobSASQueryParameters, StorageSharedKeyCredential } from '@azure/storage-blob';
import type { Readable } from 'node:stream';
import type { Connection } from '../../shared/ipc';
import { STORAGE_DELIMITER } from '../../shared/objectStorage';
import { param, type Endpoint } from '../drivers/types';
import { eachLimit, present, type ObjectStore } from './store';

async function toBuffer(stream: NodeJS.ReadableStream | undefined): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream ?? []) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
	return Buffer.concat(chunks);
}

/**
 * Azure Blob Storage: containers are the buckets. The database is the storage account; it logs in
 * with the account key (password) or the Azure sign-in (Entra ID, DefaultAzureCredential). The host is
 * the endpoint, empty for `<account>.blob.core.windows.net`; Azurite (`127.0.0.1:10000`) puts the
 * account into the path.
 */
export function openAzureBlob(connection: Connection, endpoint: Endpoint): ObjectStore {
	const account = connection.database.trim();
	if (!account) throw new Error('Enter the storage account');
	const host = (endpoint.host ?? connection.host ?? '').trim();
	const port = endpoint.port ?? connection.port ?? 443;
	const tls = port === 443;
	const url = host ? `${tls ? 'https' : 'http'}://${host}${tls ? '' : `:${port}`}${/blob\.core\./.test(host) ? '' : `/${account}`}` : `https://${account}.blob.core.windows.net`;
	const shared = connection.auth === 'password' ? new StorageSharedKeyCredential(account, endpoint.password ?? '') : null;
	const tenantId = param(connection, 'tenantId');
	const service = new BlobServiceClient(url, shared ?? new DefaultAzureCredential(tenantId ? { tenantId } : {}));
	const only = param(connection, 'bucket')?.trim();

	return {
		label: `Azure Blob Storage · ${account}`,
		uriOf: (container: string, key: string) => service.getContainerClient(container).getBlobClient(key).url,
		async buckets() {
			if (only) return [only];
			const names: string[] = [];
			for await (const c of service.listContainers()) names.push(c.name);
			return names.sort((a, b) => a.localeCompare(b));
		},
		async list(container: string, prefix: string, token: string | null, limit: number, recursive?: boolean) {
			const client = service.getContainerClient(container);
			const pages = recursive
				? client.listBlobsFlat({ prefix: prefix || undefined }).byPage({ continuationToken: token ?? undefined, maxPageSize: limit })
				: client.listBlobsByHierarchy(STORAGE_DELIMITER, { prefix: prefix || undefined }).byPage({ continuationToken: token ?? undefined, maxPageSize: limit });
			const { value: page } = await pages.next();
			const segment = page?.segment as { blobItems?: { name: string; properties: { contentLength?: number; lastModified?: Date; etag?: string; accessTier?: string } }[]; blobPrefixes?: { name: string }[] } | undefined;
			return {
				folders: (segment?.blobPrefixes ?? []).map(p => p.name),
				objects: (segment?.blobItems ?? []).map(b => ({
					key: b.name,
					size: b.properties.contentLength ?? 0,
					modified: b.properties.lastModified?.toISOString() ?? null,
					etag: b.properties.etag?.replace(/"/g, ''),
					storageClass: b.properties.accessTier,
				})),
				next: page?.continuationToken || null,
			};
		},
		async details(container: string, key: string) {
			const blob = service.getContainerClient(container).getBlobClient(key);
			const p = await blob.getProperties();
			// Tags need their own permission: without it there are none to show.
			const tags = p.tagCount
				? await blob.getTags().then(
						t =>
							Object.entries(t.tags)
								.map(([k, v]) => `${k}=${v}`)
								.join(', '),
						() => undefined,
					)
				: undefined;
			const properties = present({
				versionId: p.versionId,
				created: p.createdOn?.toISOString(),
				blobType: p.blobType,
				accessTier: p.accessTier ? `${p.accessTier}${p.accessTierInferred ? ' (inferred)' : ''}${p.archiveStatus ? ` · ${p.archiveStatus}` : ''}` : undefined,
				encryption: p.isServerEncrypted ? `Server-side${p.encryptionScope ? ` · scope ${p.encryptionScope}` : ''}` : p.isServerEncrypted === false ? 'none' : undefined,
				kmsKey: p.encryptionKeySha256 ? `customer key SHA-256 ${p.encryptionKeySha256}` : undefined,
				md5: p.contentMD5 ? Buffer.from(p.contentMD5).toString('base64') : undefined,
				objectLock: p.immutabilityPolicyMode ? `${p.immutabilityPolicyMode}${p.immutabilityPolicyExpiresOn ? ` · ${p.immutabilityPolicyExpiresOn.toISOString()}` : ''}` : undefined,
				legalHold: p.legalHold ? 'on' : undefined,
				leaseState: p.leaseState ? `${p.leaseState}${p.leaseDuration ? ` · ${p.leaseDuration}` : ''}` : undefined,
				tags,
				contentDisposition: p.contentDisposition,
				contentLanguage: p.contentLanguage,
				replication: p.objectReplicationSourceProperties?.length ? 'source' : p.objectReplicationDestinationPolicyId ? 'destination' : undefined,
			});
			return {
				properties,
				key,
				size: p.contentLength ?? 0,
				modified: p.lastModified?.toISOString() ?? null,
				etag: p.etag?.replace(/"/g, ''),
				storageClass: p.accessTier,
				contentType: p.contentType,
				cacheControl: p.cacheControl,
				contentEncoding: p.contentEncoding,
				metadata: p.metadata ?? {},
			};
		},
		async read(container: string, key: string, bytes: number | null) {
			const response = await service
				.getContainerClient(container)
				.getBlobClient(key)
				.download(0, bytes ?? undefined);
			return toBuffer(response.readableStreamBody);
		},
		async stream(container: string, key: string) {
			const response = await service.getContainerClient(container).getBlobClient(key).download();
			if (!response.readableStreamBody) throw new Error('Empty response');
			return response.readableStreamBody as Readable;
		},
		async put(container: string, key: string, body: Readable | Buffer, size: number, contentType: string) {
			const blob = service.getContainerClient(container).getBlockBlobClient(key);
			const headers = { blobHTTPHeaders: { blobContentType: contentType } };
			if (Buffer.isBuffer(body)) await blob.uploadData(body, headers);
			else await blob.uploadStream(body, 4 * 1024 * 1024, 4, headers);
			void size;
		},
		async remove(container: string, keys: string[]) {
			const client = service.getContainerClient(container);
			await eachLimit(
				keys,
				8,
				async key =>
					void (await client.deleteBlob(key, { deleteSnapshots: 'include' }).catch((err: { statusCode?: number }) => {
						if (err.statusCode !== 404) throw err;
					})),
			);
		},
		async link(container: string, key: string, seconds: number) {
			const startsOn = new Date(Date.now() - 5 * 60_000);
			const expiresOn = new Date(Date.now() + seconds * 1000);
			const permissions = BlobSASPermissions.parse('r');
			const blob = service.getContainerClient(container).getBlobClient(key);
			if (shared) return blob.generateSasUrl({ permissions, startsOn, expiresOn });
			// Signed in with Entra ID: a user delegation key signs the link (max. 7 days).
			const delegation = await service.getUserDelegationKey(startsOn, expiresOn);
			const sas = generateBlobSASQueryParameters({ containerName: container, blobName: key, permissions, startsOn, expiresOn }, delegation, account).toString();
			return `${blob.url}?${sas}`;
		},
		close: () => undefined,
	};
}
