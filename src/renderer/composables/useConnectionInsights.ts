import { reactive, shallowRef } from 'vue';
import type { ActivitySession } from '../../shared/ipc';
import type { PerformanceReport, StatementSort } from '../../shared/performance';

/**
 * What the connection page read from the server: its session list and its statistics report. Kept per
 * connection, so the overview, "Sessions" and "Statistics" share one load instead of asking again on
 * every tab switch. Nothing is read by itself: the page loads once when opened, then only on request
 * (refresh button, the session list's own auto refresh).
 */
export interface Insights {
	sessions: ActivitySession[] | null;
	sessionsError: string;
	sessionsAt: Date | null;
	loadingSessions: boolean;
	report: PerformanceReport | null;
	reportError: string;
	reportAt: Date | null;
	loadingReport: boolean;
	/** Order of the statement list; another order asks the server again (the top 100 differ). */
	sort: StatementSort;
	sorting: boolean;
}

const store = reactive(new Map<string, Insights>());

const cleanError = (err: unknown): string => ((err as Error)?.message ?? String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

export function insightsOf(id: string): Insights {
	let entry = store.get(id);
	if (!entry) {
		store.set(id, { sessions: null, sessionsError: '', sessionsAt: null, loadingSessions: false, report: null, reportError: '', reportAt: null, loadingReport: false, sort: 'total', sorting: false });
		entry = store.get(id)!;
	}
	return entry;
}

export async function loadSessions(id: string): Promise<void> {
	const entry = insightsOf(id);
	if (entry.loadingSessions) return;
	entry.loadingSessions = true;
	try {
		entry.sessions = await window.api.connections.activity(id);
		entry.sessionsError = '';
		entry.sessionsAt = new Date();
	} catch (err) {
		entry.sessionsError = cleanError(err);
	} finally {
		entry.loadingSessions = false;
	}
}

export async function loadReport(id: string): Promise<void> {
	const entry = insightsOf(id);
	if (entry.loadingReport) return;
	entry.loadingReport = true;
	try {
		entry.report = await window.api.connections.performance(id, { sort: entry.sort });
		entry.reportError = '';
		entry.reportAt = new Date();
	} catch (err) {
		entry.reportError = cleanError(err);
	} finally {
		entry.loadingReport = false;
	}
}

export async function sortStatements(id: string, sort: StatementSort): Promise<void> {
	const entry = insightsOf(id);
	if (sort === entry.sort || !entry.report || entry.sorting) return;
	entry.sort = sort;
	entry.sorting = true;
	try {
		const { statements } = await window.api.connections.performance(id, { only: 'statements', sort });
		if (entry.report) entry.report = { ...entry.report, statements };
	} catch (err) {
		entry.reportError = cleanError(err);
	} finally {
		entry.sorting = false;
	}
}

/** Loads what was never loaded (opening the page); a refresh calls the loaders directly. */
export function ensureInsights(id: string, what: { sessions: boolean; report: boolean }): void {
	const entry = insightsOf(id);
	if (what.sessions && !entry.sessionsAt && !entry.loadingSessions && !entry.sessionsError) void loadSessions(id);
	if (what.report && !entry.reportAt && !entry.loadingReport && !entry.reportError) void loadReport(id);
}

/** After a disconnect the numbers are stale. */
export function forgetInsights(id: string): void {
	store.delete(id);
}

export type StatsView = 'statements' | 'indexes' | 'tables' | 'server';

/**
 * A one-off jump from the overview's "Needs attention" list: the tab it opens reads it once (marks the
 * sessions, picks the list) and clears it. Nothing of it stays active.
 */
export type JumpTarget = { section: 'activity'; sessions: string[]; anchor?: string } | { section: 'performance'; view: StatsView; anchor?: string };
export type InsightsJump = JumpTarget & { connectionId: string };
export const insightsJump = shallowRef<InsightsJump | null>(null);
