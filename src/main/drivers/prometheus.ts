import type { ColumnInfo, Connection, QueryResult, SchemaInfo, TableDetails, TableInfo } from '../../shared/ipc';
import type { TableFilter } from '../../shared/sqlNames';
import { PROM_API_PATHS, applyMacros, resolveRange, type PromAlert, type PromRule, type PromStatus, type PromTarget, type TimeRange, type TimeSeriesRequest, type TimeSeriesResponse } from '../../shared/timeseries';
import { HttpApi, parseHeaders, type HttpReply } from './httpApi';
import { MAX_QUERY_ROWS, param, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Prometheus and Prometheus-compatible APIs (Thanos, Mimir, Cortex, VictoriaMetrics, Grafana Cloud)
 * over HTTP, no client library: the API is a handful of JSON endpoints under /api/v1.
 *
 * Explorer: metrics grouped by their prefix (`go_…`, `prometheus_…`), with type and help from the
 * metadata API; a metric's labels are its columns, label values are in its details. Console: PromQL
 * as instant or range queries (see shared/timeseries for the range). Nothing here writes.
 */

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const num = (v: unknown): number => {
	const n = Number(v);
	return Number.isFinite(n) ? n : 0;
};

/** Hosts that only speak HTTPS. */
const CLOUDS = /\.grafana\.net$|\.grafana-ops\.net$|\.amazonaws\.com$|\.victoriametrics\.cloud$/i;
/** Suffixes a histogram's or summary's series add to the metric the metadata names. */
const SUFFIXES = /_(bucket|sum|count|total|created|info)$/;
/** Label values listed per label in a metric's details. */
const VALUES_SHOWN = 50;
/** Metrics with fewer than this many siblings go to the "other" group. */
const OTHER = 'other';

interface Sample {
	metric: Record<string, string>;
	value?: [number, string];
	values?: [number, string][];
}

const isoTime = (seconds: number): string => new Date(Math.round(seconds * 1000)).toISOString();

/** `name{a="1",b="2"}`, the way Prometheus writes a series. */
export function seriesName(metric: Record<string, string>): string {
	const { __name__: name = '', ...labels } = metric;
	const inner = Object.keys(labels)
		.sort()
		.map(k => `${k}="${labels[k].replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)
		.join(', ');
	return inner ? `${name}{${inner}}` : name || '{}';
}

/** Every label name of these series, `__name__` first. */
function labelColumns(series: Sample[]): string[] {
	const names = new Set<string>();
	for (const s of series) for (const k of Object.keys(s.metric)) names.add(k);
	return [...names].sort((a, b) => (a === '__name__' ? -1 : b === '__name__' ? 1 : a.localeCompare(b)));
}

/**
 * A query's result as rows. Range (matrix): one row per point, series after series so a cut keeps
 * whole lines: time, series, value, then the labels. Instant (vector): one row per series: series,
 * its labels, value, time. Scalars and strings: time and value.
 */
export function promRows(data: unknown, maxRows: number, started: number, notices?: string[]): QueryResult {
	const d = obj(data);
	const type = str(d.resultType);
	const result = d.result;
	const done = (columns: string[], rows: (string | null)[][], truncated: boolean): QueryResult => ({ columns, rows, truncated, durationMs: Date.now() - started, ...(notices?.length ? { notices } : {}) });
	if (type === 'scalar' || type === 'string') {
		const [t, v] = arr(result) as [number, string];
		return done(['time', 'value'], [[isoTime(num(t)), str(v)]], false);
	}
	const series = arr(result).map(s => ({ metric: obj(obj(s).metric) as Record<string, string>, value: obj(s).value as Sample['value'], values: arr(obj(s).values) as [number, string][] }));
	const labels = labelColumns(series);
	const rows: (string | null)[][] = [];
	let truncated = false;
	if (type === 'matrix') {
		outer: for (const s of series) {
			const name = seriesName(s.metric);
			const tags = labels.map(l => s.metric[l] ?? null);
			for (const [t, v] of s.values ?? []) {
				if (rows.length >= maxRows) {
					truncated = true;
					break outer;
				}
				rows.push([isoTime(num(t)), name, str(v), ...tags]);
			}
		}
		return done(['time', 'series', 'value', ...labels], rows, truncated);
	}
	for (const s of series) {
		if (rows.length >= maxRows) {
			truncated = true;
			break;
		}
		const [t, v] = s.value ?? [0, ''];
		rows.push([seriesName(s.metric), ...labels.map(l => s.metric[l] ?? null), str(v), isoTime(num(t))]);
	}
	return done(['series', ...labels, 'value', 'time'], rows, truncated);
}

class PromApi {
	readonly http: HttpApi;
	constructor(connection: Connection, endpoint: Endpoint) {
		const user = endpoint.user ?? connection.user ?? '';
		const secret = endpoint.password ?? '';
		const auth: Record<string, string> = connection.auth === 'password' && (user || secret) ? { authorization: user ? `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}` : `Bearer ${secret.trim()}` } : {};
		const extra = parseHeaders(param(connection, 'headers'));
		delete extra.authorization;
		this.http = new HttpApi(connection, endpoint, { defaultPort: 9090, prefix: connection.database, clouds: CLOUDS, headers: () => ({ ...extra, ...auth }) });
	}

	/** `data` of a successful answer; the server's error as the message otherwise. `warnings` go to `notices`. */
	async call(path: string, options: { form?: Record<string, string>; query?: Record<string, string | string[] | undefined>; console?: boolean; notices?: string[] } = {}): Promise<unknown> {
		const body = options.form ? new URLSearchParams(options.form).toString() : undefined;
		const reply = await this.http.request(`api/v1/${path}`, { query: options.query, ...(body ? { body, contentType: 'application/x-www-form-urlencoded', method: 'POST' } : {}), console: options.console });
		const json = obj(reply.json);
		if (reply.status >= 200 && reply.status < 300 && json.status === 'success') {
			for (const w of [...arr(json.warnings), ...arr(json.infos)]) options.notices?.push(str(w));
			return json.data;
		}
		throw new Error(problem(reply, this.http.base.toString()));
	}
}

function problem(reply: HttpReply, base: string): string {
	const json = obj(reply.json);
	if (json.error) return `${str(json.errorType) ? `${str(json.errorType)}: ` : ''}${str(json.error)}`;
	if (reply.status === 401) return 'Login failed: check user and password (or the token)';
	if (reply.status === 403) return 'Permission denied';
	if (reply.status === 404) return `No Prometheus API at ${base}api/v1. Check the path prefix (e.g. /api/prom on Grafana Cloud and Mimir).`;
	return reply.text.trim().slice(0, 300) || `HTTP ${reply.status}`;
}

/** Each metric's group: its prefix when siblings share it, else "other". */
function groupMetrics(names: string[]): Map<string, string[]> {
	const byPrefix = new Map<string, string[]>();
	for (const name of names) {
		const prefix = name.includes('_') ? name.slice(0, name.indexOf('_')) : name;
		byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), name]);
	}
	const groups = new Map<string, string[]>();
	for (const [prefix, list] of byPrefix) {
		const key = list.length > 1 ? prefix : OTHER;
		groups.set(key, [...(groups.get(key) ?? []), ...list]);
	}
	return groups;
}

interface Meta {
	type: string;
	help: string;
	unit: string;
}

export const prometheusDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const api = new PromApi(connection, endpoint);
		let version = '';
		try {
			// Every compatible API answers an instant query; build info is Prometheus' own (Mimir and Thanos have it too).
			await api.call('query', { form: { query: '1' } });
			const build = obj(await api.call('status/buildinfo').catch(() => null));
			version = [str(build.application) || 'Prometheus', str(build.version)].filter(Boolean).join(' ');
		} catch (err) {
			api.http.close();
			throw err;
		}
		let metadata: { at: number; map: Map<string, Meta> } | null = null;
		async function metaOf(): Promise<Map<string, Meta>> {
			if (metadata && Date.now() - metadata.at < 60_000) return metadata.map;
			const map = new Map<string, Meta>();
			try {
				for (const [name, list] of Object.entries(obj(await api.call('metadata')))) {
					const m = obj(arr(list)[0]);
					map.set(name, { type: str(m.type), help: str(m.help), unit: str(m.unit) });
				}
			} catch {
				// Some compatible APIs have no metadata (older Thanos, VictoriaMetrics without it turned on).
			}
			metadata = { at: Date.now(), map };
			return map;
		}
		const metaFor = (map: Map<string, Meta>, name: string): Meta | undefined => map.get(name) ?? map.get(name.replace(SUFFIXES, ''));
		const lastHour = (): { start: string; end: string } => ({ start: String(Math.floor(Date.now() / 1000) - 3600), end: String(Math.floor(Date.now() / 1000)) });

		/** A metric with a label filter as written in the data view (`job="api"` or `{job="api"}`). */
		const selector = (table: string, where: string | undefined): string => {
			const w = (where ?? '').trim();
			if (!w) return table;
			return w.startsWith('{') ? `${table}${w}` : `${table}{${w}}`;
		};

		async function runQuery(text: string, range: TimeRange, maxRows: number): Promise<QueryResult> {
			const started = Date.now();
			const r = resolveRange(range);
			const query = applyMacros(text, r);
			const notices: string[] = [];
			const data = range.instant
				? await api.call('query', { form: { query, time: String(r.end.getTime() / 1000) }, console: true, notices })
				: await api.call('query_range', { form: { query, start: String(r.start.getTime() / 1000), end: String(r.end.getTime() / 1000), step: String(r.stepMs / 1000) }, console: true, notices });
			return promRows(data, maxRows, started, notices);
		}

		async function status(): Promise<PromStatus> {
			const missing: Record<string, string> = {};
			const part = async <T>(key: string, work: () => Promise<T>): Promise<T | null> => {
				try {
					return await work();
				} catch (err) {
					missing[key] = (err as Error).message;
					return null;
				}
			};
			const [build, targets, rules, alerts, tsdb] = await Promise.all([
				part('build', async () => {
					const b = obj(await api.call('status/buildinfo'));
					return { version: str(b.version), revision: str(b.revision), branch: str(b.branch), goVersion: str(b.goVersion), buildDate: str(b.buildDate) };
				}),
				part('targets', async () => {
					const list: PromTarget[] = arr(obj(await api.call('targets', { query: { state: 'active' } })).activeTargets).map(x => {
						const t = obj(x);
						const labels = obj(t.labels);
						const health = str(t.health);
						return {
							pool: str(t.scrapePool),
							url: str(t.scrapeUrl),
							health: health === 'up' || health === 'down' ? health : 'unknown',
							job: str(labels.job),
							instance: str(labels.instance),
							lastError: str(t.lastError),
							lastScrape: str(t.lastScrape) || null,
							durationMs: t.lastScrapeDuration === undefined ? null : Math.round(num(t.lastScrapeDuration) * 1000),
						};
					});
					return { total: list.length, up: list.filter(t => t.health === 'up').length, down: list.filter(t => t.health === 'down').length, list };
				}),
				part('rules', async () => {
					const groups = arr(obj(await api.call('rules')).groups);
					const list: PromRule[] = groups.flatMap(g =>
						arr(obj(g).rules).map(x => {
							const r = obj(x);
							return {
								group: str(obj(g).name),
								name: str(r.name),
								type: str(r.type) === 'alerting' ? ('alerting' as const) : ('recording' as const),
								health: str(r.health),
								...(r.state !== undefined ? { state: str(r.state) } : {}),
								query: str(r.query),
								lastError: str(r.lastError),
							};
						}),
					);
					return { groups: groups.length, total: list.length, failing: list.filter(r => r.health && r.health !== 'ok').length, list };
				}),
				part('alerts', async () => {
					const list: PromAlert[] = arr(obj(await api.call('alerts')).alerts).map(x => {
						const a = obj(x);
						const labels = obj(a.labels) as Record<string, string>;
						const state = str(a.state);
						return {
							name: labels.alertname ?? '',
							state: state === 'firing' || state === 'pending' ? state : 'inactive',
							labels,
							summary: str(obj(a.annotations).summary) || str(obj(a.annotations).description),
							activeAt: str(a.activeAt) || null,
							value: str(a.value),
						};
					});
					return { firing: list.filter(a => a.state === 'firing').length, pending: list.filter(a => a.state === 'pending').length, list };
				}),
				part('tsdb', async () => {
					const t = obj(await api.call('status/tsdb'));
					const head = obj(t.headStats);
					const time = (ms: unknown): string | null => (typeof ms === 'number' && ms > 0 && ms < 8.64e15 ? new Date(ms).toISOString() : null);
					return {
						series: num(head.numSeries),
						labelPairs: num(head.numLabelPairs),
						chunks: num(head.chunkCount),
						minTime: time(head.minTime),
						maxTime: time(head.maxTime),
						topMetrics: arr(t.seriesCountByMetricName).map(x => ({ name: str(obj(x).name), series: num(obj(x).value) })),
					};
				}),
			]);
			return { op: 'status', product: 'prometheus', build, targets, rules, alerts, tsdb, missing };
		}

		const session: DriverSession = {
			serverVersion: version,
			async ping() {
				await api.call('query', { form: { query: '1' } });
			},
			async listSchemas(): Promise<SchemaInfo[]> {
				const [names, meta] = await Promise.all([api.call('label/__name__/values').then(d => arr(d).map(str)), metaOf()]);
				const groups = groupMetrics(names.sort());
				return [...groups.entries()]
					.sort(([a], [b]) => (a === OTHER ? 1 : b === OTHER ? -1 : a.localeCompare(b)))
					.map(([name, metrics]) => ({
						name,
						tables: metrics.sort().map((m): TableInfo => {
							const type = metaFor(meta, m)?.type;
							return { name: m, kind: 'table', rowEstimate: 0, sizeBytes: 0, ...(type && type !== 'unknown' ? { note: type } : {}) };
						}),
					}));
			},
			async listObjects() {
				return [];
			},
			async query(text: string, maxRows: number = MAX_QUERY_ROWS): Promise<QueryResult> {
				// Paths that run plain text (virtual views, history): an instant query.
				return runQuery(text, { instant: true }, maxRows);
			},
			async cancel() {
				api.http.cancel();
			},
			async tableInfo(_schema: string, table: string) {
				const labels = arr(await api.call('labels', { query: { 'match[]': table, ...lastHour() } }))
					.map(str)
					.filter(l => l !== '__name__');
				const columns: ColumnInfo[] = [
					{ name: 'series', type: 'series', nullable: false, hasDefault: false, generated: true },
					...labels.map(name => ({ name, type: 'label', nullable: true, hasDefault: false, generated: true })),
					{ name: 'value', type: 'float', nullable: false, hasDefault: false, generated: true },
					{ name: 'time', type: 'timestamp', nullable: false, hasDefault: false, generated: true },
				];
				return { kind: 'table' as const, columns, primaryKey: [] };
			},
			async diagram() {
				return { tables: [], relations: [] };
			},
			async tableDetails(_schema: string, table: string): Promise<TableDetails> {
				const [meta, series] = await Promise.all([metaOf(), api.call('series', { query: { 'match[]': table, ...lastHour(), limit: '2000' } }).then(arr)]);
				const values = new Map<string, Set<string>>();
				for (const s of series) for (const [k, v] of Object.entries(obj(s))) if (k !== '__name__') (values.get(k) ?? values.set(k, new Set()).get(k)!).add(str(v));
				const m = metaFor(meta, table);
				const labels = Object.fromEntries([...values.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, set]) => [k, { values: set.size, sample: [...set].sort().slice(0, VALUES_SHOWN) }]));
				const ddl = JSON.stringify({ metric: table, type: m?.type || 'unknown', help: m?.help || '', ...(m?.unit ? { unit: m.unit } : {}), seriesLastHour: series.length, labels }, null, 2);
				return { foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl };
			},
			async columnCatalog() {
				return {};
			},
			native: {
				async rows(_schema: string, table: string, filter: TableFilter, limit: number, offset: number) {
					const result = await runQuery(selector(table, filter.where), { instant: true }, limit + offset + 1);
					const rows = result.rows.slice(offset, offset + limit);
					return { ...result, rows, truncated: result.rows.length > offset + limit };
				},
				async count(_schema: string, table: string, filter: TableFilter) {
					const result = await runQuery(`count(${selector(table, filter.where)})`, { instant: true }, 1);
					return Number(result.rows[0]?.[result.columns.indexOf('value')] ?? 0) || 0;
				},
			},
			async timeseries(request: TimeSeriesRequest): Promise<TimeSeriesResponse> {
				switch (request.op) {
					case 'query':
						return { op: 'query', result: await runQuery(request.text, request.range, Math.max(1, request.maxRows ?? MAX_QUERY_ROWS)) };
					case 'info':
						return { op: 'info', product: 'prometheus', version, languages: ['promql'], databases: [] };
					case 'status':
						return status();
					case 'api': {
						if (!PROM_API_PATHS.test(request.path)) throw new Error('This endpoint is not available here');
						return { op: 'api', data: await api.call(request.path, { query: request.params }) };
					}
					case 'write':
						throw new Error('Prometheus is read-only. Metrics are scraped, not written.');
				}
			},
			async close() {
				api.http.close();
			},
		};
		return session;
	},
};
