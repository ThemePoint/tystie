import { execFile, execFileSync, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { normalizePlatform, type OsPlatform } from '../shared/platform';

/** The system main runs on. Prefer these over scattered `process.platform` checks. */
export const platform: OsPlatform = normalizePlatform(process.platform);
export const isMac = platform === 'darwin';
export const isWindows = platform === 'win32';
export const isLinux = platform === 'linux';

/** `~`, `~/…` and (on Windows) `~\…` as the shell would read them. Anything else stays as it is. */
export function expandHome(file: string): string {
	if (file === '~') return os.homedir();
	if (file.startsWith('~/') || (isWindows && file.startsWith('~\\'))) return path.join(os.homedir(), file.slice(2));
	return file;
}

/**
 * Stops a process and everything it started. macOS and Linux: the process group of a child spawned with
 * `detached: true` (negative PID), SIGTERM first and SIGKILL after `graceMs`. Windows has no process groups or
 * signals: `taskkill /T /F` ends the whole tree (e.g. gcloud.cmd → cmd.exe → python.exe). `sync` for the
 * `exit` handler, where nothing asynchronous runs any more.
 */
export function killProcessTree(proc: ChildProcess, options: { group?: boolean; graceMs?: number; sync?: boolean } = {}): void {
	const pid = proc.pid;
	if (!pid) return;
	if (isWindows && options.sync) {
		// While main exits (no event loop left): waits for taskkill.
		try {
			execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
		} catch {
			// Already gone.
		}
		return;
	}
	if (isWindows) {
		execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, err => {
			// Already gone, or taskkill missing: the direct child at least.
			if (err && proc.exitCode === null) proc.kill();
		});
		return;
	}
	const send = (signal: NodeJS.Signals): void => {
		try {
			if (options.group) process.kill(-pid, signal);
			else proc.kill(signal);
		} catch {
			// Already gone.
		}
	};
	send('SIGTERM');
	setTimeout(() => send('SIGKILL'), options.graceMs ?? 3000).unref();
}

/** Characters cmd.exe would read as syntax even inside quotes (`%VAR%`, `!VAR!`, `"`), or that end the line. */
const CMD_UNSAFE = /["%!\r\n\0]/;

/**
 * How to start `file` with `args` without a shell. Windows cannot start a `.cmd` / `.bat` (gcloud.cmd, az.cmd)
 * directly (Node refuses with EINVAL since the 2024 batch file fix), so these run through
 * `cmd.exe /d /s /c "…"`, every argument quoted. Arguments cmd.exe could still read as syntax are refused
 * instead of escaped. Elsewhere, and for `.exe`, the call is passed through unchanged.
 */
export function commandInvocation(file: string, args: readonly string[]): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
	if (!isWindows || !/\.(cmd|bat)$/i.test(file)) return { file, args: [...args] };
	for (const arg of [file, ...args]) if (CMD_UNSAFE.test(arg)) throw new Error('This argument cannot be passed to a Windows batch file safely');
	// A backslash before the closing quote would escape it: doubled, as the C runtime reads them.
	const quoted = [file, ...args].map(a => `"${a.replace(/(\\+)$/, '$1$1')}"`).join(' ');
	return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${quoted}"`], windowsVerbatimArguments: true };
}
