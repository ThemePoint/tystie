import type { PlatformId } from './platforms';

/**
 * What a product adds to the connection page on top of its base platform (QuestDB's partitions and
 * WAL, CrateDB's shards and nodes, Materialize's sources and clusters, Redpanda's cluster health, …).
 * Read by the driver in main (DriverSession.platformInfo) with read-only queries, shown by
 * PlatformInfoSections on the overview or the sessions tab. Labels are i18n keys under
 * `compat.info` (a missing key shows as written: column names of the product itself).
 */

/** The IPC channel: (connectionId) → PlatformInfo. */
export const PLATFORM_INFO_IPC = 'connection:platformInfo';

export type InfoTone = 'danger' | 'warn' | 'quiet';

/** A value of a section: shown as text, numbers right-aligned. */
export type InfoValue = string | number | boolean | null;

export interface InfoStat {
	/** i18n key under compat.info.stat. */
	label: string;
	value: InfoValue;
	/** `bytes`, `count`: formatted. */
	format?: 'bytes' | 'count';
	tone?: InfoTone;
}

export interface InfoTable {
	/** i18n keys under compat.info.col (unknown keys are shown as they are). */
	columns: string[];
	/** Formatting per column. */
	/** `sql`: a statement the row offers to open in a console (ParadeDB's search example). */
	formats?: ('bytes' | 'count' | 'text' | 'mono' | 'sql')[];
	rows: InfoValue[][];
	/** More rows exist than shown. */
	truncated?: boolean;
}

export interface InfoSection {
	id: string;
	/** i18n key under compat.info.section. */
	title: string;
	/** Where it is shown: the overview (default) or the sessions tab (loads, streaming jobs). */
	place?: 'overview' | 'activity';
	/** One line with a dot: a cluster's health. */
	status?: { tone: InfoTone; text: string };
	stats?: InfoStat[];
	table?: InfoTable;
	/** Why the section could not be read (no privilege, an older version, an API not reachable). */
	error?: string;
}

export interface InfoAttention {
	/** i18n key under compat.info.attention (with `{n}` and `{detail}`). */
	kind: string;
	tone: InfoTone;
	n: number;
	detail?: string;
	/** Section to scroll to. */
	section?: string;
}

export interface PlatformInfo {
	sections: InfoSection[];
	attention: InfoAttention[];
}

/** Platforms whose driver reads a PlatformInfo. */
export const INFO_PLATFORMS: readonly PlatformId[] = ['questdb', 'cratedb', 'materialize', 'risingwave', 'paradedb', 'starrocks', 'doris', 'vitess', 'redpanda', 'eventhubs', 'confluent', 'motherduck'];
export const hasPlatformInfo = (engine: PlatformId): boolean => INFO_PLATFORMS.includes(engine);

/** Rows to a table: missing values as null. */
export function infoTable(columns: string[], rows: Record<string, unknown>[], pick: string[], formats?: InfoTable['formats'], max: number = 200): InfoTable {
	const value = (v: unknown): InfoValue => (v === undefined || v === null ? null : typeof v === 'number' || typeof v === 'boolean' ? v : typeof v === 'bigint' ? Number(v) : typeof v === 'object' ? JSON.stringify(v) : String(v));
	return { columns, ...(formats ? { formats } : {}), rows: rows.slice(0, max).map(r => pick.map(k => value(r[k]))), ...(rows.length > max ? { truncated: true } : {}) };
}

/** A section that failed: its error instead of the data, so the others still show. */
export async function readSection(id: string, title: string, read: () => Promise<Omit<InfoSection, 'id' | 'title'>>, place?: InfoSection['place']): Promise<InfoSection> {
	try {
		return { id, title, ...(place ? { place } : {}), ...(await read()) };
	} catch (err) {
		return { id, title, ...(place ? { place } : {}), error: ((err as Error)?.message ?? String(err)).slice(0, 300) };
	}
}
