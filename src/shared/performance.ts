import { baseOf, type PlatformId } from './platforms';

/**
 * The connection page's "Performance" tab: read-only findings from the server's own statistics
 * (pg_stat_*, performance_schema, DMVs). Every section is read on its own; one the login may not read
 * reports why instead of failing the whole page.
 */

/** Platforms with a performance tab (Redshift and the rest have none). */
export const PERFORMANCE_PLATFORMS: readonly PlatformId[] = ['postgres', 'greenplum', 'cockroachdb', 'mysql', 'sqlserver'];
export const hasPerformance = (platform: PlatformId): boolean => PERFORMANCE_PLATFORMS.includes(baseOf(platform));

/** Most rows a section returns. */
export const PERF_ROW_LIMIT = 100;
/** Each statement of the tab stops after this long. */
export const PERF_TIMEOUT_MS = 5000;

/**
 * Why a section is empty: `privilege` (the login may not read it), `timeout`, `extension`
 * (pg_stat_statements is missing, see `extension`), `disabled` (performance_schema is off), `failed`.
 */
export type PerfUnavailable = 'privilege' | 'timeout' | 'extension' | 'disabled' | 'failed';

/** pg_stat_statements: what is missing to read it. */
export interface ExtensionState {
	/** The extension's files are installed on the server (pg_available_extensions). */
	available: boolean;
	/** It is in shared_preload_libraries (needs a server restart to change); null: the login may not see the setting. */
	preloaded: boolean | null;
	/** CREATE EXTENSION ran in this database. */
	created: boolean;
}

export type PerfSection<T> = { rows: T[]; truncated?: boolean } | { unavailable: PerfUnavailable; message: string; extension?: ExtensionState };

export const sectionRows = <T>(section: PerfSection<T> | undefined): T[] => (section && 'rows' in section ? section.rows : []);

export type StatementSort = 'total' | 'mean' | 'calls' | 'rows' | 'read';
export const STATEMENT_SORTS: readonly StatementSort[] = ['total', 'mean', 'calls', 'rows', 'read'];

/** One normalized statement with its totals since the statistics were reset. */
export interface StatementStat {
	id: string;
	query: string;
	calls: number;
	totalMs: number;
	meanMs: number;
	rows: number;
	/** Blocks (pages) found in the cache; null where the server does not count them. */
	hitBlocks: number | null;
	/** Blocks read from disk. */
	readBlocks: number | null;
	/** MySQL: rows examined, a hint for missing indexes. */
	examined?: number | null;
	database?: string;
}

export interface IndexStat {
	schema: string;
	table: string;
	index: string;
	sizeBytes: number | null;
	definition?: string;
	/** Times written (SQL Server), the cost of keeping it. */
	writes?: number | null;
}

/** An index whose columns another index covers (same columns, or the leading ones). */
export interface DuplicateIndex extends IndexStat {
	coveredBy: string;
	/** `exact`: same columns in the same order; `prefix`: the other index starts with these columns. */
	kind: 'exact' | 'prefix';
}

/** A table that is read in full often (seq scans), or an index the server itself suggests (SQL Server). */
export interface MissingIndexHint {
	schema: string;
	table: string;
	seqScans?: number;
	idxScans?: number;
	/** Rows a full scan reads on average. */
	rowsPerScan?: number;
	liveRows?: number;
	sizeBytes?: number | null;
	/** SQL Server's suggestion. */
	equality?: string;
	inequality?: string;
	include?: string;
	/** SQL Server: estimated improvement in percent. */
	impact?: number;
	uses?: number;
}

/** PostgreSQL: dead rows and when (auto)vacuum and analyze last ran. */
export interface TableHealth {
	schema: string;
	table: string;
	liveRows: number;
	deadRows: number;
	sizeBytes: number | null;
	/** Rough space held by dead rows (size × dead share). */
	bloatBytes: number | null;
	lastVacuum: string | null;
	lastAutovacuum: string | null;
	lastAnalyze: string | null;
	lastAutoanalyze: string | null;
}

/** A session that waits for a lock another one holds. */
export interface LockWait {
	waitingId: string;
	waitingUser: string;
	waitingQuery: string;
	waitMs: number | null;
	lock: string;
	blockingId: string;
	blockingUser: string;
	blockingQuery: string;
	blockingState: string;
}

export type PerfMetricId = 'cacheHit' | 'connections' | 'statsSince';
export interface PerfMetric {
	id: PerfMetricId;
	/** cacheHit: 0..1; connections: in use; statsSince: epoch ms. */
	value: number;
	/** connections: the server's maximum. */
	max?: number;
}

export interface PerformanceReport {
	/** Which family answered (texts and columns differ). */
	family: 'postgres' | 'cockroach' | 'mysql' | 'sqlserver';
	metrics?: PerfSection<PerfMetric>;
	statements?: PerfSection<StatementStat>;
	unusedIndexes?: PerfSection<IndexStat>;
	duplicateIndexes?: PerfSection<DuplicateIndex>;
	missingIndexes?: PerfSection<MissingIndexHint>;
	tables?: PerfSection<TableHealth>;
	locks?: PerfSection<LockWait>;
}

export interface PerformanceRequest {
	/** `statements`: only the statement list (another sort order). */
	only?: 'statements';
	sort: StatementSort;
}

export function parsePerformanceRequest(raw: unknown): PerformanceRequest {
	const r = (raw ?? {}) as Partial<PerformanceRequest>;
	return { sort: STATEMENT_SORTS.includes(r.sort as StatementSort) ? (r.sort as StatementSort) : 'total', ...(r.only === 'statements' ? { only: 'statements' as const } : {}) };
}
