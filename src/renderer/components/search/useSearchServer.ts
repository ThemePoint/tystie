import { reactive } from 'vue';
import type { SearchOverview } from '../../../shared/searchAdmin';
import { cleanError } from '../query/useStatementRunner';

/**
 * The overview numbers of a Meilisearch, Typesense, Solr or CouchDB connection, kept per connection so
 * the overview's findings and its card share one load. Read when the overview opens and on refresh.
 */
export interface SearchServer {
	overview: SearchOverview | null;
	error: string;
	at: Date | null;
	loading: boolean;
}

const store = reactive(new Map<string, SearchServer>());

export function searchServerOf(id: string): SearchServer {
	let entry = store.get(id);
	if (!entry) {
		store.set(id, { overview: null, error: '', at: null, loading: false });
		entry = store.get(id)!;
	}
	return entry;
}

export async function loadSearchOverview(id: string): Promise<void> {
	const entry = searchServerOf(id);
	if (entry.loading) return;
	entry.loading = true;
	try {
		const result = await window.api.connections.searchAdmin(id, { op: 'overview' });
		if (result.op === 'overview') entry.overview = result.overview;
		entry.error = '';
		entry.at = new Date();
	} catch (err) {
		entry.error = cleanError(err);
	} finally {
		entry.loading = false;
	}
}

/** Loads what was never loaded (opening the overview). */
export function ensureSearchServer(id: string): void {
	const entry = searchServerOf(id);
	if (!entry.at && !entry.loading && !entry.error) void loadSearchOverview(id);
}
