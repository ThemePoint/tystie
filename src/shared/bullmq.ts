/**
 * The BullMQ platform: the queues of a Redis database, shown as tables named `prefix:queue`
 * (e.g. `bull:emails`); BullMQ forbids `:` in queue names, so the last one splits them.
 */

/** Job states in the order the data view lists them. */
export const JOB_STATES = ['active', 'waiting', 'prioritized', 'waiting-children', 'delayed', 'failed', 'completed'] as const;
export type JobStateName = (typeof JOB_STATES)[number];

/** `bull:emails` → prefix `bull`, queue `emails`. */
export function splitQueue(table: string): { prefix: string; queue: string } {
	const cut = table.lastIndexOf(':');
	return cut > 0 ? { prefix: table.slice(0, cut), queue: table.slice(cut + 1) } : { prefix: 'bull', queue: table };
}

/** The data view's filter of a queue: states, separated by commas or spaces (`failed, delayed`); empty: all. */
export function parseStates(filter: string | undefined): JobStateName[] {
	const words = (filter ?? '')
		.split(/[\s,]+/)
		.map(w => w.trim().toLowerCase())
		.filter(Boolean);
	for (const w of words) if (!(JOB_STATES as readonly string[]).includes(w)) throw new Error(`Unknown job state "${w}"; states are ${JOB_STATES.join(', ')}`);
	return words.length ? JOB_STATES.filter(s => words.includes(s)) : [...JOB_STATES];
}

/** Where BullMQ keeps the ids of a state (waiting is the list `wait`). */
const STATE_KEYS: Record<JobStateName, { key: string; list: boolean }> = {
	active: { key: 'active', list: true },
	waiting: { key: 'wait', list: true },
	prioritized: { key: 'prioritized', list: false },
	'waiting-children': { key: 'waiting-children', list: false },
	delayed: { key: 'delayed', list: false },
	failed: { key: 'failed', list: false },
	completed: { key: 'completed', list: false },
};

/** Redis commands listing a queue's job ids per state (for the console). */
export function queueCommands(table: string, filter: string | undefined, limit: number = 100): string {
	let states: JobStateName[];
	try {
		states = parseStates(filter);
	} catch {
		states = [...JOB_STATES];
	}
	return states
		.map(s => {
			const key = JSON.stringify(`${table}:${STATE_KEYS[s].key}`);
			return STATE_KEYS[s].list ? `LRANGE ${key} 0 ${limit - 1}` : `ZRANGE ${key} 0 ${limit - 1} REV`;
		})
		.join('\n');
}

/** What can be done to a whole queue; `status` only reads. */
export const QUEUE_ACTIONS = ['status', 'pause', 'resume', 'retryFailed', 'promoteDelayed', 'cleanCompleted', 'cleanFailed'] as const;
export type QueueAction = (typeof QUEUE_ACTIONS)[number];

export interface QueueStatus {
	paused: boolean;
	counts: Record<JobStateName, number>;
	/** Workers connected to the queue right now. */
	workers: number;
	/** Job schedulers (crons, repeating jobs) of the queue. */
	schedulers: number;
	limits: QueueLimits;
	/** Jobs the action affected (retried, promoted or removed). */
	affected?: number;
}

/** A job scheduler: makes a job by cron pattern or every n ms (BullMQ's repeatable jobs). */
export interface QueueScheduler {
	/** Its id (what `upsertJobScheduler` was given). */
	id: string;
	/** Name of the jobs it makes. */
	name: string;
	pattern: string | null;
	/** Interval in ms, when not by pattern. */
	every: number | null;
	tz: string | null;
	/** Next run, ISO. */
	next: string | null;
	/** Jobs made so far, and at most (`limit`). */
	iterations: number | null;
	limit: number | null;
	startDate: string | null;
	endDate: string | null;
	/** The job template, as pretty JSON. */
	data: string | null;
	opts: string | null;
}

export type SchedulerRequest = { op: 'list' } | { op: 'remove'; id: string } | { op: 'runNow'; id: string };
export interface SchedulerResponse {
	schedulers: QueueScheduler[];
	/** `runNow`: the id of the job that was added. */
	jobId?: string;
}

/** Most minutes of throughput asked for at once (a week). */
export const METRICS_MAX_MINUTES = 7 * 24 * 60;

/** Jobs finished per minute (BullMQ metrics, kept only when the workers run with `metrics`). */
export interface QueueMetrics {
	/** Whether the queue has metrics at all. */
	enabled: boolean;
	/** The first minute of the series, ISO; the last is the current minute. */
	from: string;
	completed: number[];
	failed: number[];
}

/** A queue's global limits (for all its workers together). */
export interface QueueLimits {
	/** Jobs processed at the same time at most; null: no limit. */
	concurrency: number | null;
	/** At most `max` jobs per `duration` ms; null: no limit. */
	rateLimit: { max: number; duration: number } | null;
	/** Rate limited right now: ms until jobs are taken again (0: not). */
	throttledMs: number;
}

/** Sets or removes the global limits (null removes one), or ends a rate limit that is running. */
export type LimitsRequest = { op: 'set'; concurrency: number | null; rateLimit: { max: number; duration: number } | null } | { op: 'unthrottle' };

/** Largest values the limits dialog accepts. */
export const LIMIT_MAX = { concurrency: 100_000, jobs: 1_000_000, duration: 24 * 3_600_000 } as const;

/** A job in a flow, by its queue (`<prefix>:<queue>`, as the explorer lists it) and id. */
export interface FlowJobRef {
	queue: string;
	id: string;
	/** null: the job no longer exists (removed, or cleaned after it finished). */
	name: string | null;
	state: JobStateName | 'unknown';
}

/** A job's place in a flow: its parent and its children (those it waits for, and those done). */
export interface JobFlow {
	parent: FlowJobRef | null;
	children: FlowJobRef[];
	/** All children, by how far they are; the list above may hold only some of them. */
	counts: { unprocessed: number; processed: number; failed: number; ignored: number };
}

/** One job, as a row like the job list's, and its flow (null when it has no parent and no children). */
export interface JobLookup {
	columns: string[];
	row: (string | null)[] | null;
	flow: JobFlow | null;
}

/** Children listed at most per job (counts cover all). */
export const FLOW_CHILDREN_MAX = 100;
