import { SEARCH_ADMIN_OPS, type SearchAdminRequest } from '../../shared/searchAdmin';

/**
 * Checks what the renderer sends to the search engines' admin handler (see shared/searchAdmin) before
 * main acts on it; throws with a short reason otherwise.
 */

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;

export function checkSearchAdminRequest(request: unknown): SearchAdminRequest {
	const r = request as SearchAdminRequest | null;
	if (!r || typeof r !== 'object' || !(SEARCH_ADMIN_OPS as readonly string[]).includes(r.op)) throw new Error('Unknown request');
	if (r.op === 'overview') return { op: 'overview' };
	if (!text(r.table, 1024)) throw new Error('Unknown table');
	if (r.op === 'resources') return { op: 'resources', table: r.table };
	if (!text(r.group, 64) || !/^[a-zA-Z]+$/.test(r.group)) throw new Error('Unknown group');
	if (r.op === 'deleteResource') {
		if (!text(r.id, 1024)) throw new Error('Unknown item');
		return { op: 'deleteResource', table: r.table, group: r.group, id: r.id };
	}
	if (r.id !== null && !text(r.id, 1024)) throw new Error('Unknown item');
	if (typeof r.json !== 'string' || r.json.length > 4_000_000) throw new Error('The JSON is too large');
	return { op: 'saveResource', table: r.table, group: r.group, id: r.id, json: r.json };
}
