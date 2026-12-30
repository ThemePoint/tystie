import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DUMP_TOOLS, majorOf, type DumpTool, type ToolInfo, type ToolPaths } from '../../shared/backup';
import { expandHome, isLinux, isWindows } from '../platform';

/**
 * Finds pg_dump, mysqldump, mongodump and friends. An app started from the Dock gets a short PATH, so
 * besides PATH the usual install places are searched: Homebrew (also its keg-only formulas such as
 * libpq or postgresql@16), Postgres.app, the MySQL installer and the MongoDB database tools. Windows:
 * the installers' folders in Program Files, winget, scoop and Chocolatey. Linux: the distributions'
 * folders (Debian's /usr/lib/postgresql/<v>, the PGDG packages' /usr/pgsql-<v>) and Linuxbrew.
 */

const exe = (name: string): string => (isWindows ? `${name}.exe` : name);

/** Names a tool can go by: MariaDB ships mariadb-dump and mariadb next to (or instead of) the MySQL names (Windows: mariadb-dump.exe, mariadb.exe). */
const ALIASES: Partial<Record<DumpTool, string[]>> = { mysqldump: ['mysqldump', 'mariadb-dump'], mysql: ['mysql', 'mariadb'] };
const namesOf = (tool: DumpTool): string[] => ALIASES[tool] ?? [tool];

/** Keg-only Homebrew formulas whose bin folder is not linked into the prefix. */
const KEGS = /^(postgresql(@\d+)?|libpq(@\d+)?|mysql(@[\d.]+)?|mysql-client(@[\d.]+)?|mariadb(@[\d.]+)?|mongodb-database-tools)$/;

async function listDir(dir: string): Promise<string[]> {
	try {
		return await readdir(dir);
	} catch {
		return [];
	}
}

/** Folders to look in, in order of preference (PATH first, as a shell would). */
async function searchDirs(): Promise<string[]> {
	const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
	if (!isWindows) {
		// Linux: Linuxbrew first, it is what the user installed on purpose.
		const prefixes = isLinux ? ['/home/linuxbrew/.linuxbrew', path.join(os.homedir(), '.linuxbrew'), '/usr/local'] : ['/opt/homebrew', '/usr/local'];
		for (const prefix of prefixes) {
			dirs.push(`${prefix}/bin`);
			for (const name of (await listDir(`${prefix}/opt`)).filter(n => KEGS.test(n))) dirs.push(`${prefix}/opt/${name}/bin`);
		}
		const pgApp = '/Applications/Postgres.app/Contents/Versions';
		for (const v of await listDir(pgApp)) dirs.push(`${pgApp}/${v}/bin`);
		dirs.push('/usr/local/mysql/bin', '/usr/bin', '/usr/local/pgsql/bin');
		for (const v of await listDir('/usr/lib/postgresql')) dirs.push(`/usr/lib/postgresql/${v}/bin`);
		// PostgreSQL's own RPMs (Fedora, RHEL): /usr/pgsql-17/bin.
		if (isLinux) for (const name of (await listDir('/usr')).filter(n => /^pgsql-\d+(\.\d+)?$/.test(n))) dirs.push(`/usr/${name}/bin`);
	} else {
		const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
		for (const v of await listDir(path.join(pf, 'PostgreSQL'))) dirs.push(path.join(pf, 'PostgreSQL', v, 'bin'));
		for (const v of await listDir(path.join(pf, 'MySQL'))) dirs.push(path.join(pf, 'MySQL', v, 'bin'));
		for (const v of await listDir(path.join(pf, 'MariaDB'))) dirs.push(path.join(pf, 'MariaDB', v, 'bin'));
		// The MariaDB installer's own folder: `MariaDB 11.4\bin`.
		for (const name of (await listDir(pf)).filter(n => /^MariaDB \d/i.test(n))) dirs.push(path.join(pf, name, 'bin'));
		for (const v of await listDir(path.join(pf, 'MongoDB', 'Tools'))) dirs.push(path.join(pf, 'MongoDB', 'Tools', v, 'bin'));
		// MySQL\<product> above covers `MySQL Server 8.4\bin` and `MySQL Shell 8.4\bin` alike.
		const env = process.env;
		if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
		if (env.USERPROFILE) dirs.push(path.join(env.USERPROFILE, 'scoop', 'shims'));
		if (env.ProgramData) dirs.push(path.join(env.ProgramData, 'chocolatey', 'bin'));
	}
	return [...new Set(dirs)];
}

async function executable(file: string): Promise<boolean> {
	try {
		const s = await stat(file);
		if (!s.isFile()) return false;
		await access(file, isWindows ? constants.F_OK : constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** First line of `--version`; null when the program does not answer like one of these tools. */
export function toolVersion(file: string): Promise<string | null> {
	return new Promise(resolve => {
		execFile(file, ['--version'], { timeout: 5000, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout, stderr) => {
			const line = `${stdout}\n${stderr}`
				.split('\n')
				.map(l => l.trim())
				.find(Boolean);
			resolve(err && !line ? null : (line ?? null));
		});
	});
}

/** Version number of a tool from its `--version` line (mongodump: `mongodump version: 100.9.4`). */
function parsedVersion(tool: DumpTool, line: string): { major: number | null; mariadb: boolean } {
	const mariadb = /mariadb/i.test(line);
	if (tool === 'mysqldump' || tool === 'mysql') {
		// `mysqldump  Ver 8.4.3 for macos…`, `mysqldump from 11.4.2-MariaDB`, `mariadb-dump from 11.4.2-MariaDB`,
		// old MariaDB: `mysqldump  Ver 10.19 Distrib 10.11.6-MariaDB`.
		const distrib = /Distrib ([\d.]+)/.exec(line)?.[1];
		const from = /from ([\d.]+)/.exec(line)?.[1];
		const ver = /Ver ([\d.]+)/.exec(line)?.[1];
		return { major: majorOf(distrib ?? from ?? ver), mariadb };
	}
	if (tool === 'mongodump' || tool === 'mongorestore') return { major: majorOf(/version:?\s*r?([\d.]+)/i.exec(line)?.[1]), mariadb };
	return { major: majorOf(/\)\s*([\d.]+)/.exec(line)?.[1] ?? line), mariadb };
}

interface Found {
	path: string;
	version: string;
	major: number | null;
	mariadb: boolean;
}

/** Cache of what --version said, by path (asked again after "Search again" in the settings). */
const versions = new Map<string, Promise<string | null>>();

async function probe(tool: DumpTool, file: string): Promise<Found | null> {
	if (!(await executable(file))) return null;
	// By the name it was found under: links to one program can act differently by their name.
	if (!versions.has(file)) versions.set(file, toolVersion(file));
	const version = await versions.get(file);
	if (!version) return null;
	return { path: file, version, ...parsedVersion(tool, version) };
}

async function findAll(tool: DumpTool): Promise<Found[]> {
	const found: Found[] = [];
	const seen = new Set<string>();
	for (const dir of await searchDirs()) {
		for (const name of namesOf(tool)) {
			const file = path.join(dir, exe(name));
			const real = await realpath(file).catch(() => null);
			if (!real || seen.has(real)) continue;
			seen.add(real);
			const hit = await probe(tool, file);
			if (hit) found.push(hit);
		}
	}
	return found;
}

/**
 * The copy to use: pg_dump must be at least the server's major version, and a newer one can still
 * dump older servers, so the PostgreSQL tools are taken newest first. Others: the first found.
 * `prefer`: MariaDB servers get MariaDB's client where there is one, MySQL servers MySQL's.
 */
function pick(tool: DumpTool, found: Found[], prefer?: { mariadb?: boolean }): Found[] {
	const list = [...found];
	if (tool === 'pg_dump' || tool === 'pg_restore' || tool === 'psql') list.sort((a, b) => (b.major ?? 0) - (a.major ?? 0));
	if (prefer?.mariadb !== undefined) list.sort((a, b) => Number(b.mariadb === prefer.mariadb) - Number(a.mariadb === prefer.mariadb));
	return list;
}

/** A tool as it will be used: the custom path when set and usable, else the best one found. */
export async function resolveTool(tool: DumpTool, custom: string | undefined, prefer?: { mariadb?: boolean }): Promise<ToolInfo> {
	const all = pick(tool, await findAll(tool), prefer);
	const others = all.map(f => f.path);
	let customError: ToolInfo['customError'];
	if (custom?.trim()) {
		const file = expandHome(custom.trim());
		if (!path.isAbsolute(file)) customError = 'notAbsolute';
		else {
			const hit = await probe(tool, file);
			if (hit) return { tool, path: hit.path, version: hit.version, major: hit.major, mariadb: hit.mariadb, source: 'custom', others };
			customError = (await executable(file)) ? 'noVersion' : 'notFound';
		}
	}
	const best = all[0];
	if (!best) return { tool, path: null, version: null, major: null, source: null, others, ...(customError ? { customError } : {}) };
	return { tool, path: best.path, version: best.version, major: best.major, mariadb: best.mariadb, source: 'found', others: others.slice(1), ...(customError ? { customError } : {}) };
}

/** Every tool (for the settings). */
export async function listTools(paths: ToolPaths): Promise<ToolInfo[]> {
	return Promise.all(DUMP_TOOLS.map(tool => resolveTool(tool, paths[tool])));
}

/** Forgets cached versions (after the user installed or chose another program). */
export const forgetVersions = (): void => versions.clear();

/** Home folder for messages, as `~`. */
export const tildify = (file: string): string => (file.startsWith(os.homedir()) ? `~${file.slice(os.homedir().length)}` : file);
