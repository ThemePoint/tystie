import type { CliTool } from './cliTools';
import { baseOf, type PlatformId as DbEngine } from './platforms';
import type { OsPlatform } from './platform';

/**
 * Backup and restore with the databases' own tools (pg_dump, mysqldump, mongodump, …). Main finds the
 * tools, builds their command lines and runs them; the renderer only sees what they do (see main/backup).
 */

export const BACKUP_IPC = {
	TOOLS: 'backup:tools',
	PICK_TOOL: 'backup:pickTool',
	PICK_TARGET: 'backup:pickTarget',
	PICK_SOURCE: 'backup:pickSource',
	PREVIEW: 'backup:preview',
	START: 'backup:start',
	INSPECT: 'backup:inspect',
	DATABASES: 'backup:databases',
	RESTORE_PREVIEW: 'backup:restorePreview',
	RESTORE: 'backup:restore',
	CANCEL: 'backup:cancel',
	REVEAL: 'backup:reveal',
	/** main → renderer push: progress and end of a running job. */
	EVENT: 'backup:event',
} as const;

/** Platforms with a dump tool; everything else gets no backup entries. */
export type BackupFamily = 'postgres' | 'mysql' | 'mongodb' | 'sqlite';

export function backupFamily(of: DbEngine): BackupFamily | null {
	// TimescaleDB, Neon, Supabase, AlloyDB: pg_dump as for PostgreSQL.
	const engine = baseOf(of);
	if (engine === 'postgres') return 'postgres';
	if (engine === 'mysql') return 'mysql';
	if (engine === 'mongodb' || engine === 'documentdb') return 'mongodb';
	if (engine === 'sqlite') return 'sqlite';
	return null;
}

/** The external programs; a custom path can be set for each (Settings → Tools). */
export const DUMP_TOOLS = ['pg_dump', 'pg_restore', 'psql', 'mysqldump', 'mysql', 'mongodump', 'mongorestore'] as const;
export type DumpTool = (typeof DUMP_TOOLS)[number];
/** Custom paths of the dump tools and of the cloud CLIs (shared/cliTools), per device. */
export type ToolPaths = Partial<Record<DumpTool | CliTool, string>>;

export const TOOLS_OF: Record<Exclude<BackupFamily, 'sqlite'>, DumpTool[]> = {
	postgres: ['pg_dump', 'pg_restore', 'psql'],
	mysql: ['mysqldump', 'mysql'],
	mongodb: ['mongodump', 'mongorestore'],
};

/** Install commands per family and system, alternatives in order of preference. */
const PG: Record<OsPlatform, string[]> = {
	darwin: ['brew install libpq', 'brew install postgresql@17'],
	win32: ['winget install PostgreSQL.PostgreSQL.17', 'scoop install postgresql'],
	linux: ['sudo apt install postgresql-client', 'sudo dnf install postgresql'],
};
const MYSQL: Record<OsPlatform, string[]> = {
	darwin: ['brew install mysql-client', 'brew install mariadb'],
	win32: ['winget install Oracle.MySQL', 'scoop install mysql'],
	linux: ['sudo apt install mysql-client', 'sudo apt install mariadb-client', 'sudo dnf install mysql', 'sudo dnf install mariadb'],
};
/** Linux: from MongoDB's own package repository (see `installNote`). */
const MONGO: Record<OsPlatform, string[]> = {
	darwin: ['brew tap mongodb/brew', 'brew install mongodb-database-tools'],
	win32: ['winget install MongoDB.DatabaseTools'],
	linux: ['sudo apt install mongodb-database-tools', 'sudo dnf install mongodb-database-tools'],
};

/**
 * How to get a tool, per system: Homebrew on macOS, winget (scoop as alternative) on Windows, apt and
 * dnf on Linux. tystie never installs anything itself.
 */
export const INSTALL_HINTS: Record<OsPlatform, Record<DumpTool, string[]>> = Object.fromEntries(
	(['darwin', 'win32', 'linux'] as const).map(os => [os, { pg_dump: PG[os], pg_restore: PG[os], psql: PG[os], mysqldump: MYSQL[os], mysql: MYSQL[os], mongodump: MONGO[os], mongorestore: MONGO[os] }]),
) as Record<OsPlatform, Record<DumpTool, string[]>>;

/** What to know besides the commands (i18n `backup.installNotes`): the MongoDB tools are not in the Linux distributions. */
export const installNote = (tool: DumpTool, os: OsPlatform): 'mongoRepo' | null => (os === 'linux' && (tool === 'mongodump' || tool === 'mongorestore') ? 'mongoRepo' : null);

export interface ToolInfo {
	tool: DumpTool;
	/** The program that will run; null: none found. */
	path: string | null;
	/** First line of `--version`, e.g. `pg_dump (PostgreSQL) 18.1`. */
	version: string | null;
	/** Major version (PostgreSQL: 18, mysqldump: 8, MariaDB: 11, mongodump: 100). */
	major: number | null;
	/** mysqldump / mysql from MariaDB (other options than MySQL's). */
	mariadb?: boolean;
	/** Where it came from: the path set in the settings, or found. */
	source: 'custom' | 'found' | null;
	/** The custom path is set but unusable; then a found one is used (i18n `backup.settings.reasons`). */
	customError?: 'notAbsolute' | 'notFound' | 'noVersion';
	/** Other copies found, newest first (for the settings). */
	others: string[];
}

export type BackupScope = 'database' | 'schemas' | 'tables';
export type BackupContent = 'both' | 'schema' | 'data';
/** postgres: custom (-Fc) or plain SQL; mysql: SQL; mongodb: archive; sqlite: a copy of the file. */
export type BackupFormat = 'custom' | 'plain' | 'sql' | 'archive' | 'file';

export const BACKUP_FORMATS: Record<BackupFamily, BackupFormat[]> = {
	postgres: ['custom', 'plain'],
	mysql: ['sql'],
	mongodb: ['archive'],
	sqlite: ['file'],
};

/** Switches of a backup; which ones apply depends on the family (BACKUP_OPTIONS). */
export type BackupOption = 'noOwner' | 'noPrivileges' | 'clean' | 'gzip' | 'singleTransaction' | 'routines' | 'triggers' | 'events' | 'noTablespaces' | 'gtidOff';

export const BACKUP_OPTIONS: Record<BackupFamily, { id: BackupOption; default: boolean; formats?: BackupFormat[] }[]> = {
	postgres: [
		{ id: 'noOwner', default: false },
		{ id: 'noPrivileges', default: false },
		{ id: 'clean', default: false, formats: ['plain'] },
	],
	mysql: [
		{ id: 'singleTransaction', default: true },
		{ id: 'routines', default: true },
		{ id: 'triggers', default: true },
		{ id: 'events', default: false },
		{ id: 'noTablespaces', default: true },
		{ id: 'gtidOff', default: true },
		{ id: 'gzip', default: false },
	],
	mongodb: [{ id: 'gzip', default: true }],
	sqlite: [],
};

export interface TableRef {
	schema: string;
	table: string;
}

export interface BackupRequest {
	connectionId: string;
	scope: BackupScope;
	/** scope `schemas`: PostgreSQL schemas, MySQL / MongoDB databases. */
	schemas: string[];
	/** scope `tables`: tables (collections); MySQL and MongoDB: all in one database. */
	tables: TableRef[];
	format: BackupFormat;
	content: BackupContent;
	options: Partial<Record<BackupOption, boolean>>;
	/** Absolute path of the file to write. */
	file: string;
}

/** A message main hands to the renderer, translated there (i18n `backup.issues.<code>`). */
export interface BackupIssue {
	code: string;
	params?: Record<string, string | number>;
}

/** What a backup or restore would run, before it runs. */
export interface CommandPreview {
	/** The command line as a shell would show it, passwords masked; empty when it can not run. */
	command: string;
	tool: ToolInfo | null;
	/** Reasons it can not run (missing tool, version too old, unsupported login, …). */
	problems: BackupIssue[];
	/** Things to know that do not stop it. */
	notes: BackupIssue[];
}

/** Kinds of backup files tystie recognises. */
export type BackupFileKind = 'pg-custom' | 'pg-directory' | 'pg-plain' | 'mysql-sql' | 'sql' | 'mongo-archive' | 'sqlite' | 'unknown';

export interface BackupFileInfo {
	file: string;
	kind: BackupFileKind;
	/** gzip compressed (plain SQL, MongoDB archive). */
	gzip: boolean;
	size: number;
	/** Families that can restore it. */
	families: BackupFamily[];
	/** From the file's header where it has one (pg_restore -l, dump comments). */
	sourceDatabase?: string;
	sourceVersion?: string;
	dumpedBy?: string;
	createdAt?: string;
}

export interface RestoreRequest {
	connectionId: string;
	file: string;
	/** Target database (PostgreSQL, MySQL, MongoDB); '' for MongoDB: the databases named in the archive. */
	database: string;
	/** Creates the target database first when it does not exist (PostgreSQL, MySQL). */
	createDatabase: boolean;
	/** Drops what exists before restoring. */
	clean: boolean;
	singleTransaction: boolean;
	noOwner: boolean;
}

export type JobKind = 'backup' | 'restore';

export type BackupEvent =
	| {
			type: 'progress';
			jobId: string;
			elapsedMs: number;
			/** Bytes written (backup) or read from the file (restore). */
			bytes: number;
			/** Size of the file being restored. */
			totalBytes?: number;
			/** Objects done of those expected, where the tool's output tells. */
			done?: number;
			total?: number;
			/** Last line the tool wrote (verbose output). */
			line?: string;
	  }
	| {
			type: 'end';
			jobId: string;
			status: 'done' | 'failed' | 'cancelled';
			elapsedMs: number;
			/** Size of the written file (backup). */
			size?: number;
			file?: string;
			error?: string;
			/** The tool's last output lines, for a failure. */
			output?: string;
	  };

export interface JobStarted {
	jobId: string;
	command: string;
}

/** Major version in a version string: `PostgreSQL 17.2` → 17, `MariaDB 11.4.2` → 11. */
export function majorOf(version: string | null | undefined): number | null {
	const m = /(\d+)(?:\.\d+)*/.exec(version ?? '');
	return m ? Number(m[1]) : null;
}

/** Suggested file name for a backup. */
export function backupFileName(base: string, format: BackupFormat, gzip: boolean, now: Date = new Date()): string {
	const pad = (n: number): string => String(n).padStart(2, '0');
	const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
	const safe = (base || 'backup').replace(/[/\\:*?"<>|\s]+/g, '_').slice(0, 80);
	const ext = format === 'custom' ? 'dump' : format === 'plain' || format === 'sql' ? (gzip ? 'sql.gz' : 'sql') : format === 'archive' ? (gzip ? 'archive.gz' : 'archive') : 'sqlite';
	return `${safe}-${stamp}.${ext}`;
}

/** Names handed to a tool: present, not too long, no control characters. */
export function validName(name: unknown): name is string {
	// eslint-disable-next-line no-control-regex
	return typeof name === 'string' && name.length > 0 && name.length <= 255 && !/[\u0000-\u001f]/.test(name);
}
