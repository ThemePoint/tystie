import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Transform, type Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, createGunzip } from 'node:zlib';
import type { WebContents } from 'electron';
import { BACKUP_IPC, type BackupEvent, type JobKind } from '../../shared/backup';
import { connectionLog } from '../logger';
import { OUTPUT, secretRef, type Plan } from './plan';

/**
 * Runs a dump or restore tool: secret files into a private temp folder (0700, files 0600), output into
 * `<file>.partial` that becomes the file only when the tool succeeded, progress to the window twice a
 * second, and everything temporary removed at the end, also on failure or cancel.
 */

interface Job {
	id: string;
	kind: JobKind;
	connectionId: string;
	child?: ChildProcess;
	cancelled: boolean;
	/** Work that is not a child process (SQLite) cannot be stopped midway; it is discarded at the end. */
	cancel?: () => void;
}

const jobs = new Map<string, Job>();

const MAX_LINES = 40;

export interface RunSpec {
	kind: JobKind;
	connectionId: string;
	plan: Plan;
	/** Backup: the file to create. */
	output?: string;
	/** Objects the tool will report as done (tables, collections), when known. */
	total?: number;
	/** Restore: size of the file read, for the percentage. */
	totalBytes?: number;
	/** Runs before the tool (e.g. creating or emptying the target database). */
	before?: () => Promise<void>;
	/** Frees what was opened for the job (a cloud login). */
	dispose?: () => void;
	/** For the log: what runs, without names, paths or secrets. */
	what: string;
}

function emitter(sender: WebContents): (event: BackupEvent) => void {
	return event => {
		if (!sender.isDestroyed()) sender.send(BACKUP_IPC.EVENT, event);
	};
}

const formatSize = (bytes: number): string => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} kB`);

/** The tool's own error lines are the best message; verbose chatter is not. */
function failureMessage(lines: string[], code: number | null, signal: NodeJS.Signals | null): string {
	const errors = lines.filter(l => /error|fatal|failed|denied|could not|unable|unknown|not found|refused|too old|unsupported|aborting/i.test(l));
	const picked = [...new Set(errors.length ? errors : lines)].slice(-3).join('\n');
	return picked || (signal ? `The tool was stopped (${signal})` : `The tool ended with exit code ${code}`);
}

/** Counts bytes going through. */
function counter(onBytes: (n: number) => void): Transform {
	return new Transform({
		transform(chunk: Buffer, _enc: BufferEncoding, done: (error: Error | null, data: Buffer) => void) {
			onBytes(chunk.length);
			done(null, chunk);
		},
	});
}

export async function startJob(sender: WebContents, spec: RunSpec): Promise<string> {
	const job: Job = { id: randomUUID(), kind: spec.kind, connectionId: spec.connectionId, cancelled: false };
	jobs.set(job.id, job);
	const emit = emitter(sender);
	const log = connectionLog(spec.connectionId);
	const started = Date.now();
	const partial = spec.output ? `${spec.output}.partial` : undefined;
	let dir: string | undefined;
	let bytes = 0;
	let done = 0;
	let lastLine: string | undefined;
	const lines: string[] = [];
	let ticker: ReturnType<typeof setInterval> | undefined;

	const progress = async (): Promise<void> => {
		if (partial && spec.plan.outputArg) bytes = (await stat(partial).catch(() => null))?.size ?? bytes;
		emit({
			type: 'progress',
			jobId: job.id,
			elapsedMs: Date.now() - started,
			bytes,
			...(spec.totalBytes ? { totalBytes: spec.totalBytes } : {}),
			...(spec.total ? { total: spec.total, done: Math.min(done, spec.total) } : done ? { done } : {}),
			...(lastLine ? { line: lastLine } : {}),
		});
	};

	const finish = async (status: 'done' | 'failed' | 'cancelled', error?: string): Promise<void> => {
		clearInterval(ticker);
		let size: number | undefined;
		if (partial && spec.output) {
			if (status === 'done') {
				await rename(partial, spec.output);
				size = (await stat(spec.output)).size;
			} else await rm(partial, { force: true, recursive: true });
		}
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
		spec.dispose?.();
		jobs.delete(job.id);
		const elapsedMs = Date.now() - started;
		const seconds = Math.round(elapsedMs / 100) / 10;
		// Only what ran and how it ended: tool output can hold data values, it stays out of the log.
		if (status === 'done') log.info(`${spec.kind === 'backup' ? 'Backup' : 'Restore'} finished: ${spec.what}${size !== undefined ? `, ${formatSize(size)}` : ''} in ${seconds} s`);
		else if (status === 'cancelled') log.info(`${spec.kind === 'backup' ? 'Backup' : 'Restore'} cancelled after ${seconds} s`);
		else log.warn(`${spec.kind === 'backup' ? 'Backup' : 'Restore'} failed after ${seconds} s: ${spec.what}`);
		emit({
			type: 'end',
			jobId: job.id,
			status,
			elapsedMs,
			...(size !== undefined ? { size } : {}),
			...(spec.output && status === 'done' ? { file: spec.output } : {}),
			...(error ? { error } : {}),
			...(status === 'failed' ? { output: lines.join('\n') } : {}),
		});
	};

	log.info(`${spec.kind === 'backup' ? 'Backup' : 'Restore'} started: ${spec.what}`);
	void (async () => {
		try {
			dir = await mkdtemp(path.join(os.tmpdir(), 'tystie-backup-'));
			await chmod(dir, 0o700);
			const paths = new Map<string, string>();
			for (const s of spec.plan.secrets) {
				const file = path.join(dir, s.id);
				await writeFile(file, s.content, { mode: 0o600 });
				paths.set(secretRef(s.id), file);
			}
			const fill = (value: string): string => {
				let out = partial ? value.split(OUTPUT).join(partial) : value;
				for (const [ref, file] of paths) out = out.split(ref).join(file);
				return out;
			};
			const args = spec.plan.args.map(fill);
			const env: Record<string, string> = {};
			// The tool must not pick up the user's own PG* / MYSQL_* settings by accident (only the ones set here).
			for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(PG|MYSQL_)/.test(k)) env[k] = v;
			for (const [k, v] of Object.entries(spec.plan.env)) env[k] = fill(v);
			env.LC_MESSAGES = 'C';

			await spec.before?.();
			if (job.cancelled) return void (await finish('cancelled'));

			ticker = setInterval(() => void progress(), 500);
			const child = spawn(spec.plan.tool.path ?? spec.plan.tool.tool, args, { env, stdio: [spec.plan.stdinFrom ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
			job.child = child;

			const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
				child.once('error', reject);
				child.once('close', (code, signal) => resolve({ code, signal }));
			});

			let buffered = '';
			child.stderr?.setEncoding('utf8');
			child.stderr?.on('data', (chunk: string) => {
				buffered += chunk;
				const parts = buffered.split(/\r?\n|\r/);
				buffered = parts.pop() ?? '';
				for (const raw of parts) {
					const line = raw.trim();
					if (!line) continue;
					lines.push(line.slice(0, 500));
					if (lines.length > MAX_LINES) lines.shift();
					lastLine = line.slice(0, 200);
					if (spec.plan.doneLine?.test(line)) done++;
				}
			});

			const streams: Promise<unknown>[] = [];
			if (spec.plan.stdoutTo && partial) {
				const out = createWriteStream(partial, { mode: 0o600 });
				const count = counter(n => (bytes += n));
				streams.push(spec.plan.stdoutTo.gzip ? pipeline(child.stdout as Readable, createGzip(), count, out) : pipeline(child.stdout as Readable, count, out));
			} else child.stdout?.resume();
			if (spec.plan.stdinFrom) {
				const input = createReadStream(spec.plan.stdinFrom.file);
				const count = counter(n => (bytes += n));
				const stdin = child.stdin as Writable;
				// The tool stopping early (an error) closes stdin; that is reported by its exit code, not here.
				stdin.on('error', () => undefined);
				streams.push((spec.plan.stdinFrom.gunzip ? pipeline(input, count, createGunzip(), stdin) : pipeline(input, count, stdin)).catch(() => undefined));
			}

			const { code, signal } = await exited;
			const streamError = await Promise.all(streams).then(
				() => null,
				(err: Error) => err,
			);
			if (buffered.trim()) lines.push(buffered.trim().slice(0, 500));
			if (job.cancelled) return void (await finish('cancelled'));
			if (code === 0 && !streamError) {
				if (spec.total) done = spec.total;
				await progress();
				return void (await finish('done'));
			}
			await finish('failed', streamError && code === 0 ? streamError.message : failureMessage(lines, code, signal));
		} catch (err) {
			const e = err as NodeJS.ErrnoException;
			const message = e.code === 'ENOENT' && e.syscall?.startsWith('spawn') ? `${spec.plan.tool.tool} was not found at ${spec.plan.tool.path}` : e.message;
			await finish(job.cancelled ? 'cancelled' : 'failed', job.cancelled ? undefined : message).catch(() => undefined);
		}
	})();
	return job.id;
}

/** A job without a tool (SQLite): `work` reports bytes and can be asked to stop. */
export function startTask(
	sender: WebContents,
	spec: { kind: JobKind; connectionId: string; output?: string; what: string; work: (report: (bytes: number, done?: number, total?: number) => void, partial: string | undefined, isCancelled: () => boolean) => Promise<void> },
): string {
	const job: Job = { id: randomUUID(), kind: spec.kind, connectionId: spec.connectionId, cancelled: false };
	jobs.set(job.id, job);
	const emit = emitter(sender);
	const log = connectionLog(spec.connectionId);
	const started = Date.now();
	const partial = spec.output ? `${spec.output}.partial` : undefined;
	const label = spec.kind === 'backup' ? 'Backup' : 'Restore';
	log.info(`${label} started: ${spec.what}`);
	void (async () => {
		let status: 'done' | 'failed' | 'cancelled' = 'done';
		let error: string | undefined;
		let size: number | undefined;
		try {
			await spec.work(
				(bytes, done, total) => emit({ type: 'progress', jobId: job.id, elapsedMs: Date.now() - started, bytes, ...(total ? { done, total } : {}) }),
				partial,
				() => job.cancelled,
			);
			if (job.cancelled) status = 'cancelled';
			else if (partial && spec.output) {
				await rename(partial, spec.output);
				size = (await stat(spec.output)).size;
			}
		} catch (err) {
			status = job.cancelled ? 'cancelled' : 'failed';
			error = (err as Error).message;
		}
		if (status !== 'done' && partial) await rm(partial, { force: true }).catch(() => undefined);
		jobs.delete(job.id);
		const elapsedMs = Date.now() - started;
		if (status === 'done') log.info(`${label} finished: ${spec.what}${size !== undefined ? `, ${formatSize(size)}` : ''}`);
		else log[status === 'failed' ? 'warn' : 'info'](`${label} ${status}: ${spec.what}`);
		emit({ type: 'end', jobId: job.id, status, elapsedMs, ...(size !== undefined ? { size } : {}), ...(spec.output && status === 'done' ? { file: spec.output } : {}), ...(error && status === 'failed' ? { error } : {}) });
	})();
	return job.id;
}

/** Stops a job: the tool gets SIGTERM, a few seconds later SIGKILL. */
export function cancelJob(id: string): void {
	const job = jobs.get(id);
	if (!job) return;
	job.cancelled = true;
	job.cancel?.();
	const child = job.child;
	if (child && child.exitCode === null) {
		child.kill('SIGTERM');
		setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
		}, 3000).unref();
	}
}

/** On quit and lock: no tool keeps running with credentials of a locked vault. */
export function cancelAllJobs(): void {
	for (const id of jobs.keys()) cancelJob(id);
}

export const runningJobs = (connectionId: string): number => [...jobs.values()].filter(j => j.connectionId === connectionId).length;
