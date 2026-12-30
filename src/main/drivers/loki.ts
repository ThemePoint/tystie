import type { ColumnInfo, Connection, QueryResult, SchemaInfo, TableDetails } from '../../shared/ipc';
import type { TableFilter } from '../../shared/sqlNames';
import { PROM_API_PATHS, applyMacros, resolveRange, type LokiStatus, type TimeRange, type TimeSeriesRequest, type TimeSeriesResponse } from '../../shared/timeseries';
import { HttpApi, parseHeaders, type HttpReply } from './httpApi';
import { promRows, seriesName } from './prometheus';
import { MAX_QUERY_ROWS, param, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Grafana Loki over its HTTP API (no client library), modelled on the Prometheus driver. Explorer:
 * label names as schemas, their values as tables, so `app` → `api` opens the lines of `{app="api"}`.
 * Console: LogQL. Log queries come back as one row per line (time, line, labels) for the log view,
 * metric queries (rate, count_over_time, …) as series like PromQL, so they chart the same way.
 * Nothing here writes (Loki is fed by its push API, from agents).
 */

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};

/** Hosts that only speak HTTPS. */
const CLOUDS = /\.grafana\.net$|\.grafana-ops\.net$/i;
/** Loki's own default for max_entries_limit_per_query: more lines are refused. */
const MAX_LINES = 5000;
/** Label values listed at most per label (each is a table in the explorer). */
const MAX_VALUES = 500;
/** Labels shown in the explorer at most. */
const MAX_LABELS = 200;

/** A log query starts with a stream selector; everything else (rate(…), sum by …) is a metric query. */
export const isLogQuery = (text: string): boolean => /^\s*\{/.test(text.replace(/^\s*(#[^\n]*\n\s*)*/, ''));

/** A label value inside a selector: `"…"` with backslashes and quotes escaped. */
const quote = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

const nsToIso = (ns: string): string => {
	// Nanoseconds since the epoch, as text (more digits than a double holds): milliseconds are enough to show.
	const ms = Number(ns.length > 6 ? ns.slice(0, -6) : '0');
	const rest = ns.length > 6 ? ns.slice(-6) : ns.padStart(6, '0');
	const iso = new Date(ms).toISOString();
	return rest === '000000' ? iso : iso.replace('Z', `${rest.replace(/0+$/, '')}Z`);
};

/**
 * Log streams as rows, newest first across streams: time, line, the stream's labels as a selector
 * (`{app="api", level="error"}`), and the structured metadata Loki 3 attaches to a line, if any.
 */
export function streamRows(data: unknown, maxRows: number, started: number, notices: string[]): QueryResult {
	const lines: { ns: string; line: string; labels: string; meta: string }[] = [];
	for (const s of arr(obj(data).result)) {
		const labels = seriesName(obj(obj(s).stream) as Record<string, string>);
		for (const v of arr(obj(s).values)) {
			const [ns, line, meta] = arr(v);
			lines.push({ ns: str(ns), line: str(line), labels, meta: meta && Object.keys(obj(meta)).length ? seriesName(obj(meta) as Record<string, string>) : '' });
		}
	}
	// Same length nanosecond strings compare like numbers.
	lines.sort((a, b) => (a.ns.length !== b.ns.length ? b.ns.length - a.ns.length : a.ns < b.ns ? 1 : a.ns > b.ns ? -1 : 0));
	const withMeta = lines.some(l => l.meta);
	const rows = lines.slice(0, maxRows).map(l => [nsToIso(l.ns), l.line, l.labels, ...(withMeta ? [l.meta || null] : [])]);
	return { columns: ['time', 'line', 'labels', ...(withMeta ? ['metadata'] : [])], rows, truncated: lines.length > maxRows, durationMs: Date.now() - started, logs: true, ...(notices.length ? { notices } : {}) };
}

class LokiApi {
	readonly http: HttpApi;
	constructor(connection: Connection, endpoint: Endpoint) {
		const user = endpoint.user ?? connection.user ?? '';
		const secret = endpoint.password ?? '';
		const auth: Record<string, string> = connection.auth === 'password' && (user || secret) ? { authorization: user ? `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}` : `Bearer ${secret.trim()}` } : {};
		const extra = parseHeaders(param(connection, 'headers'));
		delete extra.authorization;
		const tenant = param(connection, 'tenant')?.trim();
		if (tenant) extra['x-scope-orgid'] = tenant;
		this.http = new HttpApi(connection, endpoint, { defaultPort: 3100, prefix: connection.database, clouds: CLOUDS, headers: () => ({ ...extra, ...auth }) });
	}

	/** `data` of a successful answer, the server's message otherwise (Loki answers errors as plain text). */
	async call(path: string, options: { query?: Record<string, string | string[] | undefined>; console?: boolean; notices?: string[] } = {}): Promise<unknown> {
		const reply = await this.http.request(`loki/api/v1/${path}`, { query: options.query, console: options.console });
		const json = obj(reply.json);
		// Query endpoints wrap their answer in `data`, build info and stats answer plain JSON.
		if (reply.status >= 200 && reply.status < 300 && reply.json !== undefined && json.status !== 'error') {
			for (const w of arr(json.warnings)) options.notices?.push(str(w));
			return json.data ?? json;
		}
		throw new Error(problem(reply, this.http.base.toString()));
	}
	/** An endpoint outside /loki/api/v1 (`ready`), as text. */
	async text(path: string): Promise<HttpReply> {
		return this.http.request(path, { accept: 'text/plain, application/json', timeoutMs: 10_000 });
	}
}

function problem(reply: HttpReply, base: string): string {
	const json = obj(reply.json);
	if (json.error || json.message) return str(json.error || json.message);
	if (reply.status === 401) return 'Login failed: check user and password (or the token)';
	if (reply.status === 403) return 'Permission denied';
	if (reply.status === 404) return `No Loki API at ${base}loki/api/v1. Check the host, port and path prefix.`;
	const text = reply.text.trim();
	if (/no org id/i.test(text)) return 'Loki runs with multi-tenancy and needs a tenant. Enter it in the connection (X-Scope-OrgID).';
	return text.slice(0, 300) || `HTTP ${reply.status}`;
}

export const lokiDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const api = new LokiApi(connection, endpoint);
		let version = '';
		try {
			// Every Loki answers the label list; build info is missing behind some gateways.
			await api.call('labels', { query: lastHour() });
			const build = obj(await api.call('status/buildinfo').catch(() => null));
			version = ['Loki', str(build.version)].filter(Boolean).join(' ');
		} catch (err) {
			api.http.close();
			throw err;
		}

		function lastHour(): { start: string; end: string } {
			const now = Date.now();
			return { start: String((now - 3_600_000) * 1e6), end: String(now * 1e6) };
		}

		async function runQuery(text: string, range: TimeRange, maxRows: number): Promise<QueryResult> {
			const started = Date.now();
			const r = resolveRange(range);
			const query = applyMacros(text, r);
			const notices: string[] = [];
			const logs = isLogQuery(query);
			const limit = Math.min(MAX_LINES, maxRows + 1);
			if (logs && maxRows + 1 > MAX_LINES) notices.push(`Loki returns at most ${MAX_LINES} lines per query. Narrow the time range or the selector for more.`);
			// Log queries only run over a range (Loki refuses them as instant queries). Metric queries follow the toggle.
			const data =
				range.instant && !logs
					? await api.call('query', { query: { query, time: String(r.end.getTime() * 1e6), limit: String(limit) }, console: true, notices })
					: await api.call('query_range', {
							query: { query, start: String(r.start.getTime() * 1e6), end: String(r.end.getTime() * 1e6), step: `${r.stepMs / 1000}s`, limit: String(limit), direction: 'backward' },
							console: true,
							notices,
						});
			if (str(obj(data).resultType) === 'streams') return streamRows(data, maxRows, started, notices);
			return promRows(data, maxRows, started, notices);
		}

		/** The log lines of one label value, with the data view's filter: a pipeline (`|= "error"`) or more matchers. */
		const selector = (label: string, value: string, where: string | undefined): string => {
			const base = `${label}=${quote(value)}`;
			const w = (where ?? '').trim();
			if (!w) return `{${base}}`;
			if (w.startsWith('|')) return `{${base}} ${w}`;
			if (w.startsWith('{')) return `{${base}, ${w.slice(1).replace(/\}\s*/, '} ')}`.trim();
			return `{${base}, ${w}}`;
		};

		async function status(): Promise<LokiStatus> {
			const missing: Record<string, string> = {};
			const part = async <T>(key: string, work: () => Promise<T>): Promise<T | null> => {
				try {
					return await work();
				} catch (err) {
					missing[key] = (err as Error).message;
					return null;
				}
			};
			const [build, ready, labels, lastHourStats, topStreams] = await Promise.all([
				part('build', async () => {
					const b = obj(await api.call('status/buildinfo'));
					return { version: str(b.version), revision: str(b.revision), branch: str(b.branch), goVersion: str(b.goVersion) };
				}),
				part('ready', async () => {
					const reply = await api.text('ready');
					return reply.status === 200 ? 'ready' : reply.text.trim().split('\n')[0]?.slice(0, 200) || `HTTP ${reply.status}`;
				}),
				part('labels', async () => arr(await api.call('labels', { query: lastHour() })).map(str)),
				part('lastHour', async () => volume(await anySelector(), '1h')),
				part('topStreams', async () => {
					const data = await api.call('query', { query: { query: `topk(10, sum by (${(await streamLabels()).join(', ') || 'job'}) (count_over_time(${await anySelector()}[1h])))`, time: String(Date.now() * 1e6) } });
					return arr(obj(data).result)
						.map(x => ({ labels: seriesName(obj(obj(x).metric) as Record<string, string>), entries: num(arr(obj(x).value)[1]) }))
						.sort((a, b) => b.entries - a.entries);
				}),
			]);
			return { op: 'status', product: 'loki', build, ready, labels, lastHour: lastHourStats, topStreams, missing };
		}
		/**
		 * Streams, lines and bytes of a selector over a window, counted by queries (index stats leave out
		 * what the ingesters hold and not flushed yet, which is most of the last hour). Chunks: not known.
		 */
		async function volume(match: string, window: string): Promise<{ streams: number; chunks: number; entries: number; bytes: number }> {
			const at = String(Date.now() * 1e6);
			const one = async (query: string): Promise<number> => num(arr(obj(arr(obj(await api.call('query', { query: { query, time: at } })).result)[0]).value)[1]);
			const [streams, entries, bytes] = await Promise.all([one(`count(count_over_time(${match}[${window}]))`), one(`sum(count_over_time(${match}[${window}]))`), one(`sum(bytes_over_time(${match}[${window}]))`)]);
			return { streams, chunks: 0, entries, bytes };
		}
		/** A selector that matches every stream: the first label any stream has, matched non-empty. */
		async function anySelector(): Promise<string> {
			const labels = await streamLabels();
			const label = labels.includes('service_name') ? 'service_name' : labels.includes('job') ? 'job' : labels[0];
			if (!label) throw new Error('No streams in the last hour');
			return `{${label}=~".+"}`;
		}
		/** Label names of the last hour without Loki's internal ones. */
		async function streamLabels(): Promise<string[]> {
			return arr(await api.call('labels', { query: lastHour() }))
				.map(str)
				.filter(l => !l.startsWith('__'));
		}

		const session: DriverSession = {
			serverVersion: version,
			async ping() {
				await api.call('labels', { query: lastHour() });
			},
			async listSchemas(): Promise<SchemaInfo[]> {
				const labels = (await streamLabels()).slice(0, MAX_LABELS);
				const values = await Promise.all(
					labels.map(l =>
						api.call(`label/${encodeURIComponent(l)}/values`, { query: lastHour() }).then(
							d => arr(d).map(str),
							() => [] as string[],
						),
					),
				);
				return labels.map((name, i) => ({
					name,
					tables: values[i]
						.sort()
						.slice(0, MAX_VALUES)
						.map(v => ({ name: v, kind: 'table' as const, rowEstimate: 0, sizeBytes: 0 })),
				}));
			},
			async listObjects() {
				return [];
			},
			async query(text: string, maxRows: number = MAX_QUERY_ROWS): Promise<QueryResult> {
				// Paths that run plain text (virtual views, history): the last hour, metric queries at its end.
				return runQuery(text, { last: '1h', instant: !isLogQuery(text) }, maxRows);
			},
			async cancel() {
				api.http.cancel();
			},
			async tableInfo() {
				const columns: ColumnInfo[] = [
					{ name: 'time', type: 'timestamp', nullable: false, hasDefault: false, generated: true },
					{ name: 'line', type: 'text', nullable: false, hasDefault: false, generated: true },
					{ name: 'labels', type: 'labels', nullable: false, hasDefault: false, generated: true },
				];
				return { kind: 'table' as const, columns, primaryKey: [] };
			},
			async diagram() {
				return { tables: [], relations: [] };
			},
			async tableDetails(schema: string, table: string): Promise<TableDetails> {
				const match = `{${schema}=${quote(table)}}`;
				const [stats, series] = await Promise.all([
					volume(match, '24h').catch(() => null),
					api
						.call('series', { query: { 'match[]': match, ...lastHour() } })
						.then(arr)
						.catch(() => [] as unknown[]),
				]);
				const values = new Map<string, Set<string>>();
				for (const s of series) for (const [k, v] of Object.entries(obj(s))) if (k !== schema) (values.get(k) ?? values.set(k, new Set()).get(k)!).add(str(v));
				const labels = Object.fromEntries([...values.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, set]) => [k, { values: set.size, sample: [...set].sort().slice(0, 50) }]));
				const ddl = JSON.stringify({ selector: match, streamsLastHour: series.length, lastDay: stats ?? 'unknown', otherLabels: labels }, null, 2);
				return { foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl };
			},
			async columnCatalog() {
				return {};
			},
			native: {
				async rows(schema: string, table: string, filter: TableFilter, limit: number, offset: number) {
					const result = await runQuery(selector(schema, table, filter.where), { last: '1h' }, Math.min(MAX_LINES - 1, limit + offset));
					const rows = result.rows.slice(offset, offset + limit);
					return { ...result, rows, truncated: result.rows.length > offset + limit || (result.truncated && result.rows.length >= offset + limit) };
				},
				async count(schema: string, table: string, filter: TableFilter) {
					const result = await runQuery(`sum(count_over_time(${selector(schema, table, filter.where)} [1h]))`, { last: '1h', instant: true }, 1);
					return Number(result.rows[0]?.[result.columns.indexOf('value')] ?? 0) || 0;
				},
			},
			async timeseries(request: TimeSeriesRequest): Promise<TimeSeriesResponse> {
				switch (request.op) {
					case 'query':
						return { op: 'query', result: await runQuery(request.text, request.range, Math.max(1, request.maxRows ?? MAX_QUERY_ROWS)) };
					case 'info':
						return { op: 'info', product: 'loki', version, languages: ['logql'], databases: [] };
					case 'status':
						return status();
					case 'api': {
						if (!PROM_API_PATHS.test(request.path) || request.path === 'metadata' || request.path === 'query_exemplars') throw new Error('This endpoint is not available here');
						// The completion asks like Prometheus (seconds): Loki takes nanoseconds.
						const params = { ...lastHour(), ...Object.fromEntries(Object.entries(request.params ?? {}).filter(([k]) => k !== 'start' && k !== 'end')) };
						return { op: 'api', data: await api.call(request.path, { query: params }) };
					}
					case 'write':
						throw new Error('Loki is read-only here. Logs are pushed by agents (Promtail, Alloy), not written in the console.');
				}
			},
			async close() {
				api.http.close();
			},
		};
		return session;
	},
};
