import type { Component } from 'vue';
import { File, FileArchive, FileCode, FileImage, FileJson, FileSpreadsheet, FileText } from 'lucide-vue-next';
import type { Connection } from '../../../shared/ipc';
import { baseName } from '../../../shared/objectStorage';
import { isFileServer } from '../../../shared/platforms';

/** The bucket as its store writes it: `s3://bucket`, `gs://bucket`, the container's https URL, or a file server's start folder. */
export function bucketUri(connection: Connection, bucket: string): string {
	if (isFileServer(connection.engine)) return fileServerUri(connection, bucket);
	if (connection.engine === 'gcs') return `gs://${bucket}`;
	if (connection.engine === 'azureblob') {
		const host = connection.host?.trim();
		return host && !/blob\.core\./.test(host) ? `http://${host}:${connection.port}/${connection.database}/${bucket}` : `https://${connection.database}.blob.core.windows.net/${bucket}`;
	}
	return `s3://${bucket}`;
}

/** `sftp://user@host/path`, `ftps://host/path`, `https://host/path`: the start folder (the bucket) on its server, as main writes it. */
function fileServerUri(connection: Connection, path: string): string {
	const host = (connection.host ?? '').trim();
	const hostPart = host.includes(':') ? `[${host}]` : host;
	const tls = !!connection.tls && connection.tls.mode !== 'disable';
	const port = connection.port;
	const encoded = encodeURI(path.startsWith('/') ? path : `/${path}`);
	if (connection.engine === 'sftp') return `sftp://${encodeURIComponent(connection.user ?? '')}@${hostPart}${port && port !== 22 ? `:${port}` : ''}${encoded}`;
	if (connection.engine === 'ftp') return `${tls ? 'ftps' : 'ftp'}://${connection.auth === 'none' || !connection.user ? '' : `${encodeURIComponent(connection.user)}@`}${hostPart}${port && port !== 21 ? `:${port}` : ''}${encoded}`;
	const https = connection.tls ? tls : port === 443;
	return `${https ? 'https' : 'http'}://${hostPart}${port && port !== (https ? 443 : 80) ? `:${port}` : ''}${encoded}`;
}

/** An icon per kind of file, by extension. */
export function fileIcon(key: string): Component {
	const ext = baseName(key).split('.').pop()?.toLowerCase() ?? '';
	if (['json', 'jsonl', 'ndjson'].includes(ext)) return FileJson;
	if (['csv', 'tsv', 'xlsx', 'xls', 'parquet', 'avro', 'orc'].includes(ext)) return FileSpreadsheet;
	if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico', 'bmp'].includes(ext)) return FileImage;
	if (['zip', 'gz', 'tgz', 'tar', 'bz2', 'xz', 'zst', '7z'].includes(ext)) return FileArchive;
	if (['js', 'ts', 'mjs', 'py', 'go', 'rs', 'java', 'sql', 'sh', 'html', 'css', 'xml', 'yaml', 'yml', 'toml', 'tf'].includes(ext)) return FileCode;
	if (['txt', 'log', 'md', 'pdf'].includes(ext)) return FileText;
	return File;
}

/** The separator of a CSV/TSV by its first line: the one of tab, semicolon, pipe and comma it has most of (comma when none). */
export function csvDelimiter(text: string): string {
	const first = text.split('\n', 1)[0];
	const count = (c: string): number => first.split(c).length - 1;
	return ['\t', ';', '|', ','].reduce((best, c) => (count(c) > count(best) ? c : best), ',');
}

/** Parses the first lines of a CSV/TSV for a table (quotes respected, at most `max` rows). */
export function csvRows(text: string, max: number = 50, delimiter: string = csvDelimiter(text)): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = '';
	let quoted = false;
	for (let i = 0; i < text.length && rows.length < max; i++) {
		const c = text[i];
		if (quoted) {
			if (c === '"' && text[i + 1] === '"') {
				cell += '"';
				i++;
			} else if (c === '"') quoted = false;
			else cell += c;
		} else if (c === '"') quoted = true;
		else if (c === delimiter) {
			row.push(cell);
			cell = '';
		} else if (c === '\n' || c === '\r') {
			if (c === '\r' && text[i + 1] === '\n') i++;
			row.push(cell);
			rows.push(row);
			row = [];
			cell = '';
		} else cell += c;
	}
	if ((cell || row.length) && rows.length < max) rows.push([...row, cell]);
	return rows;
}
