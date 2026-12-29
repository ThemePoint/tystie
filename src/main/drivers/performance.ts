import {
	PERF_ROW_LIMIT,
	type DuplicateIndex,
	type ExtensionState,
	type IndexStat,
	type LockWait,
	type MissingIndexHint,
	type PerfMetric,
	type PerfSection,
	type PerfUnavailable,
	type PerformanceReport,
	type PerformanceRequest,
	type StatementSort,
	type StatementStat,
	type TableHealth,
} from '../../shared/performance';
import type { Row, Run } from './catalog';

/**
 * The performance tab: top statements, unused and duplicate indexes, tables read in full, dead rows,
 * lock waits and a few server numbers. `inspect` runs one fixed, read-only statement with a timeout
 * (each driver knows how). Statement texts go to the screen only, never to the log.
 */

export interface Performance {
	report(request: PerformanceRequest): Promise<PerformanceReport>;
}

const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));
/** Numbers as the drivers send them (number, bigint, numeric string); null stays null. */
const num = (value: unknown): number | null => {
	if (value === null || value === undefined || value === '') return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
};
const count = (value: unknown): number => Math.max(0, num(value) ?? 0);
const iso = (epochMs: unknown): string | null => {
	const n = num(epochMs);
	return n === null ? null : new Date(n).toISOString();
};
const QUERY_MAX = 20_000;

/** Why a statement failed, in the words of the tab. */
export function classify(err: unknown): PerfUnavailable {
	const e = err as { message?: string; code?: unknown; number?: unknown; errno?: unknown };
	const message = e?.message ?? String(err);
	const code = String(e?.code ?? '');
	if (code === '42501' || [1142, 1143, 1227, 1044, 1045].includes(Number(e?.errno)) || [297, 300, 229, 230].includes(Number(e?.number))) return 'privilege';
	if (/permission denied|access denied|privilege|VIEW SERVER (PERFORMANCE )?STATE|VIEW DATABASE (PERFORMANCE )?STATE|not authorized|insufficient/i.test(message)) return 'privilege';
	if (code === '57014' || code === 'ETIMEOUT' || [3024, 1969].includes(Number(e?.errno)) || /statement timeout|max(imum)?[_ ]?(statement|execution)[_ ]time|timeout/i.test(message)) return 'timeout';
	return 'failed';
}

const unavailable = <T>(err: unknown): PerfSection<T> => ({ unavailable: classify(err), message: ((err as Error)?.message ?? String(err)).slice(0, 500) });

/** One section: its rows, or why there are none. */
async function section<T>(work: () => Promise<T[]>): Promise<PerfSection<T>> {
	try {
		const rows = await work();
		return { rows: rows.slice(0, PERF_ROW_LIMIT), ...(rows.length > PERF_ROW_LIMIT ? { truncated: true } : {}) };
	} catch (err) {
		return unavailable<T>(err);
	}
}

/** Reads the sections one after another (each driver runs one statement at a time anyway). */
async function sections<K extends keyof PerformanceReport>(plan: { [P in K]: () => Promise<PerformanceReport[P]> }): Promise<Pick<PerformanceReport, K>> {
	const out = {} as Pick<PerformanceReport, K>;
	for (const key of Object.keys(plan) as K[]) out[key] = await plan[key]();
	return out;
}

// ---- duplicate indexes (the same for every engine) ----

export interface IndexShape {
	schema: string;
	table: string;
	index: string;
	unique: boolean;
	primary: boolean;
	/** Key columns in order, each with what makes it compare the same (operator class, sort order). */
	keys: string[];
	/** INCLUDE columns. */
	include: string[];
	sizeBytes: number | null;
	definition?: string;
}

/**
 * Indexes another index on the same table makes unnecessary: the same key columns (exact), or the
 * leading columns of a longer one (prefix). Unique indexes and primary keys are never reported as the
 * redundant one, since they enforce something.
 */
export function findDuplicates(indexes: IndexShape[]): DuplicateIndex[] {
	const byTable = new Map<string, IndexShape[]>();
	for (const i of indexes) byTable.set(`${i.schema}\u0000${i.table}`, [...(byTable.get(`${i.schema}\u0000${i.table}`) ?? []), i]);
	const out: DuplicateIndex[] = [];
	const enforcing = (i: IndexShape): boolean => i.unique || i.primary;
	const rank = (i: IndexShape): number => (i.primary ? 2 : i.unique ? 1 : 0);
	/** Of two equal indexes, `x` stays rather than `y`: the one that enforces more, else the earlier name. */
	const stays = (x: IndexShape, y: IndexShape): boolean => rank(x) > rank(y) || (rank(x) === rank(y) && x.index < y.index);
	for (const list of byTable.values()) {
		const reported = new Set<string>();
		for (const a of list) {
			for (const b of list) {
				if (a === b || reported.has(a.index) || reported.has(b.index) || !a.keys.length) continue;
				const prefix = a.keys.length <= b.keys.length && a.keys.every((k, n) => k === b.keys[n]);
				if (!prefix) continue;
				const covered = new Set([...b.keys.map(k => k.split(' ')[0]), ...b.include]);
				if (!a.include.every(c => covered.has(c))) continue;
				const exact = a.keys.length === b.keys.length && a.include.length === b.include.length;
				if (exact ? !stays(b, a) : enforcing(a)) continue;
				reported.add(a.index);
				out.push({ schema: a.schema, table: a.table, index: a.index, sizeBytes: a.sizeBytes, definition: a.definition, coveredBy: b.index, kind: exact ? 'exact' : 'prefix' });
			}
		}
	}
	return out.sort((x, y) => (y.sizeBytes ?? 0) - (x.sizeBytes ?? 0));
}

// ---- PostgreSQL ----

const PG_ORDER: Record<StatementSort, string> = { total: 'total_ms', mean: 'mean_ms', calls: 'calls', rows: 'rows', read: 'read' };
const isPreloaded = (setting: string): boolean => setting.split(',').some(s => s.trim().replace(/^"|"$/g, '') === 'pg_stat_statements');
const pgIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const NOT_SYSTEM = (column: string): string => `${column} not in ('pg_catalog', 'information_schema') and ${column} not like 'pg\\_toast%' and ${column} not like 'pg\\_temp\\_%'`;

export function postgresPerformance(inspect: Run): Performance {
	let version: number | undefined;
	const versionNum = async (): Promise<number> => (version ??= count((await inspect(`select current_setting('server_version_num') as v`))[0]?.v));

	async function statements(sort: StatementSort): Promise<PerfSection<StatementStat>> {
		try {
			const [ext] = await inspect(`select (select n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_stat_statements') as schema,
				exists (select 1 from pg_available_extensions where name = 'pg_stat_statements') as available,
				(select setting from pg_settings where name = 'shared_preload_libraries') as preload`);
			// pg_settings hides the setting from logins without pg_read_all_settings: unknown then.
			const state: ExtensionState = { available: ext?.available === true, preloaded: ext?.preload === null || ext?.preload === undefined ? null : isPreloaded(text(ext.preload)), created: !!ext?.schema };
			// Reading the view without the preloaded library fails; the user sees what is missing instead.
			if (!state.created || state.preloaded === false) return { unavailable: 'extension', message: '', extension: state };
			const v = await versionNum();
			const [total, mean] = v >= 130000 ? ['total_exec_time', 'mean_exec_time'] : ['total_time', 'mean_time'];
			const rows = await inspect(`select s.userid::text || ':' || coalesce(s.queryid::text, '') as id, s.query, s.calls, s.${total} as total_ms, s.${mean} as mean_ms, s.rows,
				s.shared_blks_hit as hit, s.shared_blks_read as read
				from ${pgIdent(text(ext?.schema))}.pg_stat_statements s
				where s.dbid = (select oid from pg_database where datname = current_database())
				and s.query !~* '^(begin transaction read only|set local statement_timeout = \\d+|rollback|savepoint tystie_inspect|rollback to savepoint tystie_inspect.*)$'
				order by ${PG_ORDER[sort]} desc nulls last limit ${PERF_ROW_LIMIT}`).catch((err: unknown) => {
				if (/shared_preload_libraries/i.test((err as Error)?.message ?? '')) throw Object.assign(new Error('notPreloaded'), { notPreloaded: true });
				throw err;
			});
			return {
				rows: rows.map((r, n) => ({
					id: `${text(r.id)}:${n}`,
					query: text(r.query).slice(0, QUERY_MAX),
					calls: count(r.calls),
					totalMs: count(r.total_ms),
					meanMs: count(r.mean_ms),
					rows: count(r.rows),
					hitBlocks: num(r.hit),
					readBlocks: num(r.read),
				})),
			};
		} catch (err) {
			if ((err as { notPreloaded?: boolean }).notPreloaded) return { unavailable: 'extension', message: '', extension: { available: true, preloaded: false, created: true } };
			return unavailable(err);
		}
	}

	const metrics = (): Promise<PerfSection<PerfMetric>> =>
		section(async () => {
			const v = await versionNum();
			const [r] = await inspect(`select (select sum(blks_hit)::float8 / nullif(sum(blks_hit) + sum(blks_read), 0) from pg_stat_database where datname = current_database()) as cache_hit,
				(select count(*) from pg_stat_activity${v >= 100000 ? ` where backend_type = 'client backend'` : ''}) as used, current_setting('max_connections') as max_conn,
				(select extract(epoch from stats_reset) * 1000 from pg_stat_database where datname = current_database()) as stats_reset`);
			const out: PerfMetric[] = [];
			if (num(r?.cache_hit) !== null) out.push({ id: 'cacheHit', value: num(r?.cache_hit) ?? 0 });
			out.push({ id: 'connections', value: count(r?.used), max: count(r?.max_conn) });
			if (num(r?.stats_reset) !== null) out.push({ id: 'statsSince', value: num(r?.stats_reset) ?? 0 });
			return out;
		});

	const unusedIndexes = (): Promise<PerfSection<IndexStat>> =>
		section(async () =>
			(
				await inspect(`select s.schemaname as schema, s.relname as table_name, s.indexrelname as index_name, pg_relation_size(s.indexrelid) as size, pg_get_indexdef(s.indexrelid) as def
					from pg_stat_user_indexes s join pg_index i on i.indexrelid = s.indexrelid
					where s.idx_scan = 0 and not i.indisunique and not i.indisprimary and not exists (select 1 from pg_constraint c where c.conindid = s.indexrelid)
					order by size desc, 1, 2, 3 limit ${PERF_ROW_LIMIT + 1}`)
			).map(r => ({ schema: text(r.schema), table: text(r.table_name), index: text(r.index_name), sizeBytes: num(r.size), definition: text(r.def) })),
		);

	const duplicateIndexes = (): Promise<PerfSection<DuplicateIndex>> => section(async () => pgDuplicates(inspect, (await versionNum()) >= 110000, true));

	const missingIndexes = (): Promise<PerfSection<MissingIndexHint>> =>
		section(async () =>
			(
				await inspect(`select schemaname as schema, relname as table_name, seq_scan, coalesce(idx_scan, 0) as idx_scan, seq_tup_read / seq_scan as per_scan, n_live_tup, pg_table_size(relid) as size
					from pg_stat_user_tables
					where seq_scan > 0 and n_live_tup >= 10000 and seq_tup_read / seq_scan >= 1000 and seq_scan > coalesce(idx_scan, 0)
					order by seq_tup_read desc limit ${PERF_ROW_LIMIT + 1}`)
			).map(r => ({ schema: text(r.schema), table: text(r.table_name), seqScans: count(r.seq_scan), idxScans: count(r.idx_scan), rowsPerScan: count(r.per_scan), liveRows: count(r.n_live_tup), sizeBytes: num(r.size) })),
		);

	const tables = (): Promise<PerfSection<TableHealth>> =>
		section(async () =>
			(
				await inspect(`select schemaname as schema, relname as table_name, n_live_tup, n_dead_tup, pg_table_size(relid) as size,
					extract(epoch from last_vacuum) * 1000 as lv, extract(epoch from last_autovacuum) * 1000 as lav, extract(epoch from last_analyze) * 1000 as la, extract(epoch from last_autoanalyze) * 1000 as laa
					from pg_stat_user_tables order by n_dead_tup desc, n_live_tup desc limit ${PERF_ROW_LIMIT + 1}`)
			).map(r => {
				const live = count(r.n_live_tup);
				const dead = count(r.n_dead_tup);
				const size = num(r.size);
				return {
					schema: text(r.schema),
					table: text(r.table_name),
					liveRows: live,
					deadRows: dead,
					sizeBytes: size,
					bloatBytes: size !== null && live + dead > 0 ? Math.round((size * dead) / (live + dead)) : null,
					lastVacuum: iso(r.lv),
					lastAutovacuum: iso(r.lav),
					lastAnalyze: iso(r.la),
					lastAutoanalyze: iso(r.laa),
				};
			}),
		);

	const locks = (): Promise<PerfSection<LockWait>> =>
		section(async () => {
			const v = await versionNum();
			const since = v >= 140000 ? 'coalesce((select min(l.waitstart) from pg_locks l where l.pid = w.pid and not l.granted), w.query_start)' : 'w.query_start';
			return toLocks(
				await inspect(`select w.pid as waiting_id, w.usename as waiting_user, w.query as waiting_query, extract(epoch from now() - ${since}) * 1000 as wait_ms,
					(select string_agg(distinct l.mode || ' ' || coalesce(case when l.database = (select oid from pg_database where datname = current_database()) then l.relation::regclass::text end, l.locktype), ', ')
						from pg_locks l where l.pid = w.pid and not l.granted) as lock_name,
					b.pid as blocking_id, b.usename as blocking_user, b.query as blocking_query, b.state as blocking_state
					from pg_stat_activity w cross join lateral unnest(pg_blocking_pids(w.pid)) as bp(pid) left join pg_stat_activity b on b.pid = bp.pid
					where w.wait_event_type = 'Lock' order by wait_ms desc nulls last limit ${PERF_ROW_LIMIT + 1}`),
			);
		});

	return {
		async report(request: PerformanceRequest): Promise<PerformanceReport> {
			if (request.only === 'statements') return { family: 'postgres', statements: await statements(request.sort) };
			return {
				family: 'postgres',
				...(await sections({
					metrics,
					statements: () => statements(request.sort),
					unusedIndexes,
					duplicateIndexes,
					missingIndexes,
					tables,
					locks,
				})),
			};
		},
	};
}

const toLocks = (rows: Row[]): LockWait[] =>
	rows.map(r => ({
		waitingId: text(r.waiting_id),
		waitingUser: text(r.waiting_user),
		waitingQuery: text(r.waiting_query).slice(0, QUERY_MAX),
		waitMs: num(r.wait_ms) === null ? null : Math.max(0, Math.round(num(r.wait_ms) ?? 0)),
		lock: text(r.lock_name),
		blockingId: text(r.blocking_id),
		blockingUser: text(r.blocking_user),
		blockingQuery: text(r.blocking_query).slice(0, QUERY_MAX),
		blockingState: text(r.blocking_state),
	}));

/** Duplicate btree indexes from pg_index (PostgreSQL and CockroachDB, whose btree is called "prefix"). */
async function pgDuplicates(inspect: Run, includeColumns: boolean, sizes: boolean): Promise<DuplicateIndex[]> {
	const rows = await inspect(`select n.nspname as schema, t.relname as table_name, c.relname as index_name, i.indisunique as uniq, i.indisprimary as pk,
		i.indkey::text as keys, i.indclass::text as classes, i.indoption::text as options, i.indcollation::text as colls, ${includeColumns ? 'i.indnkeyatts' : 'i.indnatts'} as nkeys,
		${sizes ? 'pg_relation_size(i.indexrelid)' : 'null'} as size, pg_get_indexdef(i.indexrelid) as def
		from pg_index i join pg_class c on c.oid = i.indexrelid join pg_class t on t.oid = i.indrelid join pg_namespace n on n.oid = t.relnamespace join pg_am a on a.oid = c.relam
		where a.amname in ('btree', 'prefix') and i.indexprs is null and i.indpred is null and ${NOT_SYSTEM('n.nspname')} and n.nspname not in ('crdb_internal', 'pg_extension')
		and not exists (select 1 from pg_constraint x where x.conindid = i.indexrelid and x.contype = 'x') limit 5000`);
	const split = (value: unknown): string[] => text(value).trim().split(/\s+/).filter(Boolean);
	return findDuplicates(
		rows.map(r => {
			const keys = split(r.keys);
			const n = count(r.nkeys) || keys.length;
			const classes = split(r.classes);
			const options = split(r.options);
			const colls = split(r.colls);
			return {
				schema: text(r.schema),
				table: text(r.table_name),
				index: text(r.index_name),
				unique: r.uniq === true,
				primary: r.pk === true,
				keys: keys.slice(0, n).map((k, i) => `${k} ${classes[i] ?? ''} ${options[i] ?? ''} ${colls[i] ?? ''}`),
				include: keys.slice(n),
				sizeBytes: num(r.size),
				definition: text(r.def),
			};
		}),
	);
}

// ---- CockroachDB ----

const CRDB_STAT = (name: string): string => `(statistics->'statistics'->>'cnt')::float8 * (statistics->'statistics'->'${name}'->>'mean')::float8`;
const CRDB_ORDER: Record<StatementSort, string> = { total: 'total_ms', mean: 'mean_ms', calls: 'calls', rows: 'rows_n', read: 'read' };

/** CockroachDB: crdb_internal instead of pg_stat_statements, index usage and lock tables (no cache numbers, no vacuum). */
export function cockroachPerformance(inspect: Run): Performance {
	const statements = (sort: StatementSort): Promise<PerfSection<StatementStat>> =>
		// CockroachDB's own statements run as "$ internal-…" and "$$ …" applications.
		section(async () =>
			(
				await inspect(`select encode(fingerprint_id, 'hex') as id, max(metadata->>'query') as query, sum((statistics->'statistics'->>'cnt')::int8) as calls,
					sum(${CRDB_STAT('svcLat')}) * 1000 as total_ms, sum(${CRDB_STAT('svcLat')}) * 1000 / nullif(sum((statistics->'statistics'->>'cnt')::float8), 0) as mean_ms,
					sum(${CRDB_STAT('numRows')}) as rows_n, sum(${CRDB_STAT('rowsRead')}) as read
					from crdb_internal.statement_statistics where app_name not like '$%' and metadata->>'db' = current_database()
					group by fingerprint_id order by ${CRDB_ORDER[sort]} desc nulls last limit ${PERF_ROW_LIMIT}`)
			).map((r, n) => ({
				id: `${text(r.id)}:${n}`,
				query: text(r.query).slice(0, QUERY_MAX),
				calls: count(r.calls),
				totalMs: count(r.total_ms),
				meanMs: count(r.mean_ms),
				rows: count(r.rows_n),
				hitBlocks: null,
				readBlocks: null,
				examined: num(r.read),
			})),
		);

	const metrics = (): Promise<PerfSection<PerfMetric>> =>
		section(async () => {
			const [r] = await inspect(`select (select count(*) from crdb_internal.cluster_sessions where status = 'ACTIVE' or status is null) as used, current_setting('max_connections') as max_conn`);
			const max = num(r?.max_conn) ?? -1;
			return [{ id: 'connections', value: count(r?.used), ...(max > 0 ? { max } : {}) }];
		});

	const unusedIndexes = (): Promise<PerfSection<IndexStat>> =>
		section(async () =>
			(
				await inspect(`select t.schema_name, t.name as table_name, i.index_name, i.create_statement as def
					from crdb_internal.table_indexes i join crdb_internal.tables t on t.table_id = i.descriptor_id
					left join crdb_internal.index_usage_statistics u on u.table_id = i.descriptor_id and u.index_id = i.index_id
					where t.database_name = current_database() and i.index_type = 'secondary' and not i.is_unique and coalesce(u.total_reads, 0) = 0
					order by 1, 2, 3 limit ${PERF_ROW_LIMIT + 1}`)
			).map(r => ({ schema: text(r.schema_name), table: text(r.table_name), index: text(r.index_name), sizeBytes: null, definition: text(r.def) })),
		);

	const locks = (): Promise<PerfSection<LockWait>> =>
		section(async () =>
			toLocks(
				await inspect(`select coalesce(ws.pg_backend_pid::text, ws.session_id) as waiting_id, ws.user_name as waiting_user, coalesce(nullif(ws.active_queries, ''), ws.last_active_query) as waiting_query,
					extract(epoch from w.duration) * 1000 as wait_ms, concat(w.lock_strength, ' ', w.schema_name, '.', w.table_name) as lock_name,
					coalesce(hs.pg_backend_pid::text, hs.session_id, h.txn_id::text) as blocking_id, hs.user_name as blocking_user, coalesce(nullif(hs.active_queries, ''), hs.last_active_query) as blocking_query, hs.status as blocking_state
					from crdb_internal.cluster_locks w join crdb_internal.cluster_locks h on h.range_id = w.range_id and h.lock_key = w.lock_key and h.granted
					left join crdb_internal.cluster_transactions wt on wt.id = w.txn_id left join crdb_internal.cluster_sessions ws on ws.session_id = wt.session_id
					left join crdb_internal.cluster_transactions ht on ht.id = h.txn_id left join crdb_internal.cluster_sessions hs on hs.session_id = ht.session_id
					where w.contended and not w.granted and w.database_name = current_database() order by wait_ms desc nulls last limit ${PERF_ROW_LIMIT + 1}`),
			),
		);

	const duplicateIndexes = (): Promise<PerfSection<DuplicateIndex>> => section(() => pgDuplicates(inspect, true, false));

	return {
		async report(request: PerformanceRequest): Promise<PerformanceReport> {
			if (request.only === 'statements') return { family: 'cockroach', statements: await statements(request.sort) };
			return { family: 'cockroach', ...(await sections({ metrics, statements: () => statements(request.sort), unusedIndexes, duplicateIndexes, locks })) };
		},
	};
}

// ---- MySQL / MariaDB ----

const MY_ORDER: Record<StatementSort, string> = { total: 'sum_timer_wait', mean: 'avg_timer_wait', calls: 'count_star', rows: 'sum_rows_sent', read: 'sum_rows_examined' };
const MY_SYSTEM = `('mysql', 'performance_schema', 'information_schema', 'sys')`;

export function mysqlPerformance(inspect: Run): Performance {
	/** performance_schema is a server start option; off, most sections have nothing to read. */
	let psOn: boolean | undefined;
	const performanceSchema = async (): Promise<boolean> => (psOn ??= count((await inspect('select @@performance_schema as on_'))[0]?.on_) === 1);
	const needsPs = async <T>(work: () => Promise<T[]>): Promise<PerfSection<T>> => {
		try {
			if (!(await performanceSchema())) return { unavailable: 'disabled', message: '' };
		} catch (err) {
			return unavailable(err);
		}
		return section(work);
	};

	const statements = (sort: StatementSort): Promise<PerfSection<StatementStat>> =>
		needsPs(async () =>
			// Timers are in picoseconds.
			(
				await inspect(`select coalesce(schema_name, '') as db, digest, digest_text, count_star, sum_timer_wait / 1000000000 as total_ms, avg_timer_wait / 1000000000 as mean_ms,
					sum_rows_sent, sum_rows_examined from performance_schema.events_statements_summary_by_digest
					where digest_text is not null and (schema_name is null or schema_name not in ${MY_SYSTEM}) order by ${MY_ORDER[sort]} desc limit ${PERF_ROW_LIMIT}`)
			).map((r, n) => ({
				id: `${text(r.db)}:${text(r.digest)}:${n}`,
				query: text(r.digest_text).slice(0, QUERY_MAX),
				calls: count(r.count_star),
				totalMs: count(r.total_ms),
				meanMs: count(r.mean_ms),
				rows: count(r.sum_rows_sent),
				hitBlocks: null,
				readBlocks: null,
				examined: num(r.sum_rows_examined),
				database: text(r.db),
			})),
		);

	const metrics = (): Promise<PerfSection<PerfMetric>> =>
		section(async () => {
			const rows = await inspect(`show global status where variable_name in ('Innodb_buffer_pool_read_requests', 'Innodb_buffer_pool_reads', 'Threads_connected', 'Uptime')`);
			const status = new Map(rows.map(r => [text(r.Variable_name ?? r.VARIABLE_NAME).toLowerCase(), num(r.Value ?? r.VALUE)]));
			const [max] = await inspect('select @@max_connections as max_conn');
			const requests = status.get('innodb_buffer_pool_read_requests') ?? 0;
			const reads = status.get('innodb_buffer_pool_reads') ?? 0;
			const out: PerfMetric[] = [];
			if (requests >= 10_000) out.push({ id: 'cacheHit', value: Math.max(0, 1 - reads / requests) });
			out.push({ id: 'connections', value: status.get('threads_connected') ?? 0, max: count(max?.max_conn) });
			const uptime = status.get('uptime');
			if (uptime) out.push({ id: 'statsSince', value: Date.now() - uptime * 1000 });
			return out;
		});

	const unusedIndexes = (): Promise<PerfSection<IndexStat>> =>
		needsPs(async () => {
			// As sys.schema_unused_indexes, minus unique indexes and those of foreign keys (they are needed);
			// sizes where mysql.innodb_index_stats may be read.
			const rows = await inspect(`select u.object_schema as schema_name, u.object_name as table_name, u.index_name
				from performance_schema.table_io_waits_summary_by_index_usage u
				where u.index_name is not null and u.index_name <> 'PRIMARY' and u.count_star = 0 and u.object_schema not in ${MY_SYSTEM}
				and not exists (select 1 from information_schema.statistics s where s.table_schema = u.object_schema and s.table_name = u.object_name and s.index_name = u.index_name and s.non_unique = 0)
				and not exists (select 1 from information_schema.table_constraints c where c.table_schema = u.object_schema and c.table_name = u.object_name and c.constraint_name = u.index_name and c.constraint_type = 'FOREIGN KEY')
				order by 1, 2, 3 limit ${PERF_ROW_LIMIT + 1}`);
			const sizes = await indexSizes(inspect);
			return rows
				.map(r => ({ schema: text(r.schema_name), table: text(r.table_name), index: text(r.index_name), sizeBytes: sizes.get(`${text(r.schema_name)}.${text(r.table_name)}.${text(r.index_name)}`) ?? null }))
				.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
		});

	const duplicateIndexes = (): Promise<PerfSection<DuplicateIndex>> =>
		section(async () => {
			// As sys.schema_redundant_indexes, from information_schema (works without performance_schema). MySQL 8 names
			// information_schema's columns in capitals unless aliased.
			const rows = await inspect(`select table_schema as schema_name, table_name as table_name, index_name as index_name, non_unique as non_unique, column_name as column_name,
				coalesce(sub_part, '') as sub_part, collation as col_order
				from information_schema.statistics where table_schema not in ${MY_SYSTEM} and index_type = 'BTREE' and column_name is not null order by 1, 2, 3, seq_in_index limit 20000`);
			const sizes = await indexSizes(inspect);
			const map = new Map<string, IndexShape>();
			for (const r of rows) {
				const key = `${text(r.schema_name)}.${text(r.table_name)}.${text(r.index_name)}`;
				const shape = map.get(key) ?? {
					schema: text(r.schema_name),
					table: text(r.table_name),
					index: text(r.index_name),
					unique: count(r.non_unique) === 0,
					primary: text(r.index_name) === 'PRIMARY',
					keys: [],
					include: [],
					sizeBytes: sizes.get(key) ?? null,
				};
				shape.keys.push(`${text(r.column_name)} ${text(r.sub_part)} ${text(r.col_order)}`);
				map.set(key, shape);
			}
			return findDuplicates([...map.values()]);
		});

	const locks = (): Promise<PerfSection<LockWait>> =>
		section(async () => {
			const columns = `r.trx_mysql_thread_id as waiting_id, rp.user as waiting_user, r.trx_query as waiting_query, timestampdiff(microsecond, r.trx_wait_started, now(6)) / 1000 as wait_ms,
				b.trx_mysql_thread_id as blocking_id, bp.user as blocking_user, b.trx_query as blocking_query, coalesce(bp.command, b.trx_state) as blocking_state`;
			const joins = `join information_schema.processlist rp on rp.id = r.trx_mysql_thread_id left join information_schema.processlist bp on bp.id = b.trx_mysql_thread_id`;
			try {
				// MySQL 8: performance_schema.data_lock_waits.
				return toLocks(
					await inspect(`select ${columns}, concat(l.lock_mode, ' ', l.lock_type, ' ', coalesce(concat(l.object_schema, '.', l.object_name), '')) as lock_name
						from performance_schema.data_lock_waits w join information_schema.innodb_trx r on r.trx_id = w.requesting_engine_transaction_id
						join information_schema.innodb_trx b on b.trx_id = w.blocking_engine_transaction_id
						left join performance_schema.data_locks l on l.engine_lock_id = w.requesting_engine_lock_id ${joins} order by wait_ms desc limit ${PERF_ROW_LIMIT + 1}`),
				);
			} catch (err) {
				if (classify(err) === 'privilege' || classify(err) === 'timeout') throw err;
				// MariaDB and MySQL 5.7: information_schema.innodb_lock_waits.
				return toLocks(
					await inspect(`select ${columns}, concat(l.lock_mode, ' ', l.lock_type, ' ', coalesce(l.lock_table, '')) as lock_name
						from information_schema.innodb_lock_waits w join information_schema.innodb_trx r on r.trx_id = w.requesting_trx_id
						join information_schema.innodb_trx b on b.trx_id = w.blocking_trx_id
						left join information_schema.innodb_locks l on l.lock_id = w.requested_lock_id ${joins} order by wait_ms desc limit ${PERF_ROW_LIMIT + 1}`),
				);
			}
		});

	return {
		async report(request: PerformanceRequest): Promise<PerformanceReport> {
			if (request.only === 'statements') return { family: 'mysql', statements: await statements(request.sort) };
			return { family: 'mysql', ...(await sections({ metrics, statements: () => statements(request.sort), unusedIndexes, duplicateIndexes, locks })) };
		},
	};
}

/** schema.table.index → bytes, where mysql.innodb_index_stats may be read (empty otherwise). */
async function indexSizes(inspect: Run): Promise<Map<string, number>> {
	try {
		const rows = await inspect(`select database_name, table_name, index_name, stat_value * @@innodb_page_size as size from mysql.innodb_index_stats where stat_name = 'size' and database_name not in ${MY_SYSTEM}`);
		return new Map(rows.map(r => [`${text(r.database_name)}.${text(r.table_name)}.${text(r.index_name)}`, count(r.size)]));
	} catch {
		return new Map();
	}
}

// ---- SQL Server ----

const MS_ORDER: Record<StatementSort, string> = { total: 'total_ms', mean: 'mean_ms', calls: 'calls', rows: 'rows_n', read: 'physical' };

export function sqlServerPerformance(inspect: Run): Performance {
	const statements = (sort: StatementSort): Promise<PerfSection<StatementStat>> =>
		section(async () =>
			(
				await inspect(`with q as (
					select qs.query_hash, qs.execution_count, qs.total_elapsed_time, qs.total_rows, qs.total_logical_reads, qs.total_physical_reads, db_name(st.dbid) as db,
						substring(st.text, qs.statement_start_offset / 2 + 1, (case qs.statement_end_offset when -1 then datalength(st.text) else qs.statement_end_offset end - qs.statement_start_offset) / 2 + 1) as stmt
					from sys.dm_exec_query_stats qs cross apply sys.dm_exec_sql_text(qs.sql_handle) st)
				select top ${PERF_ROW_LIMIT} convert(varchar(20), query_hash, 1) as id, max(stmt) as query, max(db) as db, sum(execution_count) as calls,
					sum(total_elapsed_time) / 1000.0 as total_ms, sum(total_elapsed_time) / 1000.0 / nullif(sum(execution_count), 0) as mean_ms,
					sum(total_rows) as rows_n, sum(total_logical_reads) as logical, sum(total_physical_reads) as physical
				from q group by query_hash order by ${MS_ORDER[sort]} desc`)
			).map((r, n) => {
				const logical = num(r.logical);
				const physical = num(r.physical);
				return {
					id: `${text(r.id)}:${n}`,
					query: text(r.query).trim().slice(0, QUERY_MAX),
					calls: count(r.calls),
					totalMs: count(r.total_ms),
					meanMs: count(r.mean_ms),
					rows: count(r.rows_n),
					// Logical reads are pages read from the buffer pool, physical ones had to come from disk first.
					hitBlocks: logical === null ? null : Math.max(0, logical - (physical ?? 0)),
					readBlocks: physical,
					database: text(r.db),
				};
			}),
		);

	const metrics = (): Promise<PerfSection<PerfMetric>> =>
		section(async () => {
			const [r] = await inspect(`select
				(select cast(a.cntr_value as float) / nullif(b.cntr_value, 0) from sys.dm_os_performance_counters a join sys.dm_os_performance_counters b on b.object_name = a.object_name and b.counter_name = 'Buffer cache hit ratio base'
					where a.counter_name = 'Buffer cache hit ratio' and a.object_name like '%Buffer Manager%') as cache_hit,
				(select count(*) from sys.dm_exec_sessions where is_user_process = 1) as used, @@max_connections as max_conn,
				(select datediff_big(millisecond, '1970-01-01', sqlserver_start_time) from sys.dm_os_sys_info) as started`);
			const out: PerfMetric[] = [];
			if (num(r?.cache_hit) !== null) out.push({ id: 'cacheHit', value: Math.min(1, num(r?.cache_hit) ?? 0) });
			out.push({ id: 'connections', value: count(r?.used), max: count(r?.max_conn) });
			if (num(r?.started) !== null) out.push({ id: 'statsSince', value: num(r?.started) ?? 0 });
			return out;
		});

	const missingIndexes = (): Promise<PerfSection<MissingIndexHint>> =>
		section(async () =>
			(
				await inspect(`select top ${PERF_ROW_LIMIT + 1} object_schema_name(d.object_id, d.database_id) as schema_name, object_name(d.object_id, d.database_id) as table_name,
					d.equality_columns, d.inequality_columns, d.included_columns, s.avg_user_impact as impact, s.user_seeks + s.user_scans as uses
					from sys.dm_db_missing_index_details d join sys.dm_db_missing_index_groups g on g.index_handle = d.index_handle
					join sys.dm_db_missing_index_group_stats s on s.group_handle = g.index_group_handle
					where d.database_id = db_id() order by s.avg_total_user_cost * s.avg_user_impact * (s.user_seeks + s.user_scans) desc`)
			).map(r => ({
				schema: text(r.schema_name),
				table: text(r.table_name),
				equality: text(r.equality_columns),
				inequality: text(r.inequality_columns),
				include: text(r.included_columns),
				impact: num(r.impact) ?? undefined,
				uses: count(r.uses),
			})),
		);

	const unusedIndexes = (): Promise<PerfSection<IndexStat>> =>
		section(async () =>
			(
				await inspect(`select top ${PERF_ROW_LIMIT + 1} schema_name(o.schema_id) as schema_name, o.name as table_name, i.name as index_name, coalesce(u.user_updates, 0) as writes,
					(select sum(ps.used_page_count) * 8192 from sys.dm_db_partition_stats ps where ps.object_id = i.object_id and ps.index_id = i.index_id) as size
					from sys.indexes i join sys.objects o on o.object_id = i.object_id
					left join sys.dm_db_index_usage_stats u on u.object_id = i.object_id and u.index_id = i.index_id and u.database_id = db_id()
					where o.is_ms_shipped = 0 and o.type = 'U' and i.type_desc = 'NONCLUSTERED' and i.is_primary_key = 0 and i.is_unique = 0 and i.is_unique_constraint = 0 and i.is_hypothetical = 0
					and coalesce(u.user_seeks, 0) + coalesce(u.user_scans, 0) + coalesce(u.user_lookups, 0) = 0
					order by size desc`)
			).map(r => ({ schema: text(r.schema_name), table: text(r.table_name), index: text(r.index_name), sizeBytes: num(r.size), writes: num(r.writes) })),
		);

	const duplicateIndexes = (): Promise<PerfSection<DuplicateIndex>> =>
		section(async () => {
			const rows = await inspect(`select top 20000 schema_name(o.schema_id) as schema_name, o.name as table_name, i.name as index_name, i.is_unique as uniq, i.is_primary_key as pk,
				c.name as column_name, ic.is_included_column as included, ic.is_descending_key as descending, ic.key_ordinal,
				(select sum(ps.used_page_count) * 8192 from sys.dm_db_partition_stats ps where ps.object_id = i.object_id and ps.index_id = i.index_id) as size
				from sys.indexes i join sys.objects o on o.object_id = i.object_id join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
				join sys.columns c on c.object_id = ic.object_id and c.column_id = ic.column_id
				where o.is_ms_shipped = 0 and o.type = 'U' and i.type in (1, 2) and i.has_filter = 0 and i.is_hypothetical = 0
				order by 1, 2, 3, ic.is_included_column, ic.key_ordinal`);
			const map = new Map<string, IndexShape>();
			for (const r of rows) {
				const key = `${text(r.schema_name)}.${text(r.table_name)}.${text(r.index_name)}`;
				const shape = map.get(key) ?? { schema: text(r.schema_name), table: text(r.table_name), index: text(r.index_name), unique: r.uniq === true, primary: r.pk === true, keys: [], include: [], sizeBytes: num(r.size) };
				if (r.included === true) shape.include.push(text(r.column_name));
				else shape.keys.push(`${text(r.column_name)} ${r.descending === true ? 'desc' : 'asc'}`);
				map.set(key, shape);
			}
			return findDuplicates([...map.values()]);
		});

	const locks = (): Promise<PerfSection<LockWait>> =>
		section(async () =>
			toLocks(
				await inspect(`select top ${PERF_ROW_LIMIT + 1} r.session_id as waiting_id, s.login_name as waiting_user, t.text as waiting_query, r.wait_time as wait_ms,
					concat(r.wait_type, ' ', r.wait_resource) as lock_name, r.blocking_session_id as blocking_id, bs.login_name as blocking_user, bt.text as blocking_query,
					coalesce(br.status, bs.status) as blocking_state
					from sys.dm_exec_requests r join sys.dm_exec_sessions s on s.session_id = r.session_id outer apply sys.dm_exec_sql_text(r.sql_handle) t
					left join sys.dm_exec_sessions bs on bs.session_id = r.blocking_session_id left join sys.dm_exec_requests br on br.session_id = r.blocking_session_id
					left join sys.dm_exec_connections bc on bc.session_id = r.blocking_session_id outer apply sys.dm_exec_sql_text(bc.most_recent_sql_handle) bt
					where r.blocking_session_id <> 0 order by r.wait_time desc`),
			),
		);

	return {
		async report(request: PerformanceRequest): Promise<PerformanceReport> {
			if (request.only === 'statements') return { family: 'sqlserver', statements: await statements(request.sort) };
			return { family: 'sqlserver', ...(await sections({ metrics, statements: () => statements(request.sort), missingIndexes, unusedIndexes, duplicateIndexes, locks })) };
		},
	};
}
