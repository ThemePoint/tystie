import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { toolEnv } from './toolEnv';
import { commandInvocation, isWindows, killProcessTree } from '../platform';

/**
 * A tunnel opened by a command line tool that listens on a local port by itself (`aws ssm start-session`,
 * `gcloud compute start-iap-tunnel`). The tool runs with an argument array, never through a shell, in its
 * own process group, so stopping it also stops what it started (session-manager-plugin, gcloud's Python).
 * It counts as open once the local port accepts connections. If it ends later it is started again on the
 * same local port.
 */

const READY_TIMEOUT_MS = 30_000;
const POLL_MS = 250;
const RESTART_DELAYS_MS = [500, 1000, 2000, 5000, 10_000, 30_000];
/** Restarts in a row before giving up (expired logins would otherwise be retried for ever). */
const MAX_RESTARTS = 8;
const OUTPUT_MAX = 16 * 1024;

export interface CliTunnelSpec {
	/** For messages, e.g. `aws ssm start-session`. */
	name: string;
	command: string;
	/** Arguments of a run that listens on 127.0.0.1:`localPort`. */
	args: (localPort: number) => string[];
	/** Fixed local port; unset: a free one is picked. */
	localPort?: number;
	/** Message when the command is not installed. */
	missing: string;
	/** Turns the tool's output (after it ended or timed out) into a message the user can act on. */
	explain?: (output: string) => string | undefined;
	readyTimeoutMs?: number;
}

export interface CliTunnelEvents {
	lost?: (reason: string) => void;
	restored?: () => void;
	failed?: (reason: string) => void;
}

export interface CliTunnel {
	port: number;
	stop: () => void;
}

/** Processes still running, stopped when main exits without disconnecting (crash, dev restart). */
const running = new Set<ChildProcess>();
let exitHook = false;

/** Own process group on macOS and Linux. Windows has none: there taskkill ends the tree (see platform.ts). */
const groups = !isWindows;

/** Stops the tool and everything in its process group; a second, hard signal follows if needed. */
export function killTree(proc: ChildProcess): void {
	running.delete(proc);
	killProcessTree(proc, { group: groups });
}

/** A port on 127.0.0.1 that is free right now (or the fixed one, if it is free). */
export function freePort(fixed?: number): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.unref();
		server.once('error', (err: NodeJS.ErrnoException) => reject(err.code === 'EADDRINUSE' ? new Error(`Local port ${fixed} is already in use. Choose another one or leave it empty`) : err));
		server.listen(fixed ?? 0, '127.0.0.1', () => {
			const { port } = server.address() as net.AddressInfo;
			server.close(() => resolve(port));
		});
	});
}

/** Whether something accepts connections on 127.0.0.1:port. */
export function portAccepts(port: number, timeoutMs: number = 1000): Promise<boolean> {
	return new Promise(done => {
		const socket = net.connect({ host: '127.0.0.1', port });
		const finish = (ok: boolean): void => {
			socket.destroy();
			done(ok);
		};
		socket.setTimeout(timeoutMs, () => finish(false));
		socket.once('connect', () => finish(true));
		socket.once('error', () => finish(false));
	});
}

const lastLines = (output: string, n: number = 3): string =>
	output
		.split('\n')
		.map(l => l.trim())
		.filter(Boolean)
		.slice(-n)
		.join(' ');

/** One run of the tool; resolves once its local port accepts connections. */
function runOnce(spec: CliTunnelSpec, port: number, signal?: AbortSignal): Promise<{ proc: ChildProcess; ended: Promise<string> }> {
	return new Promise((resolve, reject) => {
		let proc: ChildProcess;
		try {
			// gcloud is gcloud.cmd on Windows: started through cmd.exe with checked arguments (see platform.ts).
			const run = commandInvocation(spec.command, spec.args(port));
			proc = spawn(run.file, run.args, { stdio: ['ignore', 'pipe', 'pipe'], env: toolEnv(), detached: groups, windowsHide: true, windowsVerbatimArguments: run.windowsVerbatimArguments });
		} catch (err) {
			return reject(err as Error);
		}
		running.add(proc);
		if (!exitHook) {
			exitHook = true;
			process.once('exit', () =>
				[...running].forEach(p => {
					running.delete(p);
					killProcessTree(p, { group: groups, sync: true });
				}),
			);
		}
		let output = '';
		let settled = false;
		let exited = false;
		let endedWith: (reason: string) => void = () => undefined;
		const ended = new Promise<string>(r => (endedWith = r));
		const collect = (chunk: Buffer): void => {
			output = (output + chunk.toString()).slice(-OUTPUT_MAX);
		};
		proc.stdout?.on('data', collect);
		proc.stderr?.on('data', collect);
		const explain = (): string => spec.explain?.(output) ?? (lastLines(output) || `${spec.name} ended`);
		const onAbort = (): void => fail(new Error('Connecting was cancelled'));
		const done = (): void => {
			settled = true;
			clearTimeout(timer);
			clearInterval(poll);
			signal?.removeEventListener('abort', onAbort);
		};
		const fail = (err: Error): void => {
			if (settled) return;
			done();
			killTree(proc);
			reject(err);
		};
		const timer = setTimeout(() => fail(new Error(`${spec.name} did not open the tunnel within ${(spec.readyTimeoutMs ?? READY_TIMEOUT_MS) / 1000} s. ${explain()}`)), spec.readyTimeoutMs ?? READY_TIMEOUT_MS);
		let probing = false;
		const poll = setInterval(() => {
			if (probing || settled || exited) return;
			probing = true;
			void portAccepts(port, 500).then(ok => {
				probing = false;
				if (!ok || settled || exited) return;
				done();
				resolve({ proc, ended });
			});
		}, POLL_MS);
		if (signal?.aborted) return onAbort();
		signal?.addEventListener('abort', onAbort, { once: true });
		proc.on('error', (err: NodeJS.ErrnoException) => fail(err.code === 'ENOENT' ? new Error(spec.missing) : err));
		proc.on('exit', (code, signal) => {
			exited = true;
			running.delete(proc);
			// Once open, the tool's last lines are usually its banner: only a recognised problem says more than how it ended.
			endedWith(spec.explain?.(output) ?? `${spec.name} ended (${signal ?? `code ${code}`})`);
			const reason = explain();
			fail(new Error(code ? `${spec.name} ended (code ${code}): ${reason}` : reason));
		});
	});
}

/** Starts the tunnel; resolves once the local port accepts connections. `signal` stops one that is still starting. */
export async function cliTunnel(spec: CliTunnelSpec, signal?: AbortSignal, events: CliTunnelEvents = {}): Promise<CliTunnel> {
	const port = await freePort(spec.localPort);
	const first = await runOnce(spec, port, signal);
	let current: ChildProcess | null = first.proc;
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;
	const keep = (ended: Promise<string>): void =>
		void ended.then(reason => {
			if (stopped) return;
			current = null;
			events.lost?.(reason);
			restart(0, reason);
		});
	const restart = (attempt: number, reason: string): void => {
		if (attempt >= MAX_RESTARTS) return void events.failed?.(reason);
		timer = setTimeout(
			() => {
				if (stopped) return;
				runOnce(spec, port).then(
					next => {
						if (stopped) return void killTree(next.proc);
						current = next.proc;
						events.restored?.();
						keep(next.ended);
					},
					(err: Error) => restart(attempt + 1, err.message),
				);
			},
			RESTART_DELAYS_MS[Math.min(attempt, RESTART_DELAYS_MS.length - 1)],
		);
	};
	keep(first.ended);
	return {
		port,
		stop: () => {
			stopped = true;
			clearTimeout(timer);
			if (current) killTree(current);
			current = null;
		},
	};
}
