import { reactive } from 'vue';
import type { KvOverview, KvStats } from '../../../shared/kvStore';
import { cleanError } from '../query/useStatementRunner';

/**
 * The server numbers of a key/value connection (Memcached, etcd, Consul), kept per connection so the
 * overview and the statistics tab share one load. Read when a page opens and on its refresh button only.
 */
export interface KvServer {
	overview: KvOverview | null;
	overviewError: string;
	overviewAt: Date | null;
	loadingOverview: boolean;
	stats: KvStats | null;
	statsError: string;
	statsAt: Date | null;
	loadingStats: boolean;
}

const store = reactive(new Map<string, KvServer>());

export function kvServerOf(id: string): KvServer {
	let entry = store.get(id);
	if (!entry) {
		store.set(id, { overview: null, overviewError: '', overviewAt: null, loadingOverview: false, stats: null, statsError: '', statsAt: null, loadingStats: false });
		entry = store.get(id)!;
	}
	return entry;
}

export async function loadKvOverview(id: string): Promise<void> {
	const entry = kvServerOf(id);
	if (entry.loadingOverview) return;
	entry.loadingOverview = true;
	try {
		const result = await window.api.connections.kv(id, { op: 'overview' });
		if (result.op === 'overview') entry.overview = result.overview;
		entry.overviewError = '';
		entry.overviewAt = new Date();
	} catch (err) {
		entry.overviewError = cleanError(err);
	} finally {
		entry.loadingOverview = false;
	}
}

export async function loadKvStats(id: string): Promise<void> {
	const entry = kvServerOf(id);
	if (entry.loadingStats) return;
	entry.loadingStats = true;
	try {
		const result = await window.api.connections.kv(id, { op: 'stats' });
		if (result.op === 'stats') entry.stats = result.stats;
		entry.statsError = '';
		entry.statsAt = new Date();
	} catch (err) {
		entry.statsError = cleanError(err);
	} finally {
		entry.loadingStats = false;
	}
}

/** Loads what was never loaded (opening a page). */
export function ensureKvServer(id: string, what: { overview?: boolean; stats?: boolean }): void {
	const entry = kvServerOf(id);
	if (what.overview && !entry.overviewAt && !entry.loadingOverview && !entry.overviewError) void loadKvOverview(id);
	if (what.stats && !entry.statsAt && !entry.loadingStats && !entry.statsError) void loadKvStats(id);
}

/** After a disconnect the numbers are stale. */
export function forgetKvServer(id: string): void {
	store.delete(id);
}
