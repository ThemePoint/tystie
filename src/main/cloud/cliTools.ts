import { execFile } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLI_TOOLS, type CliTool, type CliToolInfo } from '../../shared/cliTools';
import type { ToolPaths } from '../../shared/backup';
import { commandInvocation, expandHome, isLinux, isWindows } from '../platform';

/**
 * Finds kubectl, aws, session-manager-plugin, gcloud and az. An app started from the Dock (or the Start
 * menu) gets a short PATH, so besides PATH the usual install places are searched (Homebrew, the Google
 * Cloud SDK, the AWS and Azure installers, winget, scoop, Chocolatey, snap). A path set in Settings → Tools
 * takes precedence, and its folder goes first on the PATH of every tool started, so helpers find it too
 * (aws → session-manager-plugin, kubectl → gke-gcloud-auth-plugin → gcloud).
 */

/** Windows: the Cloud SDK and the Azure CLI come as .cmd files. */
const namesOf = (tool: CliTool): string[] => (isWindows ? [`${tool}.exe`, `${tool}.cmd`] : [tool]);

/** Windows folders from environment variables; a variable that is not set drops the folder. */
function windowsDirs(): string[] {
	const env = process.env;
	const under = (base: string | undefined, ...parts: string[]): string[] => (base ? [path.win32.join(base, ...parts)] : []);
	const pf = env.ProgramFiles;
	const pf86 = env['ProgramFiles(x86)'];
	return [
		...under(env.LOCALAPPDATA, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin'),
		...under(pf86, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin'),
		...under(pf, 'Google', 'Cloud SDK', 'google-cloud-sdk', 'bin'),
		...under(pf, 'Amazon', 'AWSCLIV2'),
		...under(pf, 'Amazon', 'SessionManagerPlugin', 'bin'),
		...under(pf, 'Microsoft SDKs', 'Azure', 'CLI2', 'wbin'),
		...under(pf86, 'Microsoft SDKs', 'Azure', 'CLI2', 'wbin'),
		...under(env.USERPROFILE, '.azure-kubectl'),
		...under(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'),
		...under(env.USERPROFILE, 'scoop', 'shims'),
		...under(env.ProgramData, 'chocolatey', 'bin'),
	];
}

/** Install places searched after PATH. */
export function extraDirs(): string[] {
	if (isWindows) return windowsDirs();
	const home = os.homedir();
	if (isLinux)
		return [
			'/usr/local/bin',
			path.join(home, 'google-cloud-sdk/bin'),
			'/usr/lib/google-cloud-sdk/bin',
			'/usr/local/google-cloud-sdk/bin',
			'/usr/local/sessionmanagerplugin/bin',
			'/usr/local/aws-cli',
			path.join(home, '.local/bin'),
			'/home/linuxbrew/.linuxbrew/bin',
			path.join(home, '.linuxbrew/bin'),
			'/usr/bin',
			'/var/lib/snapd/snap/bin',
			'/snap/bin',
		];
	return [
		'/opt/homebrew/bin',
		'/usr/local/bin',
		path.join(home, 'google-cloud-sdk/bin'),
		'/opt/homebrew/share/google-cloud-sdk/bin',
		'/usr/local/share/google-cloud-sdk/bin',
		'/opt/homebrew/Caskroom/google-cloud-sdk/latest/google-cloud-sdk/bin',
		'/usr/local/Caskroom/google-cloud-sdk/latest/google-cloud-sdk/bin',
		'/usr/local/sessionmanagerplugin/bin',
		'/usr/local/aws-cli',
		path.join(home, '.local/bin'),
		'/usr/bin',
		'/snap/bin',
	];
}

/** Where the file dialog for an own tool path opens. */
export function toolPickerStart(): string {
	if (isWindows) return process.env.ProgramFiles || os.homedir();
	return isLinux ? '/usr/bin' : '/opt/homebrew/bin';
}

function executable(file: string): boolean {
	try {
		if (!statSync(file).isFile()) return false;
		accessSync(file, isWindows ? constants.F_OK : constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** A custom path as it can be used, or why not. */
function customPath(custom: string | undefined): { file?: string; error?: CliToolInfo['customError'] } {
	if (!custom?.trim()) return {};
	const file = expandHome(custom.trim());
	if (!path.isAbsolute(file)) return { error: 'notAbsolute' };
	return executable(file) ? { file } : { error: 'notFound' };
}

/** Folders to look in: PATH first, as a shell would, then the install places. */
const searchDirs = (): string[] => [...new Set([...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean), ...extraDirs()])];

/** Every copy of a tool, in order of preference; the same program under two links counts once. */
function findAll(tool: CliTool): string[] {
	const found: string[] = [];
	const seen = new Set<string>();
	for (const dir of searchDirs())
		for (const name of namesOf(tool)) {
			const file = path.join(dir, name);
			if (!executable(file)) continue;
			let real = file;
			try {
				real = realpathSync(file);
			} catch {
				// Keep the link's own path.
			}
			if (seen.has(real)) continue;
			seen.add(real);
			found.push(file);
		}
	return found;
}

/** Where the tool is: the custom path when usable, else the first found. Cheap (no program runs). */
export function locate(tool: CliTool, paths: ToolPaths): { path: string | null; source: CliToolInfo['source']; customError?: CliToolInfo['customError']; others: string[] } {
	const custom = customPath(paths[tool]);
	const all = findAll(tool);
	if (custom.file) return { path: custom.file, source: 'custom', others: all.filter(f => f !== custom.file) };
	const extra = custom.error ? { customError: custom.error } : {};
	return all[0] ? { path: all[0], source: 'found', others: all.slice(1), ...extra } : { path: null, source: null, others: [], ...extra };
}

/** PATH for the tools: the folders of custom paths first, then PATH, then the install places. */
export function cliPath(paths: ToolPaths): string {
	const custom = CLI_TOOLS.map(tool => customPath(paths[tool]).file)
		.filter((f): f is string => !!f)
		.map(f => path.dirname(f));
	return [...new Set([...custom, ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean), ...extraDirs()])].join(path.delimiter);
}

/** The command to start: the located program, else its plain name (which then fails with ENOENT). */
export const commandOf = (tool: CliTool, paths: ToolPaths): string => locate(tool, paths).path ?? tool;

// ---- versions ----

const VERSION_ARGS: Record<CliTool, string[]> = {
	kubectl: ['version', '--client'],
	aws: ['--version'],
	'session-manager-plugin': ['--version'],
	gcloud: ['--version'],
	az: ['version', '--output', 'json'],
};

/** The version as one short line, from what `VERSION_ARGS` printed. */
export function parseVersion(tool: CliTool, output: string): string | null {
	const lines = output
		.split('\n')
		.map(l => l.trim())
		.filter(Boolean);
	if (tool === 'kubectl') {
		// `Client Version: v1.31.2`; old ones: `Client Version: version.Info{Major:"1", …, GitVersion:"v1.25.0", …}`.
		const v = /GitVersion:"(v[^"]+)"/.exec(output)?.[1] ?? /Client Version:\s*(v?[\d.]+\S*)/.exec(output)?.[1];
		return v ? `Client Version: ${v}` : null;
	}
	if (tool === 'az') {
		try {
			const cli = (JSON.parse(output) as Record<string, unknown>)['azure-cli'];
			if (typeof cli === 'string') return `azure-cli ${cli}`;
		} catch {
			// Not JSON: `azure-cli 2.67.0 *` from az --version.
		}
		return lines.find(l => /^azure-cli\s/.test(l))?.replace(/\s+\*$/, '') ?? null;
	}
	if (tool === 'gcloud') return lines.find(l => /^Google Cloud SDK\b/.test(l)) ?? null;
	// `aws-cli/2.17.0 Python/3.11.9 Darwin/24.0.0 source/arm64`: the first part is the version.
	if (tool === 'aws') return lines.find(l => /^aws-cli\//.test(l))?.split(/\s+/)[0] ?? null;
	return lines.find(l => /^\d+(\.\d+)+$/.test(l)) ?? null;
}

/** Cache of what the version command said, by path (asked again after "Search again" in the settings). */
const versions = new Map<string, Promise<string | null>>();

function askVersion(tool: CliTool, file: string, paths: ToolPaths): Promise<string | null> {
	return new Promise(resolve => {
		const env = { ...cliEnv(paths), LC_ALL: 'C', AZURE_CORE_COLLECT_TELEMETRY: 'false' };
		// gcloud and az are Python programs and start slowly.
		const timeout = tool === 'gcloud' || tool === 'az' ? 20_000 : 8000;
		// gcloud.cmd and az.cmd on Windows run through cmd.exe with checked arguments (see platform.ts).
		let run: ReturnType<typeof commandInvocation>;
		try {
			run = commandInvocation(file, VERSION_ARGS[tool]);
		} catch {
			return resolve(null);
		}
		execFile(run.file, run.args, { timeout, windowsHide: true, env, windowsVerbatimArguments: run.windowsVerbatimArguments }, (_err, stdout, stderr) => resolve(parseVersion(tool, `${stdout}\n${stderr}`)));
	});
}

export async function cliToolInfo(tool: CliTool, paths: ToolPaths): Promise<CliToolInfo> {
	const where = locate(tool, paths);
	if (!where.path) return { tool, path: null, version: null, source: null, others: [], ...(where.customError ? { customError: where.customError } : {}) };
	if (!versions.has(where.path)) versions.set(where.path, askVersion(tool, where.path, paths));
	const version = await versions.get(where.path)!;
	return { tool, path: where.path, version: version ?? null, source: where.source, others: where.others, ...(where.customError ? { customError: where.customError } : {}) };
}

export const listCliTools = (paths: ToolPaths): Promise<CliToolInfo[]> => Promise.all(CLI_TOOLS.map(tool => cliToolInfo(tool, paths)));

export const forgetCliVersions = (): void => versions.clear();

// ---- for the callers ----

/** Environment of a tool: the PATH above, no prompts, colours or pagers. */
export function cliEnv(paths: ToolPaths): NodeJS.ProcessEnv {
	return { ...process.env, PATH: cliPath(paths), CLOUDSDK_CORE_DISABLE_PROMPTS: '1', AWS_PAGER: '' };
}
