/**
 * Read-only looks at table data beyond the page on screen: rows pointing at a row (foreign keys,
 * counted up to a cap) and a column's profile (NULLs, distinct values, range, top values, histogram).
 * Built and run in main (drivers/inspect.ts), always as plain SELECTs.
 */
import { dialectOf, isSqlPlatform, type PlatformId } from './platforms';

/** Engines with foreign keys and a server-side column profile; on others the renderer profiles the loaded rows. */
const INSPECTABLE = new Set(['postgres', 'mysql', 'sqlserver', 'sqlite', 'duckdb']);
export const inspectable = (engine: PlatformId): boolean => isSqlPlatform(engine) && INSPECTABLE.has(dialectOf(engine));

/** Rows counted at most per referencing table: more shows as "1000+". */
export const REF_COUNT_CAP = 1000;

/** Rows of `schema.table` whose `columns` hold `values` (one foreign key, composite or not). */
export interface RefCountItem {
	schema: string;
	table: string;
	columns: string[];
	values: (string | null)[];
}

/** How a column is profiled: numbers and times get a range and a histogram, text length statistics. */
export type ProfileKind = 'number' | 'time' | 'text' | 'other';

/** Rows a table profile reads at most; `0`: all of them. */
export const PROFILE_SAMPLES = [10_000, 100_000, 1_000_000, 0] as const;
export const PROFILE_DEFAULT_SAMPLE = 100_000;
/** Each profile statement stops after this long. */
export const PROFILE_TIMEOUT_MS = 20_000;
export const PROFILE_TOP = 10;
export const PROFILE_BUCKETS = 12;

export interface ProfileBucket {
	/** Lower bound (numbers as text, times as ISO text). */
	from: string;
	to: string;
	count: number;
}

export interface ColumnProfile {
	kind: ProfileKind;
	/** Rows looked at (the sample when one was taken). */
	rows: number;
	nulls: number;
	distinct: number;
	/** The table has more rows than were read: distinct values and top values are from the sample. */
	sampled: boolean;
	min?: string;
	max?: string;
	avg?: string;
	/** Text length in characters. */
	length?: { min: number; max: number; avg: number };
	top: { value: string; count: number }[];
	histogram?: ProfileBucket[];
	durationMs: number;
}

export type InspectRequest =
	{ op: 'refCounts'; requestId: string; items: RefCountItem[] } | { op: 'profile'; requestId: string; schema: string; table: string; column: string; kind: ProfileKind; sample: number; where?: string } | { op: 'cancel'; requestId: string };

/** `refCounts`: one count per item (null where counting failed), capped at REF_COUNT_CAP + 1. */
export type InspectResponse = { op: 'refCounts'; counts: (number | null)[] } | { op: 'profile'; profile: ColumnProfile } | { op: 'cancel' };

/** Bucket bounds as text: numbers rounded to what tells them apart, times as ISO (UTC). */
export function bucketBound(value: number, kind: ProfileKind, width: number): string {
	if (kind === 'time') {
		const date = new Date(value * 1000);
		if (Number.isNaN(date.getTime())) return String(value);
		const iso = date.toISOString();
		return width >= 86_400 * 2 ? iso.slice(0, 10) : iso.slice(0, 16).replace('T', ' ');
	}
	if (Number.isInteger(value) || Math.abs(width) >= 10) return String(Math.round(value));
	const digits = Math.min(6, Math.max(0, -Math.floor(Math.log10(Math.abs(width))) + 1));
	return value.toFixed(digits);
}
