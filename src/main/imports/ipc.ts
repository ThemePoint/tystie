import { BrowserWindow, dialog, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { CATEGORY_COLORS, CATEGORY_NAME_MAX, EXPORT_PASSWORD_MIN, IPC, type Connection, type EnvironmentDef, type ExportRequest, type ExportResult, type ImportOptions, type ImportResult, type ImportTarget } from '../../shared/ipc';
import {
	CLOUD_IMPORT_PROVIDERS,
	CLOUD_SCAN_MAX_SCOPES,
	EXPORT_FORMAT,
	parseAny,
	type CloudImportProvider,
	type CloudImportStatus,
	parseDataGrip,
	parseDbeaver,
	type ImportCandidate,
	type ImportSource,
	type SealedSecrets,
} from '../../shared/importers';
import { seal, unseal } from './sealed';
import { cloudScan, cloudStatus } from './cloud';
import { getPlatform } from '../../shared/platforms';
import { connectionSchema, environmentSchema } from '../storage/schema';
import { getVaultData, secretKeys, updateVaultData } from '../storage/vaultStore';
import log from '../logger';

/**
 * Importing data sources from DataGrip & co. Files are read only from the tools' known places or a
 * file the user picks; nothing is written there. The log names counts, never hosts or names.
 */
const MAX_FILE = 5 * 1024 * 1024;
const short = (path: string): string => (path.startsWith(homedir()) ? `~${path.slice(homedir().length)}` : path);

async function readText(path: string): Promise<string | null> {
	try {
		const info = await stat(path);
		if (!info.isFile() || info.size > MAX_FILE) return null;
		return await readFile(path, 'utf8');
	} catch {
		return null;
	}
}

/** Newest first: config folders of JetBrains IDEs (DataGrip2025.2, IntelliJIdea2025.1, …). */
async function jetbrainsDirs(): Promise<string[]> {
	const base = process.platform === 'darwin' ? join(homedir(), 'Library/Application Support/JetBrains') : process.platform === 'win32' ? join(process.env.APPDATA ?? '', 'JetBrains') : join(homedir(), '.config/JetBrains');
	try {
		const names = (await readdir(base)).filter(n => /^(DataGrip|IntelliJIdea|IdeaIC|PyCharm|WebStorm|PhpStorm|GoLand|Rider|RubyMine|CLion)\d/.test(n));
		// Only the newest version of each product: older ones are usually copies.
		const newest = new Map<string, string>();
		for (const name of names.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
			const product = name.replace(/[\d.]+$/, '');
			if (!newest.has(product)) newest.set(product, name);
		}
		return [...newest.values()].map(n => join(base, n));
	} catch {
		return [];
	}
}

/** Most recent projects looked at per IDE: JetBrains keeps most data sources per project, not globally. */
const MAX_PROJECTS = 40;

/** Project folders an IDE opened lately (`options/recentProjects.xml`), newest first. */
async function recentProjects(dir: string): Promise<string[]> {
	const xml = await readText(join(dir, 'options/recentProjects.xml'));
	if (!xml) return [];
	const unescape = (v: string): string =>
		v
			.replace(/&amp;/g, '&')
			.replace(/&quot;/g, '"')
			.replace(/&apos;/g, "'")
			.replace(/&lt;/g, '<')
			.replace(/&gt;/g, '>');
	// Newer IDEs: <entry key="$USER_HOME$/…"> in "additionalInfo"; older ones: <option value="…"/> in "recentPaths".
	const keys = [...xml.matchAll(/<entry key="([^"]+)"/g), ...xml.matchAll(/<option value="([^"]+)"\s*\/>/g)].map(m => unescape(m[1]).replace('$USER_HOME$', homedir()));
	return [...new Set(keys)].filter(p => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)).reverse();
}

/** The IDE's name with a space before its version: "PhpStorm2025.2" → "PhpStorm 2025.2". */
const ideLabel = (dir: string): string => basename(dir).replace(/^(\D+)/, '$1 ');

async function detect(): Promise<ImportSource[]> {
	const sources: ImportSource[] = [];
	const seenProjects = new Set<string>();
	for (const dir of await jetbrainsDirs()) {
		// Global data sources (DataGrip keeps them here; other IDEs when "global" is ticked).
		const file = join(dir, 'options/dataSources.xml');
		const xml = await readText(file);
		if (xml) {
			const parsed = parseDataGrip(xml, (await readText(join(dir, 'options/dataSources.local.xml'))) ?? '');
			if (parsed.candidates.length || parsed.skipped) sources.push({ ...parsed, label: ideLabel(dir), path: short(file) });
		}
		// Data sources of the projects this IDE opened lately (PhpStorm, IntelliJ, WebStorm, …), as one
		// source per IDE: each connection carries its project as folder ("as in the source" → a category
		// per project). The same database in several projects is listed once.
		const ide = ideLabel(dir).replace(/\s[\d.]+$/, '');
		const merged: ImportCandidate[] = [];
		const seen = new Set<string>();
		let skipped = 0;
		let projects = 0;
		for (const project of (await recentProjects(dir)).slice(0, MAX_PROJECTS)) {
			if (seenProjects.has(project)) continue;
			seenProjects.add(project);
			const projectXml = await readText(join(project, '.idea/dataSources.xml'));
			if (!projectXml) continue;
			const parsed = parseDataGrip(projectXml, (await readText(join(project, '.idea/dataSources.local.xml'))) ?? '');
			if (!parsed.candidates.length && !parsed.skipped) continue;
			projects++;
			skipped += parsed.skipped;
			for (const c of parsed.candidates) {
				const same = [c.engine, c.filePath ?? '', (c.host ?? '').toLowerCase(), c.port ?? '', c.database, c.user].join('|');
				if (seen.has(same)) continue;
				seen.add(same);
				merged.push({ ...c, key: `${projects}:${c.key}`, folder: basename(project) });
			}
		}
		if (merged.length || skipped) sources.push({ tool: 'datagrip', candidates: merged, skipped, label: `${ide} projects`, path: '', projects: { ide, count: projects } });
	}
	const dbeaver =
		process.platform === 'darwin'
			? join(homedir(), 'Library/DBeaverData/workspace6/General/.dbeaver')
			: process.platform === 'win32'
				? join(process.env.APPDATA ?? '', 'DBeaverData/workspace6/General/.dbeaver')
				: join(homedir(), '.local/share/DBeaverData/workspace6/General/.dbeaver');
	try {
		for (const name of (await readdir(dbeaver)).filter(n => /^data-sources.*\.json$/.test(n))) {
			const text = await readText(join(dbeaver, name));
			if (!text) continue;
			try {
				const parsed = parseDbeaver(text);
				if (parsed.candidates.length || parsed.skipped) sources.push({ ...parsed, label: 'DBeaver', path: short(join(dbeaver, name)) });
			} catch {
				// Not a DBeaver file after all.
			}
		}
	} catch {
		// No DBeaver workspace.
	}
	return sources;
}

const LABELS: Record<ImportSource['tool'], string> = { datagrip: 'DataGrip', dbeaver: 'DBeaver', pgadmin: 'pgAdmin', url: 'URL', querynook: 'tystie', cloud: 'Cloud' };

/** A candidate as a stored connection; null when it does not make a valid one. */
function toConnection(c: ImportCandidate, categoryId: string | null): Connection | null {
	const platform = getPlatform(c.engine);
	const connection = {
		id: randomUUID(),
		name: (c.name || c.host || 'Connection').slice(0, 100),
		engine: c.engine,
		categoryId,
		favorite: false,
		auth: c.auth ?? (platform.kind === 'file' ? 'none' : 'password'),
		database: c.database ?? '',
		user: c.user ?? '',
		...(platform.kind === 'file' ? { filePath: c.filePath } : c.host ? { host: c.host, port: c.port } : {}),
		...(c.cloud ? { cloud: c.cloud } : {}),
		...(c.proxy ? { proxy: c.proxy } : {}),
		...(c.params && Object.keys(c.params).length ? { params: c.params } : {}),
		...(c.environment ? { environment: c.environment } : {}),
		...(c.readOnly ? { readOnly: true } : {}),
	};
	const parsed = connectionSchema.safeParse(connection);
	return parsed.success ? (parsed.data as Connection) : null;
}

export function registerImportIpc(): void {
	ipcMain.handle(IPC.IMPORT_DETECT, (): Promise<ImportSource[]> => detect());

	// Cloud: the scope names from the last status (labels for the folders) are kept per provider.
	const scopeLabels = new Map<CloudImportProvider, Map<string, string>>();
	const isProvider = (v: unknown): v is CloudImportProvider => (CLOUD_IMPORT_PROVIDERS as readonly unknown[]).includes(v);
	ipcMain.handle(IPC.IMPORT_CLOUD_STATUS, async (_e, provider: unknown): Promise<CloudImportStatus> => {
		if (!isProvider(provider)) throw new Error('Unknown cloud');
		const status = await cloudStatus(provider);
		scopeLabels.set(provider, new Map(status.scopes.map(s => [s.id, s.label])));
		return status;
	});
	ipcMain.handle(IPC.IMPORT_CLOUD_SCAN, (_e, request: unknown): Promise<ImportSource> => {
		const r = (request ?? {}) as Partial<{ provider: unknown; scopes: unknown; region: unknown }>;
		if (!isProvider(r.provider)) throw new Error('Unknown cloud');
		// Values become CLI arguments (never a shell): plain names only, so none can pass for an option.
		const plain = (v: unknown): v is string => typeof v === 'string' && /^[\w.@:*-]{0,200}$/.test(v) && !v.startsWith('-');
		const scopes = Array.isArray(r.scopes) ? r.scopes.filter(plain).slice(0, CLOUD_SCAN_MAX_SCOPES) : [];
		if (!scopes.length && r.provider !== 'aws') throw new Error('Nothing to search');
		if (r.region !== undefined && !plain(r.region)) throw new Error('Unknown region');
		return cloudScan({ provider: r.provider, scopes: scopes.length ? scopes : [''], region: r.region as string | undefined }, scopeLabels.get(r.provider) ?? new Map());
	});

	ipcMain.handle(IPC.IMPORT_FILE, async (e): Promise<ImportSource | null> => {
		const win = BrowserWindow.fromWebContents(e.sender);
		const options: Electron.OpenDialogOptions = {
			properties: ['openFile', 'showHiddenFiles'],
			filters: [
				{ name: 'dataSources.xml, data-sources.json, servers.json', extensions: ['xml', 'json', 'txt'] },
				{ name: '*', extensions: ['*'] },
			],
		};
		const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
		const file = result.canceled ? undefined : result.filePaths[0];
		if (!file) return null;
		const text = await readText(file);
		if (text === null) throw new Error('The file can not be read (or is larger than 5 MB)');
		// A DataGrip project keeps the user names next to it.
		const local = /dataSources\.xml$/.test(file) ? ((await readText(join(dirname(file), 'dataSources.local.xml'))) ?? '') : '';
		const parsed = parseAny(text, local);
		if (!parsed) throw new Error('No data sources found in this file');
		return { ...parsed, label: LABELS[parsed.tool], path: short(file) };
	});

	ipcMain.handle(IPC.IMPORT_TEXT, (_e, text: unknown): ImportSource | null => {
		if (typeof text !== 'string' || text.length > MAX_FILE) return null;
		const parsed = parseAny(text);
		return parsed ? { ...parsed, label: LABELS[parsed.tool], path: '' } : null;
	});

	// Export: the chosen connections as JSON. Hosts, users and names are plain text; passwords and
	// other secrets only go in when the user sets a file password, and then sealed with it.
	ipcMain.handle(IPC.EXPORT_CONNECTIONS, async (e, request: unknown): Promise<ExportResult | null> => {
		const r = request as ExportRequest | null;
		if (!r || !Array.isArray(r.ids) || !r.ids.every(id => typeof id === 'string')) throw new Error('Unknown export');
		if (r.password !== null && (typeof r.password !== 'string' || r.password.length < EXPORT_PASSWORD_MIN)) throw new Error(`The file password needs at least ${EXPORT_PASSWORD_MIN} characters`);
		const { connections, categories, environments, secrets } = getVaultData();
		const wanted = new Set(r.ids);
		const chosen = connections.filter(c => wanted.has(c.id));
		if (!chosen.length) throw new Error('No connections chosen');
		const categoryOf = new Map(categories.map(c => [c.id, c]));

		// Secrets per connection, by the part of their key after `connection:<id>:` (password, …).
		const sealedValues: Record<string, Record<string, string>> = {};
		const out = chosen.map((c, i) => {
			let secret: string | undefined;
			if (r.password) {
				const prefix = secretKeys.connectionPrefix(c.id);
				const own = Object.fromEntries(
					Object.entries(secrets)
						.filter(([key, value]) => key.startsWith(prefix) && typeof value === 'string' && value)
						.map(([key, value]) => [key.slice(prefix.length), value as string]),
				);
				if (Object.keys(own).length) sealedValues[(secret = `s${i}`)] = own;
			}
			return {
				name: c.name,
				engine: c.engine,
				...(c.categoryId && categoryOf.has(c.categoryId) ? { category: categoryOf.get(c.categoryId)?.name } : {}),
				auth: c.auth,
				host: c.host,
				port: c.port,
				database: c.database,
				user: c.user,
				filePath: c.filePath,
				params: c.params,
				environment: c.environment,
				readOnly: c.readOnly || undefined,
				cloud: c.cloud,
				proxy: c.proxy,
				...(secret ? { secret } : {}),
			};
		});
		const usedCategories = categories.filter(cat => chosen.some(c => c.categoryId === cat.id)).map(cat => ({ name: cat.name, color: cat.color }));
		const usedEnvironments = environments.filter(env => chosen.some(c => c.environment === env.id));
		const withSecrets = Object.keys(sealedValues).length;

		const win = BrowserWindow.fromWebContents(e.sender);
		const stamp = new Date().toISOString().slice(0, 10);
		const options: Electron.SaveDialogOptions = { defaultPath: `tystie-connections-${stamp}.json`, filters: [{ name: 'tystie Connections', extensions: ['json'] }] };
		const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
		if (result.canceled || !result.filePath) return null;
		const file = {
			format: EXPORT_FORMAT,
			version: 2,
			exportedAt: new Date().toISOString(),
			categories: usedCategories,
			environments: usedEnvironments,
			connections: out,
			...(r.password && withSecrets ? { secrets: await seal(sealedValues, r.password) } : {}),
		};
		await writeFile(result.filePath, JSON.stringify(file, null, '\t'), { encoding: 'utf8', mode: 0o600 });
		log.info(`Export: ${out.length} connections written, ${withSecrets} with sealed secrets`);
		return { count: out.length, withSecrets, path: short(result.filePath) };
	});

	// Whether a password opens a file's sealed secrets (the import dialog asks before importing).
	ipcMain.handle(IPC.IMPORT_UNLOCK, async (_e, sealed: unknown, password: unknown): Promise<boolean> => {
		if (!sealed || typeof sealed !== 'object' || typeof password !== 'string' || !password) return false;
		return (await unseal(sealed as SealedSecrets, password)) !== null;
	});

	ipcMain.handle(IPC.IMPORT_CREATE, async (_e, candidates: unknown, options: unknown): Promise<ImportResult> => {
		const list = Array.isArray(candidates) ? (candidates as ImportCandidate[]).slice(0, 1000) : [];
		const o = (options ?? {}) as Partial<ImportOptions>;
		const target: ImportTarget = o.target?.kind === 'category' || o.target?.kind === 'source' || o.target?.kind === 'none' ? o.target : { kind: 'none' };
		// Sealed secrets: opened once here; a wrong password imports without them (the dialog checked it before).
		const opened = o.secrets?.sealed && typeof o.secrets.password === 'string' ? await unseal<Record<string, Record<string, string>>>(o.secrets.sealed, o.secrets.password) : null;
		const fileEnvironments = (Array.isArray(o.environments) ? o.environments : []).map(env => environmentSchema.safeParse(env)).flatMap(p => (p.success ? [p.data as EnvironmentDef] : []));

		let created = 0;
		let createdCategories = 0;
		let createdEnvironments = 0;
		let withSecrets = 0;
		const data = updateVaultData(d => {
			const fixedCategory = target.kind === 'category' && d.categories.some(c => c.id === target.id) ? target.id : null;
			/** "As in the source": the category of that name, created when missing. */
			const categoryFor = (candidate: ImportCandidate): string | null => {
				if (target.kind !== 'source') return fixedCategory;
				const name = candidate.folder?.trim().slice(0, CATEGORY_NAME_MAX);
				if (!name) return null;
				const found = d.categories.find(c => c.name.toLowerCase() === name.toLowerCase());
				if (found) return found.id;
				const color = candidate.folderColor && (CATEGORY_COLORS as readonly string[]).includes(candidate.folderColor) ? candidate.folderColor : CATEGORY_COLORS[d.categories.length % CATEGORY_COLORS.length];
				const category = { id: randomUUID(), name, color };
				d.categories.push(category);
				createdCategories++;
				return category.id;
			};
			for (const candidate of list) {
				// An environment the file brings along and this account does not have yet.
				if (candidate.environment && !d.environments.some(env => env.id === candidate.environment)) {
					const env = fileEnvironments.find(f => f.id === candidate.environment);
					if (env) {
						d.environments.push(env);
						createdEnvironments++;
					}
				}
				const connection = toConnection(candidate, categoryFor(candidate));
				if (!connection) continue;
				d.connections.push(connection);
				let gotSecret = false;
				if (connection.auth === 'password' && typeof candidate.password === 'string' && candidate.password) {
					d.secrets[secretKeys.connectionPassword(connection.id)] = candidate.password;
					gotSecret = true;
				}
				const own = candidate.secretRef ? opened?.[candidate.secretRef] : undefined;
				if (own && typeof own === 'object') {
					for (const [part, value] of Object.entries(own)) {
						if (typeof value === 'string' && /^[\w.-]{1,40}$/.test(part)) d.secrets[secretKeys.connectionPrefix(connection.id) + part] = value;
					}
					gotSecret = true;
				}
				if (gotSecret) withSecrets++;
				created++;
			}
		});
		log.info(`Import: ${created} of ${list.length} connections created (${createdCategories} categories, ${createdEnvironments} environments, ${withSecrets} with secrets)`);
		return { connections: data.connections, created, skipped: list.length - created, createdCategories, createdEnvironments, withSecrets };
	});
}
