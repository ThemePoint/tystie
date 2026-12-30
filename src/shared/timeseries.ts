import type { QueryResult } from './ipc';
import type { Statement } from './sqlStatements';

/**
 * Time-series platforms (InfluxDB, Prometheus; see main/drivers/influxdb and prometheus): what the
 * console, the Views and the explorer ask their sessions for, the time range of a query, and the
 * pure helpers both sides share (ranges, steps, macros, which statements write).
 */

export const TS_LANGUAGES = ['flux', 'influxql', 'sql', 'promql', 'logql', 'lineProtocol'] as const;
export type TsLanguage = (typeof TS_LANGUAGES)[number];

/** Relative ranges offered in the pickers ("last 1h"). */
export const RANGE_PRESETS = ['5m', '15m', '30m', '1h', '3h', '6h', '12h', '24h', '2d', '7d', '30d'] as const;
/** Steps offered; '' is automatic (about STEP_POINTS points over the range). */
export const STEP_PRESETS = ['', '15s', '30s', '1m', '5m', '15m', '1h', '1d'] as const;
/** Points per series an automatic step aims at. */
export const STEP_POINTS = 250;
/** Points per series Prometheus answers at most (its own limit is 11 000). */
const MAX_POINTS = 11_000;

/**
 * The time a query covers. `last`: relative to now ('1h'); otherwise `from` … `to` (ISO). `step`: of
 * range queries and `$__interval` ('' or unset: automatic). `instant`: Prometheus, one value per
 * series at the end of the range instead of a series of values.
 */
export interface TimeRange {
	last?: string;
	from?: string;
	to?: string;
	step?: string;
	instant?: boolean;
}

export const DEFAULT_RANGE: TimeRange = { last: '1h' };

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000, y: 31_536_000_000 };

/** `90s`, `1h30m`, `7d` in milliseconds; null when it is no duration. */
export function parseDuration(text: string | undefined): number | null {
	const value = (text ?? '').trim();
	if (!value) return null;
	if (/^\d+(\.\d+)?$/.test(value)) return Number(value) * 1000;
	const parts = [...value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d|w|y)/g)];
	if (!parts.length || parts.map(p => p[0]).join('') !== value) return null;
	const ms = parts.reduce((sum, p) => sum + Number(p[1]) * UNITS[p[2]], 0);
	return ms > 0 ? ms : null;
}

/** Milliseconds as the shortest exact duration (`90s`, `5m`, `1h`, `1500ms`). */
export function formatDuration(ms: number): string {
	const n = Math.max(1, Math.round(ms));
	for (const unit of ['w', 'd', 'h', 'm', 's'] as const) if (n % UNITS[unit] === 0) return `${n / UNITS[unit]}${unit}`;
	return `${n}ms`;
}

const NICE_STEPS = ['1s', '5s', '10s', '15s', '30s', '1m', '2m', '5m', '10m', '15m', '30m', '1h', '2h', '3h', '6h', '12h', '1d', '2d', '7d'].map(s => parseDuration(s)!);

/** A round step that gives about STEP_POINTS points over `spanMs`. */
export function autoStep(spanMs: number): number {
	const wanted = spanMs / STEP_POINTS;
	return NICE_STEPS.find(s => s >= wanted) ?? Math.ceil(wanted / 86_400_000) * 86_400_000;
}

export interface ResolvedRange {
	start: Date;
	end: Date;
	stepMs: number;
}

/** The range as start, end and step (a step too small for the range is raised to what the server allows). */
export function resolveRange(range: TimeRange | undefined, now: number = Date.now()): ResolvedRange {
	const r = range ?? DEFAULT_RANGE;
	let end = now;
	let start = now - (parseDuration(r.last) ?? 3_600_000);
	if (!r.last && r.from) {
		const from = Date.parse(r.from);
		const to = r.to ? Date.parse(r.to) : now;
		if (Number.isFinite(from)) start = from;
		if (Number.isFinite(to)) end = to;
		if (start >= end) throw new Error('The time range ends before it starts.');
	}
	const span = end - start;
	const own = parseDuration(r.step);
	const stepMs = Math.max(own ?? autoStep(span), Math.ceil(span / MAX_POINTS / 1000) * 1000, 1000);
	return { start: new Date(start), end: new Date(end), stepMs };
}

/** How a range reads in a picker or a widget ("1h", or "05-01 10:00 – 05-01 12:00"). */
export function describeRange(range: TimeRange | undefined): string {
	const r = range ?? DEFAULT_RANGE;
	if (r.last || !r.from) return r.last ?? '1h';
	const short = (iso: string | undefined): string => (iso ? iso.replace('T', ' ').replace(/:\d{2}(\.\d+)?Z?$/, '') : '…');
	return `${short(r.from)} – ${short(r.to)}`;
}

/** Only the fields of a range, checked (for IPC and storage). */
export function cleanRange(value: unknown): TimeRange {
	const v = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
	const text = (x: unknown, max: number): string | undefined => (typeof x === 'string' && x.trim() ? x.trim().slice(0, max) : undefined);
	const last = text(v.last, 20);
	const step = text(v.step, 20);
	const from = text(v.from, 40);
	const to = text(v.to, 40);
	return {
		...(last && parseDuration(last) ? { last } : {}),
		...(!last && from ? { from } : {}),
		...(!last && from && to ? { to } : {}),
		...(step && parseDuration(step) ? { step } : {}),
		...(v.instant === true ? { instant: true } : {}),
	};
}

// ---- macros in query text (Grafana's names, so queries copied from a dashboard run here) ----

/**
 * Puts the range into InfluxQL, SQL and PromQL text: `$timeFilter` / `$__timeFilter` (also
 * `$__timeFilter(col)`) become `time >= '…' AND time <= '…'`, `$__interval` the step, `$__rate_interval`
 * a window rate() can use, `$__range` the whole span. Flux gets the range as `v.timeRangeStart`,
 * `v.timeRangeStop` and `v.windowPeriod` instead (see the InfluxDB driver).
 */
export function applyMacros(text: string, range: ResolvedRange): string {
	const from = range.start.toISOString();
	const to = range.end.toISOString();
	const filter = (column: string): string => `${column} >= '${from}' AND ${column} <= '${to}'`;
	const rate = Math.max(4 * 15_000, range.stepMs + 15_000);
	return text
		.replace(/\$__timeFilter\(\s*("?[\w.]+"?)\s*\)/g, (_m, col: string) => filter(col))
		.replace(/\$__timeFilter\b|\$timeFilter\b/g, filter('time'))
		.replace(/\$__rate_interval\b/g, formatDuration(rate))
		.replace(/\$__interval\b|\$interval\b/g, formatDuration(range.stepMs))
		.replace(/\$__range\b/g, formatDuration(range.end.getTime() - range.start.getTime()));
}

// ---- languages ----

/** Flux reads like this: pipes, or a script that starts with an import, an option or from(). */
export const looksLikeFlux = (text: string): boolean => /\|>/.test(text) || /^\s*(import\s+"|option\s+\w|from\s*\(|buckets\s*\()/m.test(text);
/** Line protocol: `measurement[,tag=v…] field=value[,…] [timestamp]` on every line. */
export const looksLikeLineProtocol = (text: string): boolean => {
	const lines = text.split('\n').filter(l => l.trim() && !l.trim().startsWith('#'));
	return lines.length > 0 && lines.every(l => /^[^\s,#][^\s]*\s+[^\s=]+=\S/.test(l.trim()) && !/^(select|show|explain|with|from|import|option)\b/i.test(l.trim()));
};

const INFLUX_READS = new Set(['select', 'show', 'explain', 'with', 'describe']);
const INFLUX_WRITES_IN_READ = /\binto\b/i;

/**
 * Whether a time-series statement only reads. PromQL always does. InfluxDB: Flux unless it writes
 * with to() / experimental.to() / sql.to(), InfluxQL and SQL when they start like a query (SELECT …
 * INTO writes), line protocol never.
 */
export function isTimeSeriesRead(text: string, dialect: 'influxdb' | 'prometheus' | 'loki'): boolean {
	// PromQL and LogQL only read (Loki is written to by its push API, not by queries).
	if (dialect !== 'influxdb') return true;
	const code = text
		.replace(/\/\/[^\n]*/g, ' ')
		.replace(/--[^\n]*/g, ' ')
		.replace(/"(?:[^"\\]|\\.)*"/g, '""')
		.replace(/'(?:[^'\\]|\\.)*'/g, "''");
	if (looksLikeFlux(text)) return !/(^|[^\w.])(to|wideTo)\s*\(|\bexperimental\.to\b|\bsql\.to\b|\bdelete\s*\(/.test(code);
	const first = (/^\s*\(*\s*([A-Za-z]+)/.exec(code)?.[1] ?? '').toLowerCase();
	return INFLUX_READS.has(first) && !INFLUX_WRITES_IN_READ.test(code);
}

/**
 * Splits a console's text: PromQL and LogQL at blank lines (one expression per paragraph, `#` lines are
 * comments), Flux as one script, everything else (InfluxQL, SQL, line protocol) by the SQL splitter.
 */
export function splitTimeSeries(source: string, dialect: 'influxdb' | 'prometheus' | 'loki'): Statement[] | null {
	if (dialect === 'influxdb' && !looksLikeFlux(source)) return null;
	if (dialect === 'influxdb') {
		const text = source.trim();
		return text ? [{ from: source.indexOf(text), to: source.indexOf(text) + text.length, text }] : [];
	}
	const statements: Statement[] = [];
	const re = /(?:^|\n)[ \t]*\n/g;
	let start = 0;
	const push = (end: number): void => {
		const raw = source.slice(start, end);
		const kept = raw
			.split('\n')
			.map(l => (l.trim().startsWith('#') ? '' : l))
			.join('\n');
		const text = kept.trim();
		if (text) {
			const from = start + kept.indexOf(text);
			statements.push({ from, to: from + text.length, text });
		}
	};
	let m: RegExpExecArray | null;
	while ((m = re.exec(source))) {
		push(m.index);
		start = m.index + m[0].length;
	}
	push(source.length);
	return statements;
}

// ---- requests ----

/** A query of the console or a View widget. `database`: InfluxDB's bucket or database (unset: the connection's). */
export interface TimeSeriesQuery {
	op: 'query';
	text: string;
	language: TsLanguage;
	range: TimeRange;
	database?: string;
	maxRows?: number;
}

/** Prometheus' and Loki's read endpoints the editor's completion asks (labels, label values, metadata, series). */
export const PROM_API_PATHS = /^(labels|label\/[A-Za-z_][A-Za-z0-9_]*\/values|metadata|series|query_exemplars)$/;

export type TimeSeriesRequest =
	| TimeSeriesQuery
	/** InfluxDB: line protocol into a bucket or database. Refused on read-only connections. */
	| { op: 'write'; text: string; database?: string; precision?: 'ns' | 'us' | 'ms' | 's' }
	/** Which languages the server speaks, and its version. */
	| { op: 'info' }
	/** The server's state for the connection page (see TimeSeriesStatus). */
	| { op: 'status' }
	/** Prometheus: a read endpoint under /api/v1 for the editor's completion. */
	| { op: 'api'; path: string; params?: Record<string, string | string[]> };

export interface TimeSeriesInfo {
	op: 'info';
	product: 'influxdb' | 'prometheus' | 'loki';
	/** InfluxDB: `v2` (OSS 2.x, Cloud TSM), `v3` (Core, Enterprise) or `serverless` (Cloud Serverless, Dedicated). */
	mode?: 'v2' | 'v3' | 'serverless';
	version: string;
	languages: TsLanguage[];
	/** Bucket or database names (InfluxDB), for the console's picker. */
	databases: string[];
	defaultDatabase?: string;
}

export interface PromTarget {
	pool: string;
	url: string;
	health: 'up' | 'down' | 'unknown';
	job: string;
	instance: string;
	lastError: string;
	lastScrape: string | null;
	durationMs: number | null;
}

export interface PromRule {
	group: string;
	name: string;
	type: 'alerting' | 'recording';
	health: string;
	/** Alerting rules: inactive, pending or firing. */
	state?: string;
	query: string;
	lastError: string;
}

export interface PromAlert {
	name: string;
	state: 'firing' | 'pending' | 'inactive';
	labels: Record<string, string>;
	summary: string;
	activeAt: string | null;
	value: string;
}

/**
 * What the connection page can show. Each part is null when the server does not offer it (Thanos,
 * Mimir, VictoriaMetrics and Grafana Cloud leave some out), with the reason in `missing`.
 */
export interface PromStatus {
	op: 'status';
	product: 'prometheus';
	build: { version: string; revision: string; branch: string; goVersion: string; buildDate: string } | null;
	targets: { total: number; up: number; down: number; list: PromTarget[] } | null;
	rules: { groups: number; total: number; failing: number; list: PromRule[] } | null;
	alerts: { firing: number; pending: number; list: PromAlert[] } | null;
	tsdb: { series: number; labelPairs: number; chunks: number; minTime: string | null; maxTime: string | null; topMetrics: { name: string; series: number }[] } | null;
	missing: Record<string, string>;
}

export interface InfluxBucket {
	name: string;
	/** Seconds; 0: kept forever; null: unknown. */
	retentionSeconds: number | null;
	description?: string;
}

export interface InfluxStatus {
	op: 'status';
	product: 'influxdb';
	mode: 'v2' | 'v3' | 'serverless';
	version: string;
	org?: string;
	buckets: InfluxBucket[];
	health?: string;
}

/**
 * Grafana Loki on the connection page: build, readiness, and what the last hour holds (index stats
 * over every stream). Each part is null when the server does not offer it, with the reason in `missing`.
 */
export interface LokiStatus {
	op: 'status';
	product: 'loki';
	build: { version: string; revision: string; branch: string; goVersion: string } | null;
	/** What /ready answers: `ready`, or why not (ingesters still joining the ring, …). */
	ready: string | null;
	labels: string[] | null;
	lastHour: { streams: number; chunks: number; entries: number; bytes: number } | null;
	/** Streams with the most entries in the last hour, by their labels. */
	topStreams: { labels: string; entries: number }[] | null;
	missing: Record<string, string>;
}

/** The dialect name the read and split helpers take for a time-series platform's dialect. */
export const tsDialect = (dialect: string): 'influxdb' | 'prometheus' | 'loki' => (dialect === 'influxdb' ? 'influxdb' : dialect === 'loki' ? 'loki' : 'prometheus');

export type TimeSeriesStatus = PromStatus | InfluxStatus | LokiStatus;

export type TimeSeriesResponse = { op: 'query'; result: QueryResult } | { op: 'write'; points: number } | TimeSeriesInfo | TimeSeriesStatus | { op: 'api'; data: unknown };

/** Retention as people say it: forever, 30 days, 12 hours. */
export function describeRetention(seconds: number | null): string {
	if (seconds === null) return 'unknown';
	if (seconds === 0) return 'forever';
	if (seconds % 86_400 === 0) return `${seconds / 86_400} d`;
	if (seconds % 3600 === 0) return `${seconds / 3600} h`;
	return `${Math.round(seconds / 60)} min`;
}

/** A request from the window, checked (IPC). Throws on anything else. */
export function cleanTimeSeriesRequest(value: unknown): TimeSeriesRequest {
	const v = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
	const text = (x: unknown, max: number): string => {
		if (typeof x !== 'string') throw new Error('Invalid request');
		if (x.length > max) throw new Error('The text is too long');
		return x;
	};
	const db = typeof v.database === 'string' && v.database.trim() ? { database: v.database.trim().slice(0, 500) } : {};
	switch (v.op) {
		case 'query': {
			const language = TS_LANGUAGES.find(l => l === v.language);
			if (!language) throw new Error('Unknown query language');
			const maxRows = typeof v.maxRows === 'number' && Number.isFinite(v.maxRows) ? { maxRows: Math.max(1, Math.min(100_000, Math.floor(v.maxRows))) } : {};
			return { op: 'query', text: text(v.text, 200_000), language, range: cleanRange(v.range), ...db, ...maxRows };
		}
		case 'write': {
			const precision = (['ns', 'us', 'ms', 's'] as const).find(p => p === v.precision);
			return { op: 'write', text: text(v.text, 10_000_000), ...db, ...(precision ? { precision } : {}) };
		}
		case 'info':
		case 'status':
			return { op: v.op };
		case 'api': {
			const path = text(v.path, 200);
			if (!PROM_API_PATHS.test(path)) throw new Error('This endpoint is not available here');
			const params: Record<string, string | string[]> = {};
			for (const [k, x] of Object.entries(v.params && typeof v.params === 'object' ? (v.params as Record<string, unknown>) : {}).slice(0, 20)) {
				if (typeof x === 'string') params[k.slice(0, 50)] = x.slice(0, 10_000);
				else if (Array.isArray(x))
					params[k.slice(0, 50)] = x
						.filter((y): y is string => typeof y === 'string')
						.slice(0, 20)
						.map(y => y.slice(0, 10_000));
			}
			return { op: 'api', path, params };
		}
		default:
			throw new Error('Unknown request');
	}
}
