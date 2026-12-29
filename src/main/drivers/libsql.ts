import http from 'node:http';
import https from 'node:https';
import type { Connection } from '../../shared/ipc';
import type { BoundStatement } from '../../shared/sqlParams';
import { sqliteCatalog } from './catalog';
import { nodeTls, tlsOf } from './tls';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, queryResult, type Driver, type DriverSession, type Endpoint, type Exec } from './types';

/**
 * Turso / libSQL (sqld) over Hrana's HTTP protocol (v2 pipeline): SQLite's SQL and catalog, sent as
 * JSON to `/v2/pipeline` with the auth token as bearer. A request without a baton runs on a fresh
 * stream (autocommit); a transaction keeps its stream with the baton the server hands back.
 */

type HranaValue = { type: 'null' } | { type: 'integer'; value: string } | { type: 'float'; value: number } | { type: 'text'; value: string } | { type: 'blob'; base64: string };
interface HranaResult {
	cols: { name: string | null }[];
	rows: HranaValue[][];
	affected_row_count: number;
}
type HranaRequest = { type: 'execute'; stmt: { sql: string; args?: HranaValue[]; want_rows?: boolean } } | { type: 'close' };
type HranaReply = { type: 'ok'; response: { type: string; result?: HranaResult } } | { type: 'error'; error: { message: string; code?: string } };
interface PipelineReply {
	baton: string | null;
	base_url: string | null;
	results: HranaReply[];
}

/** Integers beyond 2^53 stay exact as text; blobs as bytes (shown as hex). */
function fromHrana(v: HranaValue): unknown {
	switch (v.type) {
		case 'null':
			return null;
		case 'integer': {
			const n = Number(v.value);
			return Number.isSafeInteger(n) ? n : v.value;
		}
		case 'float':
			return v.value;
		case 'text':
			return v.value;
		case 'blob':
			return Buffer.from(v.base64, 'base64');
	}
}

function toHrana(v: unknown): HranaValue {
	if (v === null || v === undefined) return { type: 'null' };
	if (Array.isArray(v)) throw new Error('libSQL cannot bind a list. Use one parameter per value, e.g. in (:a, :b)');
	if (typeof v === 'boolean') return { type: 'integer', value: v ? '1' : '0' };
	if (typeof v === 'bigint') return { type: 'integer', value: v.toString() };
	if (typeof v === 'number') return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
	return { type: 'text', value: String(v) };
}

export const libsqlDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const own = tlsOf(endpoint);
		// Turso is HTTPS only (public certificates); a local sqld usually plain HTTP (TLS off, or `?tls=0` as libSQL's clients take it).
		const secure = own ? own.mode !== 'disable' : !/^(0|false|no|off)$/i.test(param(connection, 'tls') ?? '');
		const host = endpoint.host ?? connection.host;
		const port = endpoint.port ?? connection.port ?? (secure ? 443 : 8080);
		const token = endpoint.password;
		/** Where the server wants the stream's next request (Hrana's base_url), else the connection's. */
		let base: string | null = null;

		function post(body: unknown): Promise<PipelineReply> {
			const payload = Buffer.from(JSON.stringify(body));
			const target = base ? new URL('v2/pipeline', base.endsWith('/') ? base : `${base}/`) : null;
			const options: https.RequestOptions = {
				method: 'POST',
				host: target ? target.hostname : host,
				port: target ? Number(target.port) || (target.protocol === 'https:' ? 443 : 80) : port,
				path: target ? target.pathname : '/v2/pipeline',
				headers: { 'content-type': 'application/json', 'content-length': payload.length, ...(token ? { authorization: `Bearer ${token}` } : {}) },
				timeout: CONNECT_TIMEOUT_MS,
				...(secure ? nodeTls(own ?? { mode: 'verify-full' }, endpoint.servername) : {}),
			};
			return new Promise((resolve, reject) => {
				const req = (secure ? https : http).request(options, res => {
					const chunks: Buffer[] = [];
					res.on('data', (c: Buffer) => chunks.push(c));
					res.on('end', () => {
						const text = Buffer.concat(chunks).toString('utf8');
						if (res.statusCode === 401 || res.statusCode === 403) return reject(new Error('libSQL refused the auth token'));
						if ((res.statusCode ?? 500) >= 400) return reject(new Error(`libSQL answered HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
						try {
							resolve(JSON.parse(text) as PipelineReply);
						} catch {
							reject(new Error('libSQL sent an answer that is not JSON. Is this a libSQL server (sqld)?'));
						}
					});
				});
				req.on('timeout', () => req.destroy(new Error('libSQL did not answer in time')));
				req.on('error', reject);
				req.end(payload);
			});
		}

		/** Runs statements in one round trip; `baton` continues a stream, `keep` leaves it open. */
		async function pipeline(stmts: { sql: string; args?: unknown[] }[], baton: string | null, keep: boolean): Promise<{ results: HranaResult[]; baton: string | null }> {
			const requests: HranaRequest[] = stmts.map(s => ({ type: 'execute', stmt: { sql: s.sql, args: (s.args ?? []).map(toHrana), want_rows: true } }));
			if (!keep) requests.push({ type: 'close' });
			const reply = await post({ baton, requests });
			base = keep ? reply.base_url : null;
			const results: HranaResult[] = [];
			for (const r of reply.results.slice(0, stmts.length)) {
				if (r.type === 'error') throw new Error(r.error.message);
				results.push(r.response.result ?? { cols: [], rows: [], affected_row_count: 0 });
			}
			return { results, baton: reply.baton };
		}

		const one = async (sql: string, args?: unknown[]): Promise<HranaResult> => (await pipeline([{ sql, args }], null, false)).results[0];
		const run = async (sql: string): Promise<Record<string, unknown>[]> => {
			const r = await one(sql);
			return r.rows.map(row => Object.fromEntries(r.cols.map((c, i) => [c.name ?? `column${i + 1}`, fromHrana(row[i])])));
		};

		const version = await one('select sqlite_version() as v');
		const catalog = sqliteCatalog(run);
		return {
			serverVersion: `libSQL (SQLite ${String(fromHrana(version.rows[0]?.[0] ?? { type: 'null' }) ?? '')})`,
			ping: async () => void (await one('select 1')),
			listSchemas: () => catalog.schemas(),
			listObjects: () => catalog.objects(),
			tableInfo: (schema, table) => catalog.tableInfo(schema, table),
			diagram: schema => catalog.diagram(schema),
			tableDetails: (schema, table) => catalog.tableDetails(schema, table),
			columnCatalog: () => catalog.columns(),
			async transaction(work: (exec: Exec) => Promise<void>) {
				let baton = (await pipeline([{ sql: 'begin' }], null, true)).baton;
				try {
					await work(async (sql, params) => {
						const step = await pipeline([{ sql, args: params }], baton, true);
						baton = step.baton;
						return step.results[0].affected_row_count;
					});
					await pipeline([{ sql: 'commit' }], baton, false);
				} catch (err) {
					await pipeline([{ sql: 'rollback' }], baton, false).catch(() => undefined);
					base = null;
					throw err;
				}
			},
			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement) {
				const started = Date.now();
				const r = bound ? await one(bound.sql, bound.values) : await one(sql);
				const columns = r.cols.map((c, i) => c.name ?? `column${i + 1}`);
				if (columns.length === 0) return queryResult([], [], started, r.affected_row_count);
				return queryResult(
					columns,
					r.rows.slice(0, maxRows + 1).map(row => row.map(fromHrana)),
					started,
					undefined,
					maxRows,
				);
			},
			close: async () => undefined,
		};
	},
};
