import { Job, Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { CellValue, ColumnInfo, QueryResult, TableChanges, TableDetails, TableShape } from '../../shared/ipc';
import {
	JOB_STATES,
	parseStates,
	splitQueue,
	type JobStateName,
	type QueueAction,
	type QueueStatus,
	type SchedulerRequest,
	type SchedulerResponse,
	METRICS_MAX_MINUTES,
	type QueueMetrics,
	type LimitsRequest,
	type QueueLimits,
	type FlowJobRef,
	type JobLookup,
	FLOW_CHILDREN_MAX,
} from '../../shared/bullmq';

/**
 * BullMQ queues of a Redis database as tables (see shared/bullmq): jobs are rows, the filter picks
 * states. Edits go through BullMQ itself (its Lua scripts keep the queue consistent): a failed or
 * completed job set to `waiting` is retried, a delayed one promoted; `data` can be changed, rows
 * removed and jobs added. One job after another, not all or nothing.
 */

/** Queues listed at most per database. */
const MAX_QUEUES = 100;

const COLUMNS: ColumnInfo[] = [
	{ name: 'id', type: 'string', nullable: false, hasDefault: true, generated: false },
	{ name: 'state', type: 'string', nullable: false, hasDefault: true, generated: false, options: [...JOB_STATES] },
	{ name: 'name', type: 'string', nullable: false, hasDefault: true, generated: false },
	{ name: 'data', type: 'json', nullable: true, hasDefault: true, generated: false },
	{ name: 'progress', type: 'json', nullable: true, hasDefault: true, generated: true },
	{ name: 'attempts', type: 'int', nullable: true, hasDefault: true, generated: true },
	{ name: 'created', type: 'timestamp', nullable: true, hasDefault: true, generated: true },
	{ name: 'run_at', type: 'timestamp', nullable: true, hasDefault: true, generated: true },
	{ name: 'processed', type: 'timestamp', nullable: true, hasDefault: true, generated: true },
	{ name: 'finished', type: 'timestamp', nullable: true, hasDefault: true, generated: true },
	{ name: 'failed_reason', type: 'text', nullable: true, hasDefault: true, generated: true },
	{ name: 'stacktrace', type: 'text', nullable: true, hasDefault: true, generated: true },
	{ name: 'logs', type: 'text', nullable: true, hasDefault: true, generated: true },
	{ name: 'return_value', type: 'json', nullable: true, hasDefault: true, generated: true },
	{ name: 'opts', type: 'json', nullable: true, hasDefault: true, generated: false },
	// Flows: `{ "queue": "<prefix>:<queue>", "id": "…" }` of the job this one belongs to.
	{ name: 'parent', type: 'json', nullable: true, hasDefault: true, generated: true },
];
export const queueShape: Omit<TableShape, 'readOnly'> = { kind: 'table', columns: COLUMNS, primaryKey: ['id'] };

const iso = (ms: number | undefined | null): CellValue => (ms ? new Date(ms).toISOString() : null);
const json = (value: unknown): CellValue => (value === undefined || value === null ? null : typeof value === 'string' ? value : JSON.stringify(value));

/** Job logs (job.log in a worker) shown per row: the newest ones, oldest first. */
const MAX_LOG_LINES = 50;

function rowOf(job: Job, state: JobStateName, logs: string[]): CellValue[] {
	return [
		job.id ?? null,
		state,
		job.name,
		json(job.data),
		json(job.progress),
		String(job.attemptsMade ?? 0),
		iso(job.timestamp),
		state === 'delayed' ? iso(job.timestamp + (job.delay ?? 0)) : null,
		iso(job.processedOn),
		iso(job.finishedOn),
		job.failedReason || null,
		// One trace per failed attempt, newest last.
		job.stacktrace?.length ? job.stacktrace.join('\n\n') : null,
		logs.length ? logs.join('\n') : null,
		json(job.returnvalue),
		json(job.opts),
		job.parent ? JSON.stringify({ queue: job.parent.queueKey, id: job.parent.id }) : null,
	];
}

function parseJson(text: CellValue | undefined, what: string): unknown {
	if (text === null || text === undefined || text.trim() === '') return undefined;
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`${what} must be JSON`);
	}
}

const CLEAN_BATCH = 1000;

/** Queues of one database; BullMQ objects share the explorer's connection to it. */
export function bullmq(connectionOf: (db: number) => Promise<Redis>, readOnly: boolean) {
	const queues = new Map<string, Queue>();

	async function queueOf(db: number, table: string): Promise<Queue> {
		const cacheKey = `${db}|${table}`;
		const hit = queues.get(cacheKey);
		if (hit) return hit;
		const { prefix, queue } = splitQueue(table);
		const q = new Queue(queue, { connection: await connectionOf(db), prefix, skipVersionCheck: true });
		queues.set(cacheKey, q);
		return q;
	}

	/** Queues in a database: hashes `<prefix>:<queue>:meta` written by BullMQ. */
	async function find(c: Redis, metaKeys: string[]): Promise<string[]> {
		const candidates = metaKeys.filter(k => /^.+:[^:]+:meta$/.test(k)).slice(0, MAX_QUEUES * 4);
		if (!candidates.length) return [];
		const versions = await c.pipeline(candidates.map(k => ['hget', k, 'version'])).exec();
		return candidates
			.filter((_k, i) => /^bullmq/i.test(String(versions?.[i]?.[1] ?? '')))
			.map(k => k.slice(0, -':meta'.length))
			.slice(0, MAX_QUEUES)
			.sort((a, b) => a.localeCompare(b));
	}

	const total = (counts: Record<string, number>): number => Object.values(counts).reduce((a, b) => a + b, 0);

	async function count(db: number, table: string, filter: string | undefined): Promise<number> {
		return total(await (await queueOf(db, table)).getJobCounts(...parseStates(filter)));
	}

	/** Jobs of the chosen states, newest first within each state, states in JOB_STATES order. */
	async function rows(db: number, table: string, filter: string | undefined, limit: number, offset: number): Promise<QueryResult> {
		const started = Date.now();
		const q = await queueOf(db, table);
		const states = parseStates(filter);
		const counts = await q.getJobCounts(...states);
		const out: CellValue[][] = [];
		let skip = offset;
		for (const state of states) {
			const n = counts[state] ?? 0;
			if (skip >= n) {
				skip -= n;
				continue;
			}
			const want = limit - out.length;
			const jobs = (await q.getJobs([state], skip, skip + want - 1, false)) as Job[];
			const found = jobs.filter(Boolean);
			const logs = await Promise.all(
				found.map(job =>
					job.id
						? q.getJobLogs(job.id, -MAX_LOG_LINES, -1, true).then(
								l => l.logs,
								() => [],
							)
						: Promise.resolve([]),
				),
			);
			out.push(...found.map((job, i) => rowOf(job, state, logs[i])));
			skip = 0;
			if (out.length >= limit) break;
		}
		return { columns: COLUMNS.map(c => c.name), rows: out, truncated: offset + out.length < total(counts), durationMs: Date.now() - started };
	}

	interface Step {
		describe: string;
		run: () => Promise<void>;
	}

	/** The edits as BullMQ calls: shown by the preview, run by saving. */
	async function steps(db: number, table: string, changes: TableChanges): Promise<Step[]> {
		const q = await queueOf(db, table);
		const name = splitQueue(table).queue;
		const jobOf = async (id: string): Promise<Job> => {
			const job = await Job.fromId(q, id);
			if (!job) throw new Error(`Job ${id} no longer exists`);
			return job;
		};
		const idOf = (key: Record<string, CellValue>): string => {
			if (!key?.id) throw new Error('A job is not identified by its id');
			return key.id;
		};
		const out: Step[] = [];
		for (const d of changes.deletes ?? []) {
			const id = idOf(d.key);
			out.push({ describe: `${name}.job(${JSON.stringify(id)}).remove()`, run: async () => (await jobOf(id)).remove() });
		}
		for (const u of changes.updates ?? []) {
			const id = idOf(u.key);
			const values = u.values ?? {};
			for (const column of Object.keys(values)) if (column !== 'state' && column !== 'data') throw new Error(`${column} can't be changed for a job that exists; only its state (retry, promote) and data`);
			if ('data' in values) {
				const data = parseJson(values.data, 'data') ?? {};
				out.push({ describe: `${name}.job(${JSON.stringify(id)}).updateData(${JSON.stringify(data)})`, run: async () => (await jobOf(id)).updateData(data) });
			}
			if ('state' in values) {
				const target = values.state;
				if (target !== 'waiting') throw new Error(`Job ${id}: only "waiting" can be chosen (retries a failed or completed job, promotes a delayed one)`);
				// What to call depends on the state the job is in when saving.
				const job = await jobOf(id);
				const state = await job.getState();
				if (state === 'failed' || state === 'completed') out.push({ describe: `${name}.job(${JSON.stringify(id)}).retry(${JSON.stringify(state)})`, run: async () => (await jobOf(id)).retry(state) });
				else if (state === 'delayed') out.push({ describe: `${name}.job(${JSON.stringify(id)}).promote()`, run: async () => (await jobOf(id)).promote() });
				else if (state !== 'waiting') throw new Error(`Job ${id} is ${state}; only failed or completed jobs can be retried and delayed ones promoted`);
			}
		}
		for (const i of changes.inserts ?? []) {
			const v = i.values ?? {};
			const jobName = v.name?.trim() || 'default';
			const data = parseJson(v.data, 'data') ?? {};
			const opts = { ...((parseJson(v.opts, 'opts') as Record<string, unknown> | undefined) ?? {}), ...(v.id?.trim() ? { jobId: v.id.trim() } : {}) };
			if (v.state && v.state !== 'waiting' && v.state !== 'delayed' && v.state !== 'prioritized') throw new Error('A new job is waiting (or delayed / prioritized by its opts)');
			out.push({
				describe: `${name}.add(${JSON.stringify(jobName)}, ${JSON.stringify(data)}${Object.keys(opts).length ? `, ${JSON.stringify(opts)}` : ''})`,
				run: async () => void (await q.add(jobName, data, opts)),
			});
		}
		return out;
	}

	async function preview(db: number, table: string, changes: TableChanges): Promise<string[]> {
		return (await steps(db, table, changes)).map(s => `${s.describe};`);
	}

	async function apply(db: number, table: string, changes: TableChanges): Promise<void> {
		if (readOnly) throw new Error('This connection is read-only');
		const list = await steps(db, table, changes);
		let done = 0;
		for (const step of list) {
			try {
				await step.run();
			} catch (err) {
				throw new Error(`${done ? `${done} of ${list.length} changes were saved; then ` : ''}${step.describe} failed: ${(err as Error).message}`);
			}
			done++;
		}
	}

	async function details(db: number, table: string): Promise<TableDetails> {
		const q = await queueOf(db, table);
		const { prefix, queue } = splitQueue(table);
		const [counts, paused, version, workers, schedulers, meta] = await Promise.all([
			q.getJobCounts(...JOB_STATES),
			q.isPaused(),
			q.getVersion().catch(() => null),
			q.getWorkers().catch(() => []),
			q.getJobSchedulers(0, 49).catch(() => []),
			q.getMeta().catch(() => ({}) as Record<string, unknown>),
		]);
		const lines = [
			`Queue ${queue} (prefix ${prefix})${version ? ` · ${version}` : ''}${paused ? ' · PAUSED' : ''}`,
			'',
			'Jobs',
			...JOB_STATES.map(s => `  ${s.padEnd(17)} ${counts[s] ?? 0}`),
			'',
			`Workers: ${workers.length}`,
			...workers.slice(0, 20).map(w => `  ${String((w as Record<string, unknown>).name ?? '')} ${String((w as Record<string, unknown>).addr ?? '')}`.trimEnd()),
		];
		if (schedulers.length) lines.push('', 'Job schedulers', ...schedulers.map(s => `  ${s.key}: ${s.pattern ?? (s.every ? `every ${s.every} ms` : '')} → ${s.name}${s.next ? ` (next ${new Date(s.next).toISOString()})` : ''}`));
		const settings = Object.entries(meta ?? {}).filter(([k]) => k !== 'version');
		if (settings.length) lines.push('', 'Settings', ...settings.map(([k, v]) => `  ${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`));
		return { foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: lines.join('\n') };
	}

	/** `<prefix>:<queue>:<id>` (how BullMQ names a job in a flow) → queue and id. */
	function refOf(key: string): { queue: string; id: string } | null {
		const at = key.lastIndexOf(':');
		return at > 0 ? { queue: key.slice(0, at), id: key.slice(at + 1) } : null;
	}

	/** Name and state of a job in any queue of the database. */
	async function describe(db: number, ref: { queue: string; id: string }): Promise<FlowJobRef> {
		try {
			const q = await queueOf(db, ref.queue);
			const job = (await Job.fromId(q, ref.id)) as Job | undefined;
			if (!job) return { ...ref, name: null, state: 'unknown' };
			const state = await job.getState();
			return { ...ref, name: job.name, state: (JOB_STATES as readonly string[]).includes(state) ? (state as JobStateName) : 'unknown' };
		} catch {
			return { ...ref, name: null, state: 'unknown' };
		}
	}

	/** One job (wherever it is) with its flow: for the job panel, and to jump to a parent or child. */
	async function job(db: number, table: string, id: string): Promise<JobLookup> {
		const q = await queueOf(db, table);
		const found = (await Job.fromId(q, id)) as Job | undefined;
		const columns = COLUMNS.map(c => c.name);
		if (!found) return { columns, row: null, flow: null };
		const [state, logs, counts] = await Promise.all([
			found.getState(),
			q.getJobLogs(id, -MAX_LOG_LINES, -1, true).then(
				l => l.logs,
				() => [] as string[],
			),
			found.getDependenciesCount().catch(() => ({}) as Record<string, number | undefined>),
		]);
		const jobState = ((JOB_STATES as readonly string[]).includes(state) ? state : 'waiting') as JobStateName;
		const row = rowOf(found, jobState, logs);
		const n = { unprocessed: counts.unprocessed ?? 0, processed: counts.processed ?? 0, failed: counts.failed ?? 0, ignored: counts.ignored ?? 0 };
		const hasChildren = n.unprocessed + n.processed + n.failed + n.ignored > 0;
		if (!found.parent && !hasChildren) return { columns, row, flow: null };

		let keys: string[] = [];
		if (hasChildren) {
			const each = { count: FLOW_CHILDREN_MAX };
			const deps = await found.getDependencies({ unprocessed: each, failed: each, processed: each, ignored: each }).catch(() => ({}) as Awaited<ReturnType<Job['getDependencies']>>);
			// Waiting and failed first: those are what a flow is stuck on.
			keys = [...(deps.unprocessed ?? []), ...(deps.failed ?? []), ...Object.keys(deps.ignored ?? {}), ...Object.keys(deps.processed ?? {})].slice(0, FLOW_CHILDREN_MAX);
		}
		const refs = keys.map(refOf).filter((r): r is { queue: string; id: string } => r !== null);
		const [parent, children] = await Promise.all([found.parent ? describe(db, { queue: found.parent.queueKey, id: found.parent.id ?? '' }) : Promise.resolve(null), Promise.all(refs.map(r => describe(db, r)))]);
		return { columns, row, flow: { parent, children, counts: n } };
	}

	/** Queue-wide actions; every one answers with the queue's state afterwards. */
	async function action(db: number, table: string, what: QueueAction): Promise<QueueStatus> {
		const q = await queueOf(db, table);
		if (what !== 'status' && readOnly) throw new Error('This connection is read-only');
		let affected: number | undefined;
		if (what === 'pause') await q.pause();
		else if (what === 'resume') await q.resume();
		else if (what === 'retryFailed') {
			affected = await q.getJobCountByTypes('failed');
			// BullMQ moves them back to waiting in batches until none is left.
			if (affected > 0) await q.retryJobs({ state: 'failed', count: 1000 });
		} else if (what === 'promoteDelayed') {
			affected = await q.getJobCountByTypes('delayed');
			if (affected > 0) await q.promoteJobs({ count: 1000 });
		} else if (what === 'cleanCompleted' || what === 'cleanFailed') {
			// Removes them for good, with their logs; in batches, so a big queue doesn't block Redis.
			const type = what === 'cleanCompleted' ? 'completed' : 'failed';
			affected = 0;
			for (;;) {
				const removed = (await q.clean(0, CLEAN_BATCH, type)).length;
				affected += removed;
				if (removed < CLEAN_BATCH) break;
			}
		}
		return status(q, affected);
	}

	/** The queue's state: paused, counts, workers, schedulers and limits. */
	async function status(q: Queue, affected?: number): Promise<QueueStatus> {
		const [paused, counts, workers, schedulerCount, limits] = await Promise.all([q.isPaused(), q.getJobCounts(...JOB_STATES), q.getWorkersCount().catch(() => 0), q.getJobSchedulersCount().catch(() => 0), limitsOf(q)]);
		return { paused, counts: counts as Record<JobStateName, number>, workers, schedulers: schedulerCount, limits, ...(affected !== undefined ? { affected } : {}) };
	}

	async function limitsOf(q: Queue): Promise<QueueLimits> {
		const [concurrency, rateLimit] = await Promise.all([q.getGlobalConcurrency().catch(() => null), q.getGlobalRateLimit().catch(() => null)]);
		// With a global rate limit BullMQ compares against its max. Without one, only a rate limit set
		// by hand (Worker#rateLimit / Queue#rateLimit, which writes MAX_SAFE_INTEGER) counts as throttled;
		// the limiter key of a worker's own limiter alone does not mean the queue is held back.
		const ttl = await q.getRateLimitTtl(rateLimit ? undefined : Number.MAX_SAFE_INTEGER).catch(() => 0);
		return { concurrency, rateLimit, throttledMs: ttl > 0 ? ttl : 0 };
	}

	/** Sets or removes the global limits, or ends a running rate limit; answers with the queue's state. */
	async function limits(db: number, table: string, request: LimitsRequest): Promise<QueueStatus> {
		if (readOnly) throw new Error('This connection is read-only');
		const q = await queueOf(db, table);
		if (request.op === 'unthrottle') await q.removeRateLimitKey();
		else {
			if (request.concurrency === null) await q.removeGlobalConcurrency();
			else await q.setGlobalConcurrency(request.concurrency);
			if (request.rateLimit === null) await q.removeGlobalRateLimit();
			else await q.setGlobalRateLimit(request.rateLimit.max, request.rateLimit.duration);
		}
		return status(q);
	}

	/** Most schedulers listed (a queue has a handful, rarely more). */
	const MAX_SCHEDULERS = 1000;
	const iso = (ms: number | undefined): string | null => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
	const pretty = (value: unknown): string | null => (value === undefined || value === null ? null : JSON.stringify(value, null, 2));

	/** The queue's job schedulers: listed, removed, or run once now (a new job from the template). */
	async function schedulers(db: number, table: string, request: SchedulerRequest): Promise<SchedulerResponse> {
		const q = await queueOf(db, table);
		let jobId: string | undefined;
		if (request.op !== 'list') {
			if (readOnly) throw new Error('This connection is read-only');
			const found = await q.getJobScheduler(request.id);
			if (!found) throw new Error(`Scheduler ${request.id} not found`);
			if (request.op === 'remove') {
				if (!(await q.removeJobScheduler(request.id))) throw new Error(`Scheduler ${request.id} could not be removed`);
			} else {
				// Once, now, with the template's data and options; the schedule itself is left as it is.
				const job = await q.add(found.name, found.template?.data ?? {}, { ...(found.template?.opts ?? {}) });
				jobId = job.id;
			}
		}
		const list = await q.getJobSchedulers(0, MAX_SCHEDULERS - 1, true);
		return {
			schedulers: list.map(s => ({
				id: s.id ?? s.key,
				name: s.name,
				pattern: s.pattern ?? null,
				every: s.every ?? null,
				tz: s.tz ?? null,
				next: iso(s.next),
				iterations: s.iterationCount ?? null,
				limit: s.limit ?? null,
				startDate: iso(s.startDate),
				endDate: iso(s.endDate),
				data: pretty(s.template?.data),
				opts: pretty(s.template?.opts),
			})),
			...(jobId ? { jobId } : {}),
		};
	}

	/**
	 * Jobs completed and failed per minute, the last `minutes` up to now (oldest first).
	 * BullMQ keeps one number per closed minute (newest first) and the running minute as
	 * `count - prevCount` in its meta hash; minutes after the last write had no jobs.
	 */
	async function metrics(db: number, table: string, minutes: number): Promise<QueueMetrics> {
		const q = await queueOf(db, table);
		const n = Math.max(1, Math.min(METRICS_MAX_MINUTES, Math.floor(minutes)));
		const now = Math.floor(Date.now() / 60_000);
		const first = now - n + 1;
		let enabled = false;
		const series = async (type: 'completed' | 'failed'): Promise<number[]> => {
			const out = new Array<number>(n).fill(0);
			const m = await q.getMetrics(type, 0, n);
			if (!m.meta.prevTS) return out;
			enabled = true;
			const at = (minute: number, value: number): void => {
				if (minute >= first && minute <= now) out[minute - first] = Math.max(0, value);
			};
			const last = Math.floor(m.meta.prevTS / 60_000);
			at(last, m.meta.count - m.meta.prevCount);
			m.data.forEach((value, i) => at(last - 1 - i, Number(value)));
			return out;
		};
		const [completed, failed] = await Promise.all([series('completed'), series('failed')]);
		return { enabled, from: new Date(first * 60_000).toISOString(), completed, failed };
	}

	/** The schedulers of a queue in short, for the explorer. */
	async function schedulerSummary(db: number, table: string): Promise<{ id: string; pattern: string | null; every: number | null }[]> {
		const list = await (await queueOf(db, table)).getJobSchedulers(0, MAX_SCHEDULERS - 1, true);
		return list.map(s => ({ id: s.id ?? s.key, pattern: s.pattern ?? null, every: s.every ?? null })).sort((a, b) => a.id.localeCompare(b.id));
	}

	/** Whether a queue is paused (the explorer marks it). */
	const isPaused = async (db: number, table: string): Promise<boolean> => (await queueOf(db, table)).isPaused();

	async function close(): Promise<void> {
		await Promise.all([...queues.values()].map(q => q.close().catch(() => undefined)));
		queues.clear();
	}

	return { find, count, rows, preview, apply, details, action, job, limits, schedulers, schedulerSummary, metrics, isPaused, close };
}
