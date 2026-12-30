/**
 * Object storage (S3 and compatible, Google Cloud Storage, Azure Blob Storage) as the explorer and the
 * bucket browser see it: buckets are the tables of one flat schema, objects are listed by prefix with
 * `/` as the folder separator. Content never passes through the renderer in bulk: previews are capped,
 * downloads and uploads go straight between main and the disk.
 */

/** Folder separator; object stores have none of their own, every UI uses this one. */
export const STORAGE_DELIMITER = '/';
/** Objects per page of a listing. */
export const STORAGE_PAGE = 200;
/** Bytes read at most for a preview. */
export const PREVIEW_BYTES = 512 * 1024;
/** Images up to this size are previewed whole. */
export const PREVIEW_IMAGE_BYTES = 8 * 1024 * 1024;
/** Bytes of text the file tab shows at most (code, CSV, Markdown). */
export const TEXT_VIEW_BYTES = 5 * 1024 * 1024;
/** Images, PDFs, audio and video up to this size open in the file tab (loaded once into a local cache). */
export const MEDIA_VIEW_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Facts of one store worth showing besides the common ones (i18n: storage.props.<key>). Each store
 * fills what it knows, e.g. S3 the version and encryption, Azure the blob type and tier, SFTP owner
 * and permissions.
 */
export const STORAGE_PROPS = [
	'versionId',
	'generation',
	'created',
	'blobType',
	'accessTier',
	'encryption',
	'kmsKey',
	'checksum',
	'md5',
	'crc32c',
	'objectLock',
	'legalHold',
	'leaseState',
	'tags',
	'contentDisposition',
	'contentLanguage',
	'expires',
	'restore',
	'replication',
	'permissions',
	'owner',
] as const;
export type StorageProp = (typeof STORAGE_PROPS)[number];

export interface StorageObject {
	/** Full key, e.g. `logs/2026/12/app.json`. */
	key: string;
	size: number;
	/** ISO time. */
	modified: string | null;
	etag?: string;
	/** STANDARD, GLACIER, Hot, Cool, NEARLINE, … as the store calls it. */
	storageClass?: string;
}

export interface StorageListing {
	/** Folders directly below the prefix, with their trailing `/`. */
	folders: string[];
	objects: StorageObject[];
	/** Continues the listing; null at the end. */
	next: string | null;
}

export interface StorageDetails extends StorageObject {
	contentType?: string;
	cacheControl?: string;
	contentEncoding?: string;
	/** User metadata (x-amz-meta-*, GCS metadata, Azure metadata). */
	metadata: Record<string, string>;
	/** What the store says beyond that (see STORAGE_PROPS). */
	properties?: Partial<Record<StorageProp, string>>;
	/** e.g. `s3://bucket/key`, `gs://…`, `https://account.blob.core.windows.net/…`. */
	uri: string;
}

export type PreviewKind = 'text' | 'image' | 'binary';
export interface StoragePreview {
	kind: PreviewKind;
	/** Text (first PREVIEW_BYTES), or a data: URL for images. */
	content: string;
	/** Only the first part was read. */
	truncated: boolean;
	contentType?: string;
}

export type StorageRequest =
	| { op: 'list'; bucket: string; prefix: string; token?: string | null; search?: string }
	| { op: 'details'; bucket: string; key: string }
	| { op: 'preview'; bucket: string; key: string }
	/** Deletes objects; a key ending in `/` deletes everything below it. */
	| { op: 'delete'; bucket: string; keys: string[] }
	/** An empty `folder/` marker object, so an empty folder shows up. */
	| { op: 'mkdir'; bucket: string; prefix: string }
	/** A time-limited link anyone with it can download from. */
	| { op: 'link'; bucket: string; key: string; seconds: number }
	/** Saves objects (or folders) to a folder the user picks; asks where in main. */
	| { op: 'download'; bucket: string; keys: string[] }
	/** Picks files in main and uploads them below `prefix`; `paths` for dropped files. */
	| { op: 'upload'; bucket: string; prefix: string; paths?: string[] }
	/** The text of a file for the file tab, at most TEXT_VIEW_BYTES. */
	| { op: 'text'; bucket: string; key: string }
	/** Loads a file into the local cache and gives an address the page can show it from (images, PDF, audio, video). */
	| { op: 'open'; bucket: string; key: string };

export type StorageResponse =
	| { op: 'list'; listing: StorageListing }
	| { op: 'details'; details: StorageDetails }
	| { op: 'preview'; preview: StoragePreview }
	| { op: 'delete'; deleted: number }
	| { op: 'mkdir' }
	| { op: 'link'; url: string }
	| { op: 'download'; count: number; folder: string | null }
	| { op: 'upload'; count: number }
	| { op: 'text'; content: string; truncated: boolean; size: number }
	| { op: 'open'; url: string; size: number; contentType: string };

export const STORAGE_OPS = ['list', 'details', 'preview', 'delete', 'mkdir', 'link', 'download', 'upload', 'text', 'open'] as const;

/** Most link lifetime the stores accept (S3 and GCS: 7 days). */
export const LINK_MAX_SECONDS = 7 * 24 * 3600;

/** The last part of a key or folder, without the trailing `/`. */
export function baseName(key: string): string {
	const trimmed = key.endsWith(STORAGE_DELIMITER) ? key.slice(0, -1) : key;
	return trimmed.slice(trimmed.lastIndexOf(STORAGE_DELIMITER) + 1);
}

/** Text the preview can show as text, by content type or extension. */
export function isTextLike(key: string, contentType?: string): boolean {
	if (contentType && /^(text\/|application\/(json|xml|x-ndjson|ld\+json|yaml|x-yaml|javascript|sql|csv|toml)|.*\+json|.*\+xml)/i.test(contentType)) return true;
	return /\.(txt|log|json|jsonl|ndjson|csv|tsv|xml|ya?ml|toml|ini|conf|cfg|env|md|html?|css|js|mjs|ts|sql|sh|py|go|rs|java|kt|rb|php|properties|gitignore|dockerfile|tf|hcl)$/i.test(key);
}
export function isImage(key: string, contentType?: string): boolean {
	if (contentType?.startsWith('image/')) return true;
	return /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i.test(key);
}
/** Content type from the extension, for previews and uploads. */
export function guessType(key: string): string {
	const ext = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
	const types: Record<string, string> = {
		json: 'application/json',
		jsonl: 'application/x-ndjson',
		ndjson: 'application/x-ndjson',
		csv: 'text/csv',
		tsv: 'text/tab-separated-values',
		txt: 'text/plain',
		log: 'text/plain',
		md: 'text/markdown',
		html: 'text/html',
		htm: 'text/html',
		css: 'text/css',
		js: 'text/javascript',
		xml: 'application/xml',
		yaml: 'application/yaml',
		yml: 'application/yaml',
		svg: 'image/svg+xml',
		png: 'image/png',
		jpg: 'image/jpeg',
		jpeg: 'image/jpeg',
		gif: 'image/gif',
		webp: 'image/webp',
		avif: 'image/avif',
		ico: 'image/x-icon',
		pdf: 'application/pdf',
		zip: 'application/zip',
		gz: 'application/gzip',
		parquet: 'application/vnd.apache.parquet',
		bmp: 'image/bmp',
		apng: 'image/apng',
		mp4: 'video/mp4',
		m4v: 'video/mp4',
		webm: 'video/webm',
		mov: 'video/quicktime',
		ogv: 'video/ogg',
		mp3: 'audio/mpeg',
		m4a: 'audio/mp4',
		aac: 'audio/aac',
		wav: 'audio/wav',
		ogg: 'audio/ogg',
		oga: 'audio/ogg',
		opus: 'audio/ogg',
		flac: 'audio/flac',
		weba: 'audio/webm',
	};
	return types[ext] ?? 'application/octet-stream';
}
