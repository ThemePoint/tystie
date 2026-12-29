import type { LogEntry, LogStep } from '../../../shared/ipc';

/** One connection attempt: its steps in order, the outcome, what the diagnosis found and what happened afterwards. */
export interface Attempt {
	kind: 'attempt';
	id: string;
	started: LogEntry;
	/** Steps up to and including the outcome. */
	steps: LogEntry[];
	/** Steps the diagnosis added after a failure. */
	diagnosis: LogEntry[];
	/** The diagnosis' last finding, shown as the result. */
	conclusion?: LogEntry;
	/** Later events of this session until the next attempt (disconnected, settings changed, …). */
	after: LogEntry[];
	outcome: 'running' | 'done' | 'fail';
}

/** An event before the first attempt (e.g. the connection was created). */
export interface Single {
	kind: 'entry';
	entry: LogEntry;
}

const isEnd = (step?: LogStep): boolean => step === 'done' || step === 'fail';

/** Groups a connection's entries into attempts, newest first; events belong to the attempt before them. */
export function groupAttempts(entries: LogEntry[]): (Attempt | Single)[] {
	const order: (string | LogEntry)[] = [];
	const byAttempt = new Map<string, { own: LogEntry[]; after: LogEntry[] }>();
	let current: string | undefined;
	for (const entry of entries) {
		if (entry.attempt) {
			const group = byAttempt.get(entry.attempt);
			if (group) group.own.push(entry);
			else {
				byAttempt.set(entry.attempt, { own: [entry], after: [] });
				order.push(entry.attempt);
				current = entry.attempt;
			}
		} else if (current) byAttempt.get(current)?.after.push(entry);
		else order.push(entry);
	}
	return order
		.map((item): Attempt | Single => {
			if (typeof item !== 'string') return { kind: 'entry', entry: item };
			const { own, after } = byAttempt.get(item) ?? { own: [], after: [] };
			const end = own.findIndex(e => isEnd(e.step));
			const steps = end < 0 ? own.slice(1) : own.slice(1, end + 1);
			let diagnosis = end < 0 ? [] : own.slice(end + 1);
			// The first diagnosis entry only announces the check; the heading says that already.
			if (diagnosis[0]?.step === 'info' && diagnosis.length > 1) diagnosis = diagnosis.slice(1);
			const last = diagnosis.at(-1);
			const conclusion = last?.step === 'info' && diagnosis.length > 1 ? last : undefined;
			if (conclusion) diagnosis = diagnosis.slice(0, -1);
			const outcome = end < 0 ? 'running' : (own[end].step as 'done' | 'fail');
			return { kind: 'attempt', id: item, started: own[0], steps, diagnosis, conclusion, after, outcome };
		})
		.reverse();
}

export const clockTime = (iso: string): string => new Date(iso).toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** "+1.4 s" relative to the start of the attempt. */
export function offset(from: LogEntry, to: LogEntry): string {
	const ms = new Date(to.time).getTime() - new Date(from.time).getTime();
	return ms < 1000 ? `+${ms} ms` : `+${(ms / 1000).toFixed(1)} s`;
}

/** Plain text for the clipboard. */
export const asText = (list: LogEntry[]): string => list.map(e => `${e.time} ${e.level.toUpperCase().padEnd(5)} ${e.area ? `[${e.area}] ` : ''}${e.text}`).join('\n');
