import type { ActivitySession } from '../../../shared/ipc';
import { sectionRows, type PerformanceReport, type TableHealth } from '../../../shared/performance';
import type { JumpTarget } from '../../composables/useConnectionInsights';

/**
 * The overview's "Needs attention" list: only what stands out right now, from the session list and the
 * statistics report already loaded. Every finding leads to where its cause is shown.
 */

/** A statement running this long, or a transaction idle this long, is worth a look. */
export const LONG_MS = 60_000;
/** Below this, reads often go to disk. */
export const CACHE_HIT_MIN = 0.95;
/** Share of the connection limit in use. */
export const CONNECTIONS_MAX_SHARE = 0.8;
/** Unused indexes smaller than this together cost next to nothing. */
export const UNUSED_INDEX_MIN_BYTES = 1024 * 1024;

export type AttentionKind = 'blocked' | 'longRunning' | 'idleInTransaction' | 'connections' | 'cacheHit' | 'unusedIndexes' | 'duplicateIndexes' | 'deadRows';

export interface AttentionItem {
	kind: AttentionKind;
	/** `danger`: something waits right now; `warn`: may hurt soon; `quiet`: worth cleaning up. */
	tone: 'danger' | 'warn' | 'quiet';
	/** How many (sessions, indexes, tables). */
	n: number;
	/** The kind's own number: the longest time in ms, a ratio, bytes. */
	value?: number;
	max?: number;
	/** A name to show (the table with the most dead rows). */
	name?: string;
	jump: JumpTarget;
}

export const isIdle = (s: ActivitySession): boolean => /^(idle|sleep|sleeping|dormant)$/i.test(s.state) && !s.blockedBy.length;
export const isIdleInTransaction = (s: ActivitySession): boolean => s.idleInTransactionMs !== null && s.idleInTransactionMs !== undefined;
/** A statement that runs (not idle, not waiting in a transaction) for longer than LONG_MS. */
export const isLongRunning = (s: ActivitySession): boolean => !isIdle(s) && !isIdleInTransaction(s) && !!s.query && (s.durationMs ?? 0) >= LONG_MS;

export const deadShare = (r: TableHealth): number => (r.liveRows + r.deadRows > 0 ? r.deadRows / (r.liveRows + r.deadRows) : 0);
export const hasManyDead = (r: TableHealth): boolean => r.deadRows >= 1000 && deadShare(r) >= 0.2;

export function attention(sessions: ActivitySession[] | null, report: PerformanceReport | null): AttentionItem[] {
	const out: AttentionItem[] = [];
	if (sessions) {
		const blocked = sessions.filter(s => s.blockedBy.length);
		if (blocked.length) {
			const longest = Math.max(0, ...blocked.map(s => s.lock?.waitMs ?? s.durationMs ?? 0));
			const ids = [...new Set([...blocked.map(s => s.id), ...blocked.flatMap(s => s.blockedBy)])];
			out.push({ kind: 'blocked', tone: 'danger', n: blocked.length, value: longest, jump: { section: 'activity', sessions: ids } });
		}
		const long = sessions.filter(s => isLongRunning(s) && !s.blockedBy.length);
		if (long.length) out.push({ kind: 'longRunning', tone: 'warn', n: long.length, value: Math.max(...long.map(s => s.durationMs ?? 0)), jump: { section: 'activity', sessions: long.map(s => s.id) } });
		const idleTx = sessions.filter(s => (s.idleInTransactionMs ?? 0) >= LONG_MS);
		if (idleTx.length) out.push({ kind: 'idleInTransaction', tone: 'warn', n: idleTx.length, value: Math.max(...idleTx.map(s => s.idleInTransactionMs ?? 0)), jump: { section: 'activity', sessions: idleTx.map(s => s.id) } });
	}
	if (report) {
		const metrics = sectionRows(report.metrics);
		const connections = metrics.find(m => m.id === 'connections');
		if (connections?.max && connections.value / connections.max > CONNECTIONS_MAX_SHARE) out.push({ kind: 'connections', tone: 'warn', n: connections.value, max: connections.max, jump: { section: 'performance', view: 'server' } });
		const cacheHit = metrics.find(m => m.id === 'cacheHit');
		if (cacheHit && cacheHit.value < CACHE_HIT_MIN) out.push({ kind: 'cacheHit', tone: 'warn', n: 1, value: cacheHit.value, jump: { section: 'performance', view: 'server' } });
		const unused = sectionRows(report.unusedIndexes);
		const unusedBytes = unused.reduce((sum, i) => sum + (i.sizeBytes ?? 0), 0);
		if (unused.length && (unusedBytes >= UNUSED_INDEX_MIN_BYTES || unused.every(i => i.sizeBytes === null)))
			out.push({ kind: 'unusedIndexes', tone: 'quiet', n: unused.length, value: unused.every(i => i.sizeBytes === null) ? undefined : unusedBytes, jump: { section: 'performance', view: 'indexes', anchor: 'unused' } });
		const duplicates = sectionRows(report.duplicateIndexes).filter(d => d.kind === 'exact');
		if (duplicates.length) out.push({ kind: 'duplicateIndexes', tone: 'quiet', n: duplicates.length, value: duplicates.reduce((sum, d) => sum + (d.sizeBytes ?? 0), 0), jump: { section: 'performance', view: 'indexes', anchor: 'duplicate' } });
		const dead = sectionRows(report.tables)
			.filter(hasManyDead)
			.sort((a, b) => b.deadRows - a.deadRows);
		if (dead.length) out.push({ kind: 'deadRows', tone: 'quiet', n: dead.length, value: dead[0].deadRows, name: dead[0].schema ? `${dead[0].schema}.${dead[0].table}` : dead[0].table, jump: { section: 'performance', view: 'tables' } });
	}
	return out;
}
