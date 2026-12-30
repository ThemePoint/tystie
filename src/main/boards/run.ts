import type { Connection, QueryResult, VirtualView } from '../../shared/ipc';
import { WIDGET_ROWS_MAX, WIDGET_TIMEOUT_MS, sourceProblem, type WidgetSource } from '../../shared/boards';
import { dialectOf, getPlatform, isSqlPlatform, isTimeSeries, type PlatformId } from '../../shared/platforms';
import { canBindParams, paramLabel, paramNames, pickParams, type QueryParams } from '../../shared/sqlParams';
import { selectAll } from '../../shared/sqlNames';
import { refuseQuery } from '../copilot/readOnly';
import { isTimeSeriesRead, looksLikeFlux, tsDialect, type TimeSeriesRequest, type TimeSeriesResponse, type TsLanguage } from '../../shared/timeseries';

/**
 * Runs a widget's source: the same read-only path as the copilot's run_read_query (one statement that
 * reads, checked before it is sent; a read-only connection refuses writes again in sessions.query),
 * capped at WIDGET_ROWS_MAX rows and given up after WIDGET_TIMEOUT_MS.
 */

export interface WidgetRunHost {
	isConnected(id: string): boolean;
	query(id: string, sql: string, maxRows: number, schema?: string, params?: QueryParams): Promise<QueryResult>;
	/** InfluxDB and Prometheus (see shared/timeseries); without it their widgets do not run. */
	timeseries?(id: string, request: TimeSeriesRequest): Promise<TimeSeriesResponse>;
}

export class WidgetRunError extends Error {
	constructor(
		message: string,
		readonly code: 'source' | 'refused' | 'platform' | 'notConnected' | 'timeout' | 'failed',
	) {
		super(message);
	}
}

/** The statement a source runs on `connection`: its SQL, the virtual view's, or every row of the table. */
export function sourceStatement(source: WidgetSource, connection: Connection, views: VirtualView[]): { sql: string; schema?: string } {
	const problem = sourceProblem(source);
	if (problem) throw new WidgetRunError(problem, 'source');
	if (!isSqlPlatform(connection.engine)) throw new WidgetRunError(`${getPlatform(connection.engine).label} is not supported in Views yet. Only SQL connections are.`, 'platform');
	switch (source.kind) {
		case 'sql':
			return { sql: source.sql!.trim().replace(/;\s*$/, ''), ...(source.schema ? { schema: source.schema } : {}) };
		case 'view': {
			const view = views.find(v => v.id === source.viewId);
			if (!view) throw new WidgetRunError('The virtual view no longer exists.', 'source');
			return { sql: view.sql.trim().replace(/;\s*$/, '') };
		}
		case 'table':
			return { sql: selectAll(connection.engine, source.schema ?? '', source.table!, WIDGET_ROWS_MAX) };
	}
}

/** Gives up waiting after `ms`; the statement itself is not cancelled (the session may be busy with someone else's). */
function withTimeout<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	return Promise.race([
		work,
		new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new WidgetRunError(`No answer after ${Math.round(ms / 1000)} s.`, 'timeout')), ms);
			if (signal) {
				onAbort = (): void => reject(new WidgetRunError('Stopped', 'failed'));
				if (signal.aborted) onAbort();
				else signal.addEventListener('abort', onAbort, { once: true });
			}
		}),
	]).finally(() => {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener('abort', onAbort);
	});
}

/**
 * The values of the board's variables the statement uses (`:name`), for binding; undefined when it uses
 * none, so a statement without parameters runs exactly as before.
 */
export function sourceParams(sql: string, engine: PlatformId, params: QueryParams | undefined): QueryParams | undefined {
	const names = paramNames(sql, engine);
	if (!names.length) return undefined;
	const unknown = names.filter(n => !params?.[n]);
	if (unknown.length) throw new WidgetRunError(`The View has no variable for ${unknown.map(paramLabel).join(', ')}. Add a value variable of that name (a date range gives :name_from and :name_to).`, 'source');
	if (!canBindParams(engine)) throw new WidgetRunError(`${getPlatform(engine).label} cannot bind parameters. Variables like ${paramLabel(names[0])} do not work here.`, 'platform');
	return pickParams(params!, names);
}

/**
 * The query a time-series source runs: its text (a virtual view's), or for a table the newest points
 * of a measurement (InfluxQL) or a metric's series (PromQL), and the language it is in.
 */
export function timeSeriesStatement(source: WidgetSource, connection: Connection, views: VirtualView[]): { text: string; language: TsLanguage; database?: string } {
	const problem = sourceProblem(source);
	if (problem) throw new WidgetRunError(problem, 'source');
	const prom = dialectOf(connection.engine) === 'prometheus';
	const loki = dialectOf(connection.engine) === 'loki';
	const database = source.schema?.trim() || undefined;
	const pick = (text: string): TsLanguage => (prom ? 'promql' : loki ? 'logql' : source.language && source.language !== 'promql' ? source.language : looksLikeFlux(text) ? 'flux' : 'influxql');
	switch (source.kind) {
		case 'sql':
			return { text: source.sql!.trim(), language: pick(source.sql!), ...(database ? { database } : {}) };
		case 'view': {
			const view = views.find(v => v.id === source.viewId);
			if (!view) throw new WidgetRunError('The virtual view no longer exists.', 'source');
			return { text: view.sql.trim(), language: pick(view.sql), ...(database ? { database } : {}) };
		}
		case 'table': {
			const table = source.table!;
			if (prom) return { text: table, language: 'promql' };
			// Loki: the table is a label value of the label `schema` names.
			if (loki) return { text: `sum(count_over_time({${source.schema ?? ''}="${table.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"}[$__interval]))`, language: 'logql' };
			const text = `SELECT * FROM "${table.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" WHERE $timeFilter`;
			return { text, language: source.language === 'sql' ? 'sql' : 'influxql', ...(database ? { database } : {}) };
		}
	}
}

/** InfluxDB and Prometheus: one query over the source's range, read-only. */
async function runTimeSeries(host: WidgetRunHost, connection: Connection, views: VirtualView[], source: WidgetSource, options: { maxRows?: number; timeoutMs?: number; signal?: AbortSignal }): Promise<QueryResult> {
	const { text, language, database } = timeSeriesStatement(source, connection, views);
	if (language === 'lineProtocol' || !isTimeSeriesRead(text, tsDialect(dialectOf(connection.engine))))
		throw new WidgetRunError('Only queries that read are allowed. Nothing that writes points or deletes data.', 'refused');
	if (!host.timeseries) throw new WidgetRunError(`${getPlatform(connection.engine).label} is not supported here.`, 'platform');
	if (!host.isConnected(connection.id)) throw new WidgetRunError(`"${connection.name}" is not connected.`, 'notConnected');
	const maxRows = Math.max(1, Math.min(WIDGET_ROWS_MAX, Math.floor(options.maxRows ?? WIDGET_ROWS_MAX)));
	try {
		const reply = await withTimeout(host.timeseries(connection.id, { op: 'query', text, language, range: source.range ?? { last: '1h' }, maxRows, ...(database ? { database } : {}) }), options.timeoutMs ?? WIDGET_TIMEOUT_MS, options.signal);
		if (reply.op !== 'query') throw new WidgetRunError('Unexpected answer', 'failed');
		return reply.result;
	} catch (err) {
		if (err instanceof WidgetRunError) throw err;
		throw new WidgetRunError(String((err as Error)?.message ?? err), 'failed');
	}
}

/** `params`: the board's value variables (see boardParams), bound where the statement uses them. */
export async function runSource(host: WidgetRunHost, connection: Connection, views: VirtualView[], source: WidgetSource, options: { maxRows?: number; timeoutMs?: number; signal?: AbortSignal; params?: QueryParams } = {}): Promise<QueryResult> {
	if (isTimeSeries(connection.engine)) return runTimeSeries(host, connection, views, source, options);
	const { sql, schema } = sourceStatement(source, connection, views);
	const refused = refuseQuery(sql, connection.engine);
	if (refused) throw new WidgetRunError(refused, 'refused');
	const params = sourceParams(sql, connection.engine, options.params);
	if (!host.isConnected(connection.id)) throw new WidgetRunError(`"${connection.name}" is not connected.`, 'notConnected');
	const maxRows = Math.max(1, Math.min(WIDGET_ROWS_MAX, Math.floor(options.maxRows ?? WIDGET_ROWS_MAX)));
	try {
		return await withTimeout(host.query(connection.id, sql, maxRows, schema, params), options.timeoutMs ?? WIDGET_TIMEOUT_MS, options.signal);
	} catch (err) {
		if (err instanceof WidgetRunError) throw err;
		throw new WidgetRunError(String((err as Error)?.message ?? err), 'failed');
	}
}
