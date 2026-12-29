import type { ColumnInfo, Connection, QueryResult, SchemaInfo, TableDetails } from '../../shared/ipc';
import type { TableFilter } from '../../shared/sqlNames';
import { applyMacros, describeRetention, isTimeSeriesRead, looksLikeFlux, resolveRange, type InfluxBucket, type ResolvedRange, type TimeRange, type TimeSeriesRequest, type TimeSeriesResponse, type TsLanguage } from '../../shared/timeseries';
import { HttpApi, type HttpReply } from './httpApi';
import { MAX_QUERY_ROWS, param, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * InfluxDB over its HTTP API, without the client libraries: the v2 client mostly wraps writes and a
 * Flux CSV parser, the v3 client brings Arrow Flight (gRPC, protobuf) for SQL. Both APIs are a few
 * JSON / CSV endpoints, and plain HTTP shares the TLS settings and tunnels of every other HTTP
 * driver here.
 *
 * Modes (the `version` param, or found out from /ping):
 * - `v2`: OSS 2.x and Cloud TSM. Flux on /api/v2/query, InfluxQL on the v1 API (/query, which needs
 *   a DBRP mapping, virtual ones exist for every bucket since 2.4). Buckets via /api/v2/buckets.
 * - `v3`: Core and Enterprise. SQL on /api/v3/query_sql, InfluxQL on /query, databases via
 *   /api/v3/configure/database.
 * - `serverless`: Cloud Serverless and Dedicated: InfluxQL on /query, buckets via /api/v2. SQL there
 *   only goes through Flight, which is not supported.
 *
 * Explorer: buckets or databases, their measurements as tables, tags and fields as columns, the
 * retention in the details. Writes take line protocol (/api/v2/write, which v3 understands too).
 */

type Mode = 'v2' | 'v3' | 'serverless';

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const cell = (v: unknown): string | null => (v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : String(v));
const CLOUDS = /\.influxdata\.com$|\.influxdb\.io$/i;
/** InfluxQL / SQL identifier in double quotes. */
const ident = (name: string): string => `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
/** Flux string literal. */
const fluxString = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
/** v3 answers timestamps without a zone; they are UTC. */
const utc = (v: string | null): string | null => (v && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(v) ? `${v}Z` : v);

function problem(reply: HttpReply): string {
	const json = obj(reply.json);
	const message = str(json.message) || str(json.error) || str(obj(arr(json.results)[0]).error);
	if (message) return message;
	if (reply.status === 401) return 'Login failed: check the API token';
	if (reply.status === 403) return 'Permission denied: the token may not read this bucket or database';
	if (reply.status === 404) return 'Not found (HTTP 404)';
	return reply.text.trim().slice(0, 300) || `HTTP ${reply.status}`;
}

// ---------------------------------------------------------------- results as rows

/** RFC 4180 lines of a CSV text, quotes kept apart from separators and line breaks. */
export function parseCsv(text: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = '';
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quoted) {
			if (ch === '"' && text[i + 1] === '"') {
				field += '"';
				i++;
			} else if (ch === '"') quoted = false;
			else field += ch;
		} else if (ch === '"') quoted = true;
		else if (ch === ',') {
			row.push(field);
			field = '';
		} else if (ch === '\n' || ch === '\r') {
			if (ch === '\r' && text[i + 1] === '\n') i++;
			row.push(field);
			rows.push(row);
			row = [];
			field = '';
		} else field += ch;
	}
	if (field || row.length) {
		row.push(field);
		rows.push(row);
	}
	return rows;
}

const HIDDEN_FLUX = new Set(['', 'result', 'table', '_start', '_stop']);

/**
 * Flux's annotated CSV as one grid: the columns of every table (without result, table, _start and
 * _stop), `_time` first. When there is more than one table a `series` column names each one by its
 * group key (`cpu.usage_user{host="a"}`), so a chart draws one line per table.
 */
export function fluxRows(csv: string, maxRows: number, started: number): QueryResult {
	const lines = parseCsv(csv);
	const columns: string[] = [];
	const rows: Record<string, string | null>[] = [];
	const seriesKeys = new Set<string>();
	let header: string[] | null = null;
	let defaults: string[] = [];
	let group: string[] = [];
	let truncated = false;
	let tableId = '';
	let tables = 0;
	for (const line of lines) {
		if (line.length === 1 && line[0] === '') {
			header = null;
			continue;
		}
		if (line[0] === '#datatype') {
			header = null;
			continue;
		}
		if (line[0] === '#group') {
			group = line;
			continue;
		}
		if (line[0] === '#default') {
			defaults = line;
			continue;
		}
		if (!header) {
			header = line;
			if (header.includes('error') && header.includes('reference')) continue;
			for (const c of header) if (!HIDDEN_FLUX.has(c) && !columns.includes(c)) columns.push(c);
			continue;
		}
		const at = (name: string): string | undefined => {
			const i = header!.indexOf(name);
			return i < 0 ? undefined : line[i] || defaults[i] || '';
		};
		if (header.includes('error') && header.includes('reference')) throw new Error(at('error') || 'The query failed');
		const id = `${at('result') ?? ''}|${at('table') ?? ''}`;
		if (id !== tableId) {
			tableId = id;
			tables++;
		}
		if (rows.length >= maxRows) {
			truncated = true;
			continue;
		}
		const record: Record<string, string | null> = {};
		header.forEach((c, i) => {
			if (!HIDDEN_FLUX.has(c)) record[c] = (line[i] ?? '') === '' ? (defaults[i] ? defaults[i] : null) : line[i];
		});
		const keyCols = header.filter((c, i) => group[i] === 'true' && !HIDDEN_FLUX.has(c) && c !== '_time' && c !== '_value');
		const name = [record._measurement, record._field].filter(Boolean).join('.');
		const tags = keyCols.filter(c => c !== '_measurement' && c !== '_field').map(c => `${c}="${record[c] ?? ''}"`);
		record.series = tags.length ? `${name}{${tags.join(', ')}}` : name || id;
		seriesKeys.add(record.series);
		rows.push(record);
	}
	const withSeries = tables > 1 && seriesKeys.size > 1;
	const ordered = [...(columns.includes('_time') ? ['_time'] : []), ...(withSeries ? ['series'] : []), ...(columns.includes('_value') ? ['_value'] : []), ...columns.filter(c => c !== '_time' && c !== '_value')];
	return { columns: ordered, rows: rows.map(r => ordered.map(c => r[c] ?? null)), truncated, durationMs: Date.now() - started };
}

/** The v1 API's JSON (InfluxQL): one grid of every series, a `series` column when it is grouped, tags as columns. */
export function influxqlRows(json: unknown, maxRows: number, started: number): QueryResult {
	const results = arr(obj(json).results);
	const failed = results.map(r => str(obj(r).error)).find(Boolean);
	if (failed) throw new Error(failed);
	const series = results.flatMap(r => arr(obj(r).series).map(obj));
	const columns: string[] = [];
	const tagNames: string[] = [];
	for (const s of series) {
		for (const c of arr(s.columns).map(str)) if (!columns.includes(c)) columns.push(c);
		for (const t of Object.keys(obj(s.tags))) if (!tagNames.includes(t)) tagNames.push(t);
	}
	const grouped = series.length > 1 || tagNames.length > 0;
	const ordered = [...(columns.includes('time') ? ['time'] : []), ...(grouped ? ['series'] : []), ...columns.filter(c => c !== 'time'), ...tagNames.filter(t => !columns.includes(t))];
	const rows: (string | null)[][] = [];
	let truncated = false;
	outer: for (const s of series) {
		const cols = arr(s.columns).map(str);
		const tags = obj(s.tags) as Record<string, string>;
		const name = `${str(s.name)}${
			Object.keys(tags).length
				? `{${Object.entries(tags)
						.map(([k, v]) => `${k}="${v}"`)
						.join(', ')}}`
				: ''
		}`;
		for (const v of arr(s.values)) {
			if (rows.length >= maxRows) {
				truncated = true;
				break outer;
			}
			const values = arr(v);
			rows.push(ordered.map(c => (c === 'series' ? name : cols.includes(c) ? cell(values[cols.indexOf(c)]) : (tags[c] ?? null))));
		}
	}
	return { columns: ordered, rows, truncated, durationMs: Date.now() - started };
}

/** v3's JSON (an array of objects) as a grid, `time` first; timestamps get their zone. */
export function jsonRows(json: unknown, maxRows: number, started: number): QueryResult {
	const list = arr(json).map(obj);
	const columns: string[] = [];
	for (const r of list.slice(0, 1000)) for (const k of Object.keys(r)) if (!columns.includes(k)) columns.push(k);
	const ordered = [...(columns.includes('time') ? ['time'] : []), ...columns.filter(c => c !== 'time')];
	const rows = list.slice(0, maxRows).map(r => ordered.map(c => utc(cell(r[c]))));
	return { columns: ordered, rows, truncated: list.length > maxRows, durationMs: Date.now() - started };
}

/** The range as Flux sees it: `v.timeRangeStart`, `v.timeRangeStop`, `v.windowPeriod` (what the InfluxDB UI sends). */
function fluxExtern(range: ResolvedRange): unknown {
	const prop = (name: string, value: unknown): unknown => ({ type: 'Property', key: { type: 'Identifier', name }, value });
	return {
		type: 'File',
		package: null,
		imports: null,
		body: [
			{
				type: 'OptionStatement',
				assignment: {
					type: 'VariableAssignment',
					id: { type: 'Identifier', name: 'v' },
					init: {
						type: 'ObjectExpression',
						properties: [
							prop('timeRangeStart', { type: 'DateTimeLiteral', value: range.start.toISOString() }),
							prop('timeRangeStop', { type: 'DateTimeLiteral', value: range.end.toISOString() }),
							prop('windowPeriod', { type: 'DurationLiteral', values: [{ magnitude: range.stepMs, unit: 'ms' }] }),
						],
					},
				},
			},
		],
	};
}

/** Points in a line protocol text (lines that are not empty or comments). */
export const countPoints = (text: string): number => text.split('\n').filter(l => l.trim() && !l.trim().startsWith('#')).length;

// ---------------------------------------------------------------- the driver

export const influxdbDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const token = connection.auth === 'password' ? (endpoint.password ?? '').trim() : '';
		let scheme = 'Token';
		const http = new HttpApi(connection, endpoint, { defaultPort: 8086, clouds: CLOUDS, headers: (): Record<string, string> => (token ? { authorization: `${scheme} ${token}` } : {}) });
		const readOnly = !!connection.readOnly;
		let mode: Mode;
		let version = '';
		let org = param(connection, 'org')?.trim() ?? '';

		const send = async (path: string, options: Parameters<HttpApi['request']>[1] = {}): Promise<HttpReply> => {
			const reply = await http.request(path, options);
			if (reply.status >= 200 && reply.status < 300) return reply;
			throw Object.assign(new Error(problem(reply)), { status: reply.status });
		};
		const json = async (path: string, options: Parameters<HttpApi['request']>[1] = {}): Promise<unknown> => (await send(path, options)).json;

		try {
			const ping = await http.request('ping', { accept: '*/*' });
			if (ping.status === 401 && !token) throw new Error('This server wants an API token. Choose the login API token.');
			version = str(ping.headers['x-influxdb-version']) || str(obj(ping.json).version);
			const build = str(ping.headers['x-influxdb-build']);
			const wanted = param(connection, 'version')?.trim().toLowerCase();
			if (wanted === 'v2' || wanted === 'v3' || wanted === 'serverless') mode = wanted;
			else if (/^v?3/.test(version)) mode = 'v3';
			else if (/cloud/i.test(build) || CLOUDS.test(http.base.hostname)) {
				// Cloud TSM speaks Flux, Serverless and Dedicated do not.
				const probe = await http.request('api/v2/query', { body: JSON.stringify({ query: 'buckets() |> limit(n: 1)', type: 'flux' }), accept: 'application/csv', query: org ? { org } : {} });
				mode = probe.status >= 200 && probe.status < 300 ? 'v2' : 'serverless';
			} else mode = 'v2';
			if (mode === 'v3') scheme = 'Bearer';
			if (!version) version = mode === 'v3' ? '3' : mode === 'serverless' ? 'Cloud' : '2';
			if (ping.status >= 400 && ping.status !== 401) throw new Error(problem(ping));
			// The token must be good: a cheap call that needs it.
			if (mode === 'v3') await json('api/v3/configure/database', { query: { format: 'json' } });
			else if (!org && mode === 'v2') {
				const orgs = arr(obj(await json('api/v2/orgs', { query: { limit: '1' } })).orgs);
				org = str(obj(orgs[0]).name);
			} else await json('api/v2/buckets', { query: { limit: '1', ...(org ? { org } : {}) } });
		} catch (err) {
			http.close();
			throw err;
		}
		const defaultDb = connection.database?.trim() || '';
		const label = mode === 'v3' ? `InfluxDB ${version}` : mode === 'serverless' ? 'InfluxDB Cloud Serverless' : `InfluxDB ${version.replace(/^v/, '')}`;

		// ---- buckets or databases ----
		let bucketCache: { at: number; list: InfluxBucket[] } | null = null;
		async function buckets(): Promise<InfluxBucket[]> {
			if (bucketCache && Date.now() - bucketCache.at < 30_000) return bucketCache.list;
			let list: InfluxBucket[];
			if (mode === 'v3') {
				const rows = arr(await json('api/v3/configure/database', { query: { format: 'json' } })).map(obj);
				// Retention is in system.databases (Core 3.x); without it (older servers) it is unknown.
				let retention: Map<string, number> | null = null;
				try {
					const sys = arr((await send('api/v3/query_sql', { body: JSON.stringify({ db: '_internal', q: 'SELECT database_name, retention_period_ns FROM system.databases', format: 'json' }) })).json).map(obj);
					retention = new Map(sys.map(r => [str(r.database_name), typeof r.retention_period_ns === 'number' ? Math.round(r.retention_period_ns / 1e9) : 0]));
				} catch {
					retention = null;
				}
				list = rows
					.map(r => {
						const name = str(r['iox::database'] ?? r.database_name ?? r.name);
						return { name, retentionSeconds: retention ? (retention.get(name) ?? 0) : null };
					})
					// `_internal` is the server's own (system tables, query log).
					.filter(b => b.name !== '_internal' || b.name === defaultDb);
			} else {
				const rows = arr(obj(await json('api/v2/buckets', { query: { limit: '100', ...(org ? { org } : {}) } })).buckets).map(obj);
				// The system buckets (`_monitoring`, `_tasks`: the server's checks and task runs) only when picked.
				list = rows
					.filter(b => str(b.type) !== 'system' || str(b.name) === defaultDb)
					.map(b => {
						const rule = obj(arr(b.retentionRules)[0]);
						return { name: str(b.name), retentionSeconds: rule.everySeconds === undefined ? 0 : Number(rule.everySeconds) || 0, ...(str(b.description) ? { description: str(b.description) } : {}) };
					});
			}
			list = list.filter(b => b.name).sort((a, b) => (a.name === defaultDb ? -1 : b.name === defaultDb ? 1 : a.name.startsWith('_') !== b.name.startsWith('_') ? (a.name.startsWith('_') ? 1 : -1) : a.name.localeCompare(b.name)));
			bucketCache = { at: Date.now(), list };
			return list;
		}

		// ---- the languages ----
		const languages: TsLanguage[] = mode === 'v2' ? ['flux', 'influxql', 'lineProtocol'] : mode === 'v3' ? ['sql', 'influxql', 'lineProtocol'] : ['influxql', 'lineProtocol'];
		const needDb = (db: string | undefined): string => {
			const name = (db ?? '').trim() || defaultDb;
			if (!name) throw new Error(`Choose a ${mode === 'v3' ? 'database' : 'bucket'} for this query (the picker above the editor, or the connection's default).`);
			return name;
		};

		async function influxql(text: string, db: string | undefined, maxRows: number, console: boolean = false): Promise<QueryResult> {
			const started = Date.now();
			const form = new URLSearchParams({ db: needDb(db), q: text });
			const reply = await http.request('query', { body: form.toString(), contentType: 'application/x-www-form-urlencoded', console });
			if (reply.status === 404 && mode === 'v3') {
				const own = await send('api/v3/query_influxql', { body: JSON.stringify({ db: needDb(db), q: text, format: 'json' }), console });
				return jsonRows(own.json ?? JSON.parse(own.text || '[]'), maxRows, started);
			}
			if (reply.status < 200 || reply.status >= 300) {
				const message = problem(reply);
				if (mode === 'v2' && /database not found|no dbrp mapping/i.test(message)) throw new Error(`${message}. InfluxQL needs a DBRP mapping for the bucket (influx v1 dbrp create), or use Flux.`);
				throw new Error(message);
			}
			return influxqlRows(reply.json ?? JSON.parse(reply.text || '{}'), maxRows, started);
		}

		async function sql(text: string, db: string | undefined, maxRows: number, console: boolean = false): Promise<QueryResult> {
			if (mode !== 'v3') throw new Error(mode === 'serverless' ? 'SQL on InfluxDB Cloud Serverless and Dedicated needs Flight SQL, which tystie does not speak yet. Use InfluxQL.' : 'InfluxDB 2 has no SQL. Use Flux or InfluxQL.');
			const started = Date.now();
			const reply = await send('api/v3/query_sql', { body: JSON.stringify({ db: needDb(db), q: text, format: 'json' }), console });
			return jsonRows(reply.json ?? JSON.parse(reply.text || '[]'), maxRows, started);
		}

		async function flux(text: string, range: ResolvedRange, maxRows: number, console: boolean = false): Promise<QueryResult> {
			if (mode !== 'v2') throw new Error(`${label} has no Flux. Use ${mode === 'v3' ? 'SQL or InfluxQL' : 'InfluxQL'}.`);
			const started = Date.now();
			const body = JSON.stringify({ query: text, type: 'flux', extern: fluxExtern(range), dialect: { annotations: ['datatype', 'group', 'default'], header: true, delimiter: ',' } });
			const reply = await send('api/v2/query', { body, accept: 'application/csv', query: org ? { org } : {}, console });
			return fluxRows(reply.text, maxRows, started);
		}

		async function write(text: string, db: string | undefined, precision: string = 'ns'): Promise<number> {
			if (readOnly) throw new Error('This connection is read-only');
			const points = countPoints(text);
			if (!points) throw new Error('No points to write. Line protocol is `measurement,tag=value field=1 [timestamp]`, one point per line.');
			await send('api/v2/write', { body: text, contentType: 'text/plain; charset=utf-8', query: { bucket: needDb(db), precision, ...(org && mode !== 'v3' ? { org } : {}) }, console: true });
			bucketCache = null;
			return points;
		}

		/** One statement of the console or a View. */
		async function run(text: string, language: TsLanguage, range: TimeRange, db: string | undefined, maxRows: number): Promise<QueryResult> {
			if (language === 'lineProtocol') {
				const started = Date.now();
				const points = await write(text, db);
				return { columns: [], rows: [], truncated: false, affected: points, durationMs: Date.now() - started };
			}
			if (readOnly && !isTimeSeriesRead(text, 'influxdb')) throw new Error('This connection is read-only. Only statements that read are allowed');
			const r = resolveRange(range);
			if (language === 'flux') return flux(text, r, maxRows, true);
			const filled = applyMacros(text, r);
			return language === 'sql' ? sql(filled, db, maxRows, true) : influxql(filled, db, maxRows, true);
		}
		const guess = (text: string): TsLanguage => (looksLikeFlux(text) && mode === 'v2' ? 'flux' : mode === 'v3' ? 'sql' : 'influxql');

		// ---- explorer ----
		async function measurements(db: string): Promise<string[]> {
			if (mode === 'v3') {
				const result = await sql('SHOW TABLES', db, 100_000);
				const schema = result.columns.indexOf('table_schema');
				const name = result.columns.indexOf('table_name');
				return result.rows.filter(r => r[schema] === 'iox').map(r => r[name] ?? '');
			}
			try {
				return (await influxql('SHOW MEASUREMENTS', db, 100_000)).rows.map(r => r[0] ?? '');
			} catch (err) {
				if (mode !== 'v2') throw err;
				const range = resolveRange({ last: '30d' });
				const result = await flux(`import "influxdata/influxdb/schema"\nschema.measurements(bucket: ${fluxString(db)}, start: -30d)`, range, 100_000);
				return result.rows.map(r => r[result.columns.indexOf('_value')] ?? '');
			}
		}

		async function columnsOf(db: string, measurement: string): Promise<{ tags: string[]; fields: [string, string][] }> {
			if (mode === 'v3') {
				const result = await sql(`SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'iox' AND table_name = '${measurement.replace(/'/g, "''")}'`, db, 10_000);
				const tags: string[] = [];
				const fields: [string, string][] = [];
				for (const [name, type] of result.rows) {
					if (!name || name === 'time') continue;
					if (/^Dictionary\(/.test(type ?? '')) tags.push(name);
					else fields.push([name, (type ?? '').replace(/^Utf8$/, 'string').toLowerCase()]);
				}
				return { tags, fields };
			}
			try {
				const [tags, fields] = await Promise.all([influxql(`SHOW TAG KEYS FROM ${ident(measurement)}`, db, 10_000), influxql(`SHOW FIELD KEYS FROM ${ident(measurement)}`, db, 10_000)]);
				const ti = tags.columns.indexOf('tagKey');
				const fi = fields.columns.indexOf('fieldKey');
				const ft = fields.columns.indexOf('fieldType');
				return { tags: tags.rows.map(r => r[ti] ?? ''), fields: fields.rows.map(r => [r[fi] ?? '', r[ft] ?? 'field']) };
			} catch (err) {
				if (mode !== 'v2') throw err;
				const range = resolveRange({ last: '30d' });
				const pre = `import "influxdata/influxdb/schema"\n`;
				const [tags, fields] = await Promise.all([
					flux(`${pre}schema.measurementTagKeys(bucket: ${fluxString(db)}, measurement: ${fluxString(measurement)}, start: -30d)`, range, 10_000),
					flux(`${pre}schema.measurementFieldKeys(bucket: ${fluxString(db)}, measurement: ${fluxString(measurement)}, start: -30d)`, range, 10_000),
				]);
				const value = (r: QueryResult): string[] => r.rows.map(x => x[r.columns.indexOf('_value')] ?? '');
				return { tags: value(tags).filter(t => !t.startsWith('_')), fields: value(fields).map(f => [f, 'field'] as [string, string]) };
			}
		}

		/** The data view's statement: newest points first, the filter as InfluxQL or SQL. */
		const latest = (measurement: string, filter: TableFilter, limit: number, offset: number): string => {
			const where = filter.where?.trim() ? ` WHERE ${filter.where.trim()}` : '';
			const order = filter.orderBy?.trim() && mode === 'v3' ? ` ORDER BY ${filter.orderBy.trim()}` : ' ORDER BY time DESC';
			return `SELECT * FROM ${ident(measurement)}${where}${order} LIMIT ${limit}${offset ? ` OFFSET ${offset}` : ''}`;
		};

		const session: DriverSession = {
			serverVersion: label,
			async ping() {
				await send('ping', { accept: '*/*' });
			},
			async listSchemas(): Promise<SchemaInfo[]> {
				const list = await buckets();
				const out: SchemaInfo[] = [];
				// A few buckets at a time: a server with many should not get them all at once.
				for (let i = 0; i < list.length; i += 6) {
					const part = await Promise.all(
						list.slice(i, i + 6).map(async b => {
							let names: string[] = [];
							try {
								names = await measurements(b.name);
							} catch {
								// System buckets (_monitoring, _tasks) and buckets without access list no measurements.
							}
							return {
								name: b.name,
								tables: names
									.filter(Boolean)
									.sort()
									.map(name => ({ name, kind: 'table' as const, rowEstimate: 0, sizeBytes: 0 })),
							};
						}),
					);
					out.push(...part);
				}
				return out;
			},
			async listObjects() {
				return [];
			},
			async query(text: string, maxRows: number = MAX_QUERY_ROWS): Promise<QueryResult> {
				// Paths that run plain text (virtual views, history): the language it reads like, over the last hour.
				return run(text, guess(text), { last: '1h' }, undefined, maxRows);
			},
			async cancel() {
				http.cancel();
			},
			async useSchema() {
				// The bucket or database goes with each query (see timeseries).
			},
			async tableInfo(db: string, measurement: string) {
				const { tags, fields } = await columnsOf(db, measurement);
				const columns: ColumnInfo[] = [
					{ name: 'time', type: 'timestamp', nullable: false, hasDefault: true, generated: false },
					...tags.map(name => ({ name, type: 'tag', nullable: true, hasDefault: false, generated: false })),
					...fields.map(([name, type]) => ({ name, type, nullable: true, hasDefault: false, generated: false })),
				];
				return { kind: 'table' as const, columns, primaryKey: [] };
			},
			async diagram() {
				return { tables: [], relations: [] };
			},
			async tableDetails(db: string, measurement: string): Promise<TableDetails> {
				const [list, cols] = await Promise.all([buckets(), columnsOf(db, measurement)]);
				const bucket = list.find(b => b.name === db);
				const ddl = JSON.stringify(
					{
						[mode === 'v3' ? 'database' : 'bucket']: db,
						retention: bucket ? describeRetention(bucket.retentionSeconds) : 'unknown',
						...(bucket?.description ? { description: bucket.description } : {}),
						measurement,
						tags: cols.tags,
						fields: Object.fromEntries(cols.fields),
					},
					null,
					2,
				);
				return { foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl };
			},
			async columnCatalog() {
				return {};
			},
			native: {
				async rows(db: string, measurement: string, filter: TableFilter, limit: number, offset: number) {
					const text = latest(measurement, filter, limit + 1, offset);
					const result = mode === 'v3' ? await sql(text, db, limit + 1) : await influxql(text, db, limit + 1);
					return { ...result, rows: result.rows.slice(0, limit), truncated: result.rows.length > limit };
				},
				async count(db: string, measurement: string, filter: TableFilter) {
					const where = filter.where?.trim() ? ` WHERE ${filter.where.trim()}` : '';
					if (mode === 'v3') return Number((await sql(`SELECT count(*) FROM ${ident(measurement)}${where}`, db, 1)).rows[0]?.[0] ?? 0) || 0;
					// InfluxQL counts per field: the most points of any field.
					const result = await influxql(`SELECT count(*) FROM ${ident(measurement)}${where}`, db, 1);
					return Math.max(0, ...result.rows.flatMap(r => r.slice(1).map(v => Number(v) || 0)));
				},
			},
			async timeseries(request: TimeSeriesRequest): Promise<TimeSeriesResponse> {
				switch (request.op) {
					case 'query':
						return { op: 'query', result: await run(request.text, request.language, request.range, request.database, Math.max(1, request.maxRows ?? MAX_QUERY_ROWS)) };
					case 'write':
						return { op: 'write', points: await write(request.text, request.database, request.precision) };
					case 'info':
						return { op: 'info', product: 'influxdb', mode, version: label, languages, databases: (await buckets()).map(b => b.name), ...(defaultDb ? { defaultDatabase: defaultDb } : {}) };
					case 'status': {
						const health = mode === 'v2' ? str(obj(await json('health').catch(() => ({}))).status) : '';
						return { op: 'status', product: 'influxdb', mode, version: label, ...(org ? { org } : {}), buckets: await buckets(), ...(health ? { health } : {}) };
					}
					case 'api':
						throw new Error('Not available for InfluxDB');
				}
			},
			async close() {
				http.close();
			},
		};
		return session;
	},
};
