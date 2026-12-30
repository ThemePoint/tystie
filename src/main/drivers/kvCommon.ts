import type { SchemaInfo } from '../../shared/ipc';
import { countKeyPrefixes, subGroups } from './redis';
import { KV_ALL, KV_LIST_MAX, KV_SCHEMA, type KvFolder, type KvKeyRow, type KvList, type KvRequest, type KvResponse } from '../../shared/kvStore';
import type { DriverSession } from './types';

/**
 * What the key/value drivers (Memcached, etcd, Consul) share: values as cells, the tree of keys by `/`,
 * the explorer's tables and the session methods they have no use for.
 */

/** A value as bytes: `\x` + hex stands for binary, anything else is UTF-8. */
export function valueBytes(value: string): Buffer {
	if (/^\\x(?:[0-9a-f]{2})+$/i.test(value)) return Buffer.from(value.slice(2), 'hex');
	return Buffer.from(value, 'utf8');
}

/** Bytes as a value: text when they are UTF-8 without control characters, else `\x` + hex. */
export function valueText(bytes: Buffer | Uint8Array): string {
	const buf = Buffer.from(bytes);
	const text = buf.toString('utf8');
	// eslint-disable-next-line no-control-regex
	if (Buffer.from(text, 'utf8').equals(buf) && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) return text;
	return `\\x${buf.toString('hex')}`;
}

/** Where the next `/` after the prefix ends a folder; a key's own leading `/` (etcd's `/config/…`) does not count. */
function folderEnd(rest: string): number {
	return rest.indexOf('/', 1);
}

/**
 * One level of the tree below `prefix`: keys right there, and folders with how many keys each holds.
 * `capped`: the keys came from a read that stopped early.
 */
export function treeLevel(keys: string[], prefix: string, capped: boolean, rowOf: (key: string) => KvKeyRow = key => ({ key })): KvList {
	const folders = new Map<string, number>();
	const rows: KvKeyRow[] = [];
	for (const key of keys) {
		if (!key.startsWith(prefix)) continue;
		const rest = key.slice(prefix.length);
		const end = folderEnd(rest);
		if (end >= 0) {
			const folder = prefix + rest.slice(0, end + 1);
			folders.set(folder, (folders.get(folder) ?? 0) + 1);
		} else if (rows.length < KV_LIST_MAX) rows.push(rowOf(key));
		else capped = true;
	}
	const list: KvFolder[] = [...folders].map(([p, count]) => ({ prefix: p, count: capped ? null : count }));
	list.sort((a, b) => a.prefix.localeCompare(b.prefix, undefined, { numeric: true }));
	rows.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
	return { keys: rows, folders: list, capped, total: capped ? null : keys.length };
}

/**
 * Folders for the explorer, nested like Redis' key groups: every first level, below it the folders with
 * at least two keys (unless there are so many that they are ids). A leading `/` (etcd's habit) is no level
 * of its own: `/config/app/x` gives `/config/` and `/config/app/`. Counts are scaled up when `keys` is a sample.
 */
export function folderGroups(keys: string[], total: number): KvFolder[] {
	const out: KvFolder[] = [];
	for (const lead of ['/', '']) {
		const prefixes = new Map<string, number>();
		for (const key of keys) if (key.startsWith(lead) && !(lead === '' && key.startsWith('/'))) countKeyPrefixes(prefixes, key.slice(lead.length), '/');
		const scale = keys.length && total > keys.length ? total / keys.length : 1;
		for (const p of subGroups(prefixes, '/')) out.push({ prefix: `${lead}${p}/`, count: Math.round((prefixes.get(p) ?? 0) * scale) });
	}
	return out.sort((a, b) => a.prefix.localeCompare(b.prefix, undefined, { numeric: true }));
}

/** Keys below `prefix` whose name holds `search` (case ignored), sorted and cut at KV_LIST_MAX. */
export function searchKeys(keys: string[], prefix: string, search: string, capped: boolean, rowOf: (key: string) => KvKeyRow = key => ({ key })): KvList {
	const needle = search.toLowerCase();
	const hits = keys.filter(k => k.startsWith(prefix) && k.toLowerCase().includes(needle)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
	return { keys: hits.slice(0, KV_LIST_MAX).map(rowOf), folders: [], capped: capped || hits.length > KV_LIST_MAX, total: capped ? null : hits.length };
}

/** The explorer: "All keys" and the top-level folders as tables. */
export function kvSchemas(all: { rows: number; bytes: number }, folders: KvFolder[]): SchemaInfo[] {
	return [
		{
			name: KV_SCHEMA,
			tables: [{ name: KV_ALL, kind: 'table', rowEstimate: all.rows, sizeBytes: all.bytes }, ...folders.map(f => ({ name: f.prefix, kind: 'table' as const, rowEstimate: f.count ?? 0, sizeBytes: 0 }))],
		},
	];
}

/** The session methods a key/value store has no use for; `query` refuses unless the driver has a console. */
export function kvSessionBase(label: string): Pick<DriverSession, 'listObjects' | 'query' | 'tableInfo' | 'diagram' | 'tableDetails' | 'columnCatalog'> {
	return {
		listObjects: async () => [],
		query: async () => {
			throw new Error(`${label} has no queries. Open the keys in the explorer`);
		},
		tableInfo: async () => ({ columns: [], primaryKey: [] }) as never,
		diagram: async () => ({ tables: [], relations: [] }),
		tableDetails: async () => ({ foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: '' }) as never,
		columnCatalog: async () => ({}) as never,
	};
}

export type KvHandler = (request: KvRequest) => Promise<KvResponse>;

/** Seconds as Memcached and etcd take them: whole, at least 1. */
export const wholeSeconds = (ttl: number): number => Math.max(1, Math.round(ttl));
