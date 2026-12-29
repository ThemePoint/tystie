import { z } from 'zod';
import type { Connection } from '../../shared/ipc';
import { dialectOf, type PlatformId } from '../../shared/platforms';
import { literal, qualifiedName, quoteIdent } from '../../shared/sqlNames';
import { bucketBound, inspectable, PROFILE_BUCKETS, PROFILE_TIMEOUT_MS, PROFILE_TOP, REF_COUNT_CAP, type ColumnProfile, type InspectRequest, type InspectResponse, type ProfileBucket, type ProfileKind, type RefCountItem } from '../../shared/inspect';
import { query } from './sessions';

/**
 * Read-only looks at table data (see shared/inspect): foreign key counts and column profiles. Every
 * statement is a plain SELECT with a row limit, run through sessions.query (so read-only connections
 * and the write guard apply as for any statement), and each one stops waiting after a timeout.
 */

const name = z.string().min(1).max(500);
const cell = z.string().max(10_000).nullable();
const requestSchema = z.discriminatedUnion('op', [
	z.object({
		op: z.literal('refCounts'),
		requestId: z.string().min(1).max(100),
		items: z.array(z.object({ schema: z.string().max(500), table: name, columns: z.array(name).min(1).max(32), values: z.array(cell).max(32) }).refine(i => i.columns.length === i.values.length)).max(60),
	}),
	z.object({
		op: z.literal('profile'),
		requestId: z.string().min(1).max(100),
		schema: z.string().max(500),
		table: name,
		column: name,
		kind: z.enum(['number', 'time', 'text', 'other']),
		sample: z.number().int().min(0).max(100_000_000),
		where: z.string().max(100_000).optional(),
	}),
	z.object({ op: z.literal('cancel'), requestId: z.string().min(1).max(100) }),
]);

/** Requests the renderer gave up on (another row, panel closed): their remaining statements are skipped. */
const cancelled = new Set<string>();
const running = new Set<string>();

class Cancelled extends Error {
	constructor() {
		super('Cancelled');
	}
}

/** Waits at most `ms` for a statement. The statement itself is bounded by its row limit (and MySQL's own timeout). */
async function timed<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => (timer = setTimeout(() => reject(new Error(`No answer within ${Math.round(ms / 1000)} s`)), ms)));
	try {
		return await Promise.race([work, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** MySQL stops a SELECT itself after its hint's time (MariaDB reads the hint as a comment). */
function withTimeoutHint(engine: PlatformId, sql: string, ms: number): string {
	return dialectOf(engine) === 'mysql' ? sql.replace(/^select\b/i, `select /*+ MAX_EXECUTION_TIME(${ms}) */`) : sql;
}

async function run(id: string, engine: PlatformId, requestId: string, sql: string, maxRows: number, ms: number = PROFILE_TIMEOUT_MS): Promise<(string | null)[][]> {
	if (cancelled.has(requestId)) throw new Cancelled();
	const result = await timed(query(id, withTimeoutHint(engine, sql, ms), maxRows), ms);
	if (cancelled.has(requestId)) throw new Cancelled();
	return result.rows;
}

/** `select <what> from (<from>) s` row limit: TOP for SQL Server, LIMIT elsewhere. */
function limited(engine: PlatformId, select: string, from: string, where: string, limit: number): string {
	if (limit <= 0) return `select ${select} from ${from}${where}`;
	return dialectOf(engine) === 'sqlserver' ? `select top ${limit} ${select} from ${from}${where}` : `select ${select} from ${from}${where} limit ${limit}`;
}

const whereOf = (engine: PlatformId, columns: string[], values: (string | null)[]): string => columns.map((c, i) => (values[i] === null ? `${quoteIdent(engine, c)} is null` : `${quoteIdent(engine, c)} = ${literal(engine, values[i])}`)).join(' and ');

/** Rows pointing at one row, per foreign key; counting stops at REF_COUNT_CAP + 1 rows, so huge tables are never scanned. */
async function refCounts(id: string, engine: PlatformId, requestId: string, items: RefCountItem[]): Promise<(number | null)[]> {
	const counts: (number | null)[] = [];
	for (const item of items) {
		// A NULL key points nowhere.
		if (item.values.some(v => v === null)) {
			counts.push(0);
			continue;
		}
		const inner = limited(engine, '1 as x', qualifiedName(engine, item.schema, item.table), ` where ${whereOf(engine, item.columns, item.values)}`, REF_COUNT_CAP + 1);
		try {
			const rows = await run(id, engine, requestId, `select count(*) as n from (${inner}) s`, 1, 10_000);
			const n = Number(rows[0]?.[0]);
			counts.push(Number.isFinite(n) ? n : null);
		} catch (err) {
			if (err instanceof Cancelled) throw err;
			counts.push(null);
		}
	}
	return counts;
}

// ---- column profile ----

interface Dialect {
	/** The column as profiled: text kinds as text (enums, JSON, UUIDs count and group as text). */
	value(column: string, kind: ProfileKind): string;
	/** Characters of a text value. */
	length(v: string): string;
	/** A number or time as a floating point number (times: seconds since 1970). */
	real(v: string, kind: ProfileKind): string;
	floor(x: string): string;
	/** The mean of a time column, in its own type. */
	avgTime(v: string): string;
	avgNumber(v: string): string;
}

const DIALECTS: Record<string, Dialect> = {
	postgres: {
		value: (c, kind) => (kind === 'text' || kind === 'other' ? `cast(${c} as text)` : c),
		length: v => `length(${v})`,
		real: (v, kind) => (kind === 'time' ? `extract(epoch from ${v})::float8` : `cast(${v} as double precision)`),
		floor: x => `floor(${x})`,
		avgTime: v => `min(${v}) + make_interval(secs => avg(extract(epoch from ${v})::float8) - min(extract(epoch from ${v})::float8))`,
		avgNumber: v => `avg(${v})`,
	},
	duckdb: {
		value: (c, kind) => (kind === 'text' || kind === 'other' ? `cast(${c} as varchar)` : c),
		length: v => `length(${v})`,
		real: (v, kind) => (kind === 'time' ? `cast(epoch(${v}) as double)` : `cast(${v} as double)`),
		floor: x => `floor(${x})`,
		avgTime: v => `to_timestamp(avg(epoch(${v})))`,
		avgNumber: v => `avg(${v})`,
	},
	mysql: {
		value: (c, kind) => (kind === 'other' ? `cast(${c} as char)` : c),
		length: v => `char_length(${v})`,
		real: (v, kind) => (kind === 'time' ? `(unix_timestamp(${v}) * 1.0)` : `(${v} * 1.0)`),
		floor: x => `floor(${x})`,
		avgTime: v => `date_add(min(${v}), interval round(avg(unix_timestamp(${v})) - min(unix_timestamp(${v}))) second)`,
		avgNumber: v => `avg(${v})`,
	},
	sqlserver: {
		value: (c, kind) => (kind === 'other' ? `cast(${c} as nvarchar(4000))` : c),
		length: v => `len(${v})`,
		real: (v, kind) => (kind === 'time' ? `(cast(datediff(minute, '1970-01-01', ${v}) as float) * 60)` : `cast(${v} as float)`),
		floor: x => `floor(${x})`,
		avgTime: v => `dateadd(minute, cast(avg(cast(datediff(minute, '1970-01-01', ${v}) as float)) - min(cast(datediff(minute, '1970-01-01', ${v}) as float)) as int), cast(min(${v}) as datetime2))`,
		avgNumber: v => `avg(cast(${v} as float))`,
	},
	sqlite: {
		value: c => c,
		length: v => `length(${v})`,
		real: (v, kind) => (kind === 'time' ? `((julianday(${v}) - 2440587.5) * 86400.0)` : `cast(${v} as real)`),
		// Values are at or above the lowest bucket's start: truncating is flooring.
		floor: x => `cast(${x} as integer)`,
		avgTime: v => `datetime(avg(julianday(${v})))`,
		avgNumber: v => `avg(${v})`,
	},
};

const num = (v: string | null | undefined): number => (v === null || v === undefined ? NaN : Number(v));
const text = (v: string | null | undefined): string | undefined => (v === null || v === undefined ? undefined : v);

async function profile(id: string, engine: PlatformId, request: Extract<InspectRequest, { op: 'profile' }>): Promise<ColumnProfile> {
	const started = Date.now();
	const d = DIALECTS[dialectOf(engine)];
	if (!d) throw new Error('This database has no column profile');
	const { kind, sample, requestId } = request;
	const table = qualifiedName(engine, request.schema, request.table);
	const where = request.where?.trim() ? ` where ${request.where.trim()}` : '';
	const source = `(${limited(engine, `${d.value(quoteIdent(engine, request.column), kind)} as v`, table, where, sample > 0 ? sample + 1 : 0)}) s`;
	const go = (sql: string, maxRows: number): Promise<(string | null)[][]> => run(id, engine, requestId, sql, maxRows);

	// 1. Counts and range in one pass.
	const ranged = kind === 'number' || kind === 'time';
	const parts = ['count(*) as n', 'count(v) as nn', 'count(distinct v) as d'];
	if (ranged) parts.push('min(v) as lo', 'max(v) as hi', `${kind === 'time' ? d.avgTime('v') : d.avgNumber('v')} as av`, `min(${d.real('v', kind)}) as rlo`, `max(${d.real('v', kind)}) as rhi`);
	if (kind === 'text') parts.push(`min(${d.length('v')}) as llo`, `max(${d.length('v')}) as lhi`, `avg(${d.length('v')} * 1.0) as lav`);
	const [stats = []] = await go(`select ${parts.join(', ')} from ${source}`, 1);
	const total = num(stats[0]);
	const sampled = sample > 0 && total > sample;
	// The sample read one row more than it keeps, to know there are more: that row is left out of the numbers.
	const rows = sampled ? sample : total;
	const nonNull = Math.min(num(stats[1]), rows);
	const out: ColumnProfile = { kind, rows, nulls: Math.max(0, rows - nonNull), distinct: Math.min(num(stats[2]), nonNull), sampled, top: [], durationMs: 0 };
	if (ranged) Object.assign(out, { min: text(stats[3]), max: text(stats[4]), avg: text(stats[5]) });
	if (kind === 'text' && nonNull > 0) out.length = { min: num(stats[3]), max: num(stats[4]), avg: num(stats[5]) };

	// 2. The most frequent values.
	if (nonNull > 0) {
		const top = await go(`${limited(engine, 'v, count(*) as n', source, ' where v is not null group by v order by count(*) desc', PROFILE_TOP)}`, PROFILE_TOP);
		out.top = top.map(r => ({ value: r[0] ?? '', count: num(r[1]) }));
	}

	// 3. Distribution of numbers and times over equal buckets.
	const lo = num(stats[6]);
	const hi = num(stats[7]);
	if (ranged && nonNull > 0 && Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) {
		const small = kind === 'number' && Number.isInteger(lo) && Number.isInteger(hi) && hi - lo < PROFILE_BUCKETS;
		const buckets = small ? hi - lo + 1 : PROFILE_BUCKETS;
		const width = small ? 1 : (hi - lo) / PROFILE_BUCKETS;
		const b = d.floor(`(${d.real('v', kind)} - ${lo}) / ${width}`);
		const counted = await go(`select b, count(*) as n from (select ${b} as b from ${source} where v is not null) h group by b`, buckets + 2);
		const histogram: ProfileBucket[] = Array.from({ length: buckets }, (_x, i) => ({ from: bucketBound(lo + i * width, kind, width), to: bucketBound(small ? lo + i : lo + (i + 1) * width, kind, width), count: 0 }));
		for (const [bucket, n] of counted) {
			const i = Math.min(buckets - 1, Math.max(0, Math.floor(num(bucket))));
			if (Number.isFinite(i)) histogram[i].count += num(n);
		}
		out.histogram = histogram;
	}
	out.durationMs = Date.now() - started;
	return out;
}

/** Entry point for CONNECTION_INSPECT; requests are checked here, the engine comes from the connection. */
export async function inspect(id: string, engine: Connection['engine'], input: unknown): Promise<InspectResponse> {
	const request = requestSchema.parse(input);
	if (request.op === 'cancel') {
		if (running.has(request.requestId)) cancelled.add(request.requestId);
		return { op: 'cancel' };
	}
	if (!inspectable(engine)) throw new Error('Not available for this database');
	running.add(request.requestId);
	try {
		if (request.op === 'refCounts') return { op: 'refCounts', counts: await refCounts(id, engine, request.requestId, request.items) };
		return { op: 'profile', profile: await profile(id, engine, request) };
	} finally {
		running.delete(request.requestId);
		cancelled.delete(request.requestId);
	}
}
