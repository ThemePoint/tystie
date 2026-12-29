import { execFile } from 'node:child_process';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { BackupFamily, BackupFileInfo, BackupFileKind } from '../../shared/backup';

/** First bytes of a file (or of its gzip content). */
async function head(file: string, bytes: number): Promise<Buffer> {
	const handle = await open(file, 'r');
	try {
		const buffer = Buffer.alloc(bytes);
		const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
		return buffer.subarray(0, bytesRead);
	} finally {
		await handle.close();
	}
}

/** Decompresses the start of a gzip stream (a cut-off stream is fine). */
function gunzipStart(data: Buffer): Buffer {
	try {
		return gunzipSync(data, { finishFlush: 2 /* Z_SYNC_FLUSH */ });
	} catch {
		return Buffer.alloc(0);
	}
}

const FAMILIES: Record<BackupFileKind, BackupFamily[]> = {
	'pg-custom': ['postgres'],
	'pg-directory': ['postgres'],
	'pg-plain': ['postgres'],
	'mysql-sql': ['mysql'],
	sql: ['postgres', 'mysql'],
	'mongo-archive': ['mongodb'],
	sqlite: ['sqlite'],
	unknown: [],
};

/** mongodump's archive starts with this magic number (little endian 0x8199e26d). */
const MONGO_MAGIC = Buffer.from([0x6d, 0xe2, 0x99, 0x81]);

function kindOf(data: Buffer): { kind: BackupFileKind; text?: string } {
	if (data.subarray(0, 5).toString('latin1') === 'PGDMP') return { kind: 'pg-custom' };
	if (data.subarray(0, 4).equals(MONGO_MAGIC)) return { kind: 'mongo-archive' };
	if (data.subarray(0, 16).toString('latin1') === 'SQLite format 3\u0000') return { kind: 'sqlite' };
	const text = data.toString('utf8');
	if (/^--\s*PostgreSQL database dump/m.test(text) || /^SET client_encoding/m.test(text) || /pg_catalog\.set_config/.test(text)) return { kind: 'pg-plain', text };
	if (/^-- (MySQL|MariaDB) dump/m.test(text) || /^\/\*!40101 SET/m.test(text)) return { kind: 'mysql-sql', text };
	// Text without NUL bytes: some SQL file.
	if (text.length > 0 && !text.includes('\u0000') && /\b(create|insert|select|set|begin)\b/i.test(text)) return { kind: 'sql', text };
	return { kind: 'unknown' };
}

/** pg_restore -l: the header of a custom archive (database, versions) and its table data entries. */
function pgList(pgRestore: string, file: string): Promise<{ sourceDatabase?: string; sourceVersion?: string; dumpedBy?: string; createdAt?: string; tables?: number } | null> {
	return new Promise(resolve => {
		execFile(pgRestore, ['--list', file], { timeout: 20_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout) => {
			if (err && !stdout) return resolve(null);
			const get = (label: string): string | undefined => new RegExp(`^;\\s*${label}:\\s*(.+)$`, 'm').exec(stdout)?.[1]?.trim();
			const tables = stdout.split('\n').filter(l => /^\d+;.* TABLE DATA /.test(l)).length;
			resolve({ sourceDatabase: get('dbname'), sourceVersion: get('Dumped from database version'), dumpedBy: get('Dumped by pg_dump version'), createdAt: get('Archive created at'), tables });
		});
	});
}

export interface InspectResult extends BackupFileInfo {
	/** Tables with data in a PostgreSQL archive (for the progress). */
	tables?: number;
}

/** What kind of backup a file is, from its first bytes (and pg_restore -l for PostgreSQL archives). */
export async function inspectFile(file: string, pgRestore: string | null): Promise<InspectResult> {
	if (!path.isAbsolute(file)) throw new Error('The path must be absolute');
	const s = await stat(file);
	if (s.isDirectory()) {
		const toc = await stat(path.join(file, 'toc.dat')).catch(() => null);
		const kind: BackupFileKind = toc?.isFile() ? 'pg-directory' : 'unknown';
		const listed = kind === 'pg-directory' && pgRestore ? await pgList(pgRestore, file) : null;
		return { file, kind, gzip: false, size: 0, families: FAMILIES[kind], ...(listed ?? {}) };
	}
	let data = await head(file, 64 * 1024);
	const gzip = data[0] === 0x1f && data[1] === 0x8b;
	if (gzip) data = gunzipStart(data);
	const { kind, text } = kindOf(data);
	const info: InspectResult = { file, kind, gzip, size: s.size, families: FAMILIES[kind] };
	if (kind === 'pg-custom' && pgRestore) Object.assign(info, (await pgList(pgRestore, file)) ?? {});
	if (text && kind === 'pg-plain') {
		const from = /^-- Dumped from database version (.+)$/m.exec(text)?.[1];
		const by = /^-- Dumped by pg_dump version (.+)$/m.exec(text)?.[1];
		Object.assign(info, { ...(from ? { sourceVersion: from.trim() } : {}), ...(by ? { dumpedBy: by.trim() } : {}) });
	}
	if (text && kind === 'mysql-sql') {
		const server = /^-- Server version\s+(.+)$/m.exec(text)?.[1];
		const db = /^-- Host: .*Database: (.+)$/m.exec(text)?.[1];
		const by = /^-- (?:MySQL|MariaDB) dump .*$/m.exec(text)?.[0];
		Object.assign(info, { ...(server ? { sourceVersion: server.trim() } : {}), ...(db?.trim() ? { sourceDatabase: db.trim() } : {}), ...(by ? { dumpedBy: by.replace(/^--\s*/, '').trim() } : {}) });
	}
	return info;
}

/** A MySQL dump made with --databases names its databases and switches to them itself. */
export async function mysqlDumpDatabases(file: string, gzip: boolean): Promise<string[]> {
	let data = await head(file, 256 * 1024);
	if (gzip) data = gunzipStart(data);
	return [...data.toString('utf8').matchAll(/^USE `((?:[^`]|``)+)`;/gm)].map(m => m[1].replace(/``/g, '`'));
}
