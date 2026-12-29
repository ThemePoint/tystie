import type { ActivitySession } from '../../shared/ipc';
import { toNumber } from './types';
import type { Row, Run } from './catalog';

/**
 * What runs on the server right now (other sessions, their statement, who blocks whom) and stopping
 * one of them. Same `run(sql)` contract as the catalog. Statement texts go to the screen only.
 */

const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));
const ids = (value: unknown): string[] =>
	text(value)
		.replace(/[{}]/g, '')
		.split(',')
		.map(s => s.trim())
		.filter(Boolean);
/** Session ids are numbers on every server; anything else is refused before it reaches SQL. */
const sessionId = (id: string): number => {
	if (!/^\d{1,10}$/.test(id)) throw new Error('Invalid session id');
	return Number(id);
};

const ms = (value: unknown): number | null => (value === null || value === undefined || value === '' ? null : Math.max(0, Math.round(toNumber(value))));

export const toSessions = (rows: Row[]): ActivitySession[] =>
	rows.map(r => ({
		id: text(r.id),
		user: text(r.user_name),
		client: text(r.client),
		database: text(r.db),
		application: text(r.application),
		state: text(r.state),
		wait: text(r.wait),
		// Without a start time (MySQL reports seconds running), it is derived here, free of server time zones.
		startedAt: r.started !== null && r.started !== undefined ? new Date(text(r.started)).toISOString() : r.duration_ms !== null && r.duration_ms !== undefined ? new Date(Date.now() - toNumber(r.duration_ms)).toISOString() : null,
		durationMs: r.duration_ms === null || r.duration_ms === undefined ? null : Math.max(0, Math.round(toNumber(r.duration_ms))),
		query: text(r.query).slice(0, 20_000),
		blockedBy: ids(r.blocked_by),
		lock: r.lock_mode || r.lock_relation ? { mode: text(r.lock_mode), relation: text(r.lock_relation), waitMs: ms(r.lock_ms) } : null,
		idleInTransactionMs: ms(r.idle_tx_ms),
	}));

export interface Activity {
	sessions(): Promise<ActivitySession[]>;
	/** `cancel` stops the running statement; otherwise the whole session is ended. */
	stop(id: string, cancel: boolean): Promise<void>;
}

/**
 * PostgreSQL: the lock a waiting session asks for (mode, the table from pg_class, since when; waitstart
 * exists from version 14 on, read through to_jsonb so older servers simply have none). A row lock is a
 * wait on the other transaction's id: the table is then the one the waiter already holds a lock on.
 */
const PG_LOCK = `left join lateral (
					select string_agg(distinct l.mode, ', ') filter (where not l.granted) as mode,
						coalesce(string_agg(distinct n.nspname || '.' || c.relname, ', ') filter (where not l.granted and c.oid is not null),
							string_agg(distinct n.nspname || '.' || c.relname, ', ') filter (where l.granted and c.relkind in ('r', 'p', 'm') and n.nspname not in ('pg_catalog', 'information_schema')),
							string_agg(distinct l.locktype, ', ') filter (where not l.granted)) as relation,
						min((to_jsonb(l) ->> 'waitstart')::timestamptz) filter (where not l.granted) as since
					from pg_locks l left join pg_class c on c.oid = l.relation and l.database = (select oid from pg_database where datname = current_database())
					left join pg_namespace n on n.oid = c.relnamespace
					where a.wait_event_type = 'Lock' and l.pid = a.pid) lk on true`;

export const postgresActivity = (run: Run, flavor: 'postgres' | 'cockroach' = 'postgres'): Activity => ({
	sessions: async () =>
		toSessions(
			await run(`select a.pid as id, a.usename as user_name, coalesce(host(a.client_addr), case when a.client_port = -1 then 'socket' else '' end) as client, a.datname as db,
				a.application_name as application, coalesce(a.state, a.backend_type) as state, concat_ws(': ', a.wait_event_type, a.wait_event) as wait,
				a.query_start as started, extract(epoch from (now() - a.query_start)) * 1000 as duration_ms, a.query, ${flavor === 'cockroach' ? 'null' : 'pg_blocking_pids(a.pid)::text'} as blocked_by,
				case when a.state like 'idle in transaction%' then extract(epoch from (now() - a.state_change)) * 1000 end as idle_tx_ms,
				${flavor === 'cockroach' ? 'null as lock_mode, null as lock_relation, null as lock_ms' : `lk.mode as lock_mode, lk.relation as lock_relation, extract(epoch from (now() - coalesce(lk.since, a.query_start))) * 1000 as lock_ms`}
				from pg_stat_activity a ${flavor === 'cockroach' ? '' : PG_LOCK}
				where a.pid <> pg_backend_pid() and a.backend_type = 'client backend' order by (a.state = 'active') desc, a.query_start nulls last limit 1000`),
		),
	stop: async (id: string, cancel: boolean) => {
		await run(`select ${cancel ? 'pg_cancel_backend' : 'pg_terminate_backend'}(${sessionId(id)})`);
	},
});

/** Amazon Redshift: running queries from stv_recents (pg_stat_activity there has PostgreSQL 8's columns). */
export const redshiftActivity = (run: Run): Activity => ({
	sessions: async () =>
		toSessions(
			await run(`select pid as id, trim(user_name) as user_name, '' as client, trim(db_name) as db, '' as application, trim(status) as state, '' as wait,
				starttime as started, duration / 1000 as duration_ms, trim(query) as query, null as blocked_by
				from stv_recents where status = 'Running' and pid <> pg_backend_pid() order by starttime limit 1000`),
		),
	stop: async (id: string, cancel: boolean) => {
		await run(`select ${cancel ? 'pg_cancel_backend' : 'pg_terminate_backend'}(${sessionId(id)})`);
	},
});

export const mysqlActivity = (run: Run): Activity => ({
	async sessions() {
		const waitsFrom = `from performance_schema.data_lock_waits w
				join performance_schema.threads r on r.thread_id = w.requesting_thread_id join performance_schema.threads b on b.thread_id = w.blocking_thread_id`;
		const [rows, waits, open, apps] = await Promise.all([
			run(`select id, user as user_name, substring_index(host, ':', 1) as client, db, '' as application, coalesce(state, command) as state, command as wait,
				null as started, case when command = 'Sleep' then null else time * 1000 end as duration_ms, time * 1000 as state_ms, info as query
				from information_schema.processlist where id <> connection_id() and command <> 'Daemon' order by command = 'Sleep', time desc limit 1000`),
			// Needs performance_schema (MySQL 8); without it nobody is shown as blocked. Lock details need PROCESS too.
			run(`select r.processlist_id as waiting, b.processlist_id as blocking, l.lock_mode as mode, concat_ws('.', l.object_schema, l.object_name) as relation,
				timestampdiff(microsecond, t.trx_wait_started, now(6)) / 1000 as wait_ms ${waitsFrom}
				left join performance_schema.data_locks l on l.engine_lock_id = w.requesting_engine_lock_id
				left join information_schema.innodb_trx t on t.trx_id = w.requesting_engine_transaction_id`)
				.catch(() => run(`select r.processlist_id as waiting, b.processlist_id as blocking ${waitsFrom}`))
				.catch(() => [] as Row[]),
			// Sessions with an open transaction (a sleeping one then is "idle in transaction").
			run(`select trx_mysql_thread_id as id from information_schema.innodb_trx`).catch(() => [] as Row[]),
			// The program name clients send (tystie sends its own).
			run(`select processlist_id as id, attr_value as app from performance_schema.session_connect_attrs where attr_name = 'program_name'`).catch(() => [] as Row[]),
		]);
		const blockers = new Map<string, Set<string>>();
		const locks = new Map<string, Row>();
		for (const w of waits) {
			blockers.set(text(w.waiting), (blockers.get(text(w.waiting)) ?? new Set()).add(text(w.blocking)));
			if (!locks.has(text(w.waiting))) locks.set(text(w.waiting), w);
		}
		const inTransaction = new Set(open.map(o => text(o.id)));
		const appOf = new Map(apps.map(a => [text(a.id), text(a.app)]));
		return toSessions(
			rows.map(r => {
				const id = text(r.id);
				const lock = locks.get(id);
				return {
					...r,
					application: appOf.get(id) ?? '',
					blocked_by: [...(blockers.get(id) ?? [])].join(','),
					lock_mode: lock?.mode ?? null,
					lock_relation: lock?.relation ?? null,
					lock_ms: lock?.wait_ms ?? null,
					idle_tx_ms: text(r.wait) === 'Sleep' && inTransaction.has(id) ? r.state_ms : null,
				};
			}),
		);
	},
	stop: async (id: string, cancel: boolean) => {
		await run(`kill ${cancel ? 'query ' : ''}${sessionId(id)}`);
	},
});

export const sqlServerActivity = (run: Run): Activity => ({
	sessions: async () =>
		toSessions(
			await run(`select top 1000 s.session_id as id, s.login_name as user_name, coalesce(c.client_net_address, s.host_name) as client, db_name(s.database_id) as db,
				s.program_name as application, coalesce(r.status, s.status) as state, coalesce(r.wait_type, '') as wait, r.start_time as started,
				datediff_big(millisecond, r.start_time, sysdatetime()) as duration_ms, t.text as query, nullif(cast(r.blocking_session_id as varchar(10)), '0') as blocked_by,
				case when r.session_id is null and s.open_transaction_count > 0 then datediff_big(millisecond, s.last_request_end_time, sysdatetime()) end as idle_tx_ms,
				lk.request_mode as lock_mode, lk.relation as lock_relation, case when lk.request_mode is not null then r.wait_time end as lock_ms
				from sys.dm_exec_sessions s left join sys.dm_exec_requests r on r.session_id = s.session_id left join sys.dm_exec_connections c on c.session_id = s.session_id
				outer apply sys.dm_exec_sql_text(r.sql_handle) t
				outer apply (select top 1 l.request_mode, coalesce(
					case when l.resource_type = 'OBJECT' then object_schema_name(l.resource_associated_entity_id, l.resource_database_id) + '.' + object_name(l.resource_associated_entity_id, l.resource_database_id) end,
					(select top 1 object_schema_name(p.object_id) + '.' + object_name(p.object_id) from sys.partitions p where p.hobt_id = l.resource_associated_entity_id and l.resource_database_id = db_id()),
					l.resource_type) as relation
					from sys.dm_tran_locks l where r.blocking_session_id > 0 and l.request_session_id = s.session_id and l.request_status = 'WAIT') lk where s.is_user_process = 1 and s.session_id <> @@spid order by case when r.session_id is null then 1 else 0 end, r.start_time`),
		),
	// SQL Server cannot stop only the statement from outside; KILL ends the session (and rolls back).
	stop: async (id: string) => {
		await run(`kill ${sessionId(id)}`);
	},
});
