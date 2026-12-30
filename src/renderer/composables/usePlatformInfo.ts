import { reactive } from 'vue';
import type { PlatformInfo } from '../../shared/platformInfo';
import { cleanError } from '../components/query/useStatementRunner';

/**
 * What a product adds to the connection page (QuestDB's WAL, CrateDB's shards, Materialize's sources,
 * Redpanda's health, …), kept per connection so the overview's findings, its sections and the sessions
 * tab share one load. Read when the overview or the sessions tab opens and on refresh.
 */
export interface PlatformInfoEntry {
	info: PlatformInfo | null;
	error: string;
	at: Date | null;
	loading: boolean;
}

const store = reactive(new Map<string, PlatformInfoEntry>());

export function platformInfoOf(id: string): PlatformInfoEntry {
	let entry = store.get(id);
	if (!entry) {
		store.set(id, { info: null, error: '', at: null, loading: false });
		entry = store.get(id)!;
	}
	return entry;
}

export async function loadPlatformInfo(id: string): Promise<void> {
	const entry = platformInfoOf(id);
	if (entry.loading) return;
	entry.loading = true;
	try {
		entry.info = await window.api.connections.platformInfo(id);
		entry.error = '';
		entry.at = new Date();
	} catch (err) {
		entry.error = cleanError(err);
	} finally {
		entry.loading = false;
	}
}

/** Loads what was never loaded (opening the overview or the sessions tab). */
export function ensurePlatformInfo(id: string): void {
	const entry = platformInfoOf(id);
	if (!entry.at && !entry.loading && !entry.error) void loadPlatformInfo(id);
}

/** After a disconnect the numbers are stale. */
export function forgetPlatformInfo(id: string): void {
	store.delete(id);
}
