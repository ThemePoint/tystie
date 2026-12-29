import type { Connection, QueryResult, SchemaInfo, TableDetails, TableShape } from '../../shared/ipc';
import type { CopilotStep, CopilotToolName, CopilotUiAction, CopilotUiResult } from '../../shared/copilot';
import { getPlatform, hasQueries, isSqlPlatform } from '../../shared/platforms';
import { formatResult, refuseQuery, ROWS_DEFAULT, ROWS_MAX } from './readOnly';
import { canBindParams, paramLabel, paramNames, PARAM_TYPES, type ParamType, type QueryParams } from '../../shared/sqlParams';
import type { PlatformId } from '../../shared/platforms';
import type { ToolCall, ToolResult, ToolSpec } from './providers';
import { BOARD_TOOL_SPECS, executeBoardTool, isBoardTool, type BoardToolHost } from './boardTools';

/**
 * What the copilot can do. Everything reads, except opening things in the window and saving a virtual
 * view (a saved query that lives in tystie, not in the database). Nothing writes to a database.
 */
export const TOOL_SPECS: ToolSpec[] = [
	{
		name: 'list_connections',
		description: 'Lists the saved connections: id, name, platform, database, whether it is connected and whether it is read-only.',
		parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
	},
	{
		name: 'connect',
		description: 'Opens a saved connection (as the Connect button in the explorer does). Needed before tables can be listed live, described or queried.',
		parameters: { type: 'object', properties: { connection_id: { type: 'string' } }, required: ['connection_id'], additionalProperties: false },
	},
	{
		name: 'list_tables',
		description: 'Lists schemas with their tables and views (name, kind, estimated rows). Without `schema`, all schemas. Works offline from the last known state when not connected.',
		parameters: { type: 'object', properties: { connection_id: { type: 'string' }, schema: { type: 'string', description: 'Only this schema' } }, required: ['connection_id'], additionalProperties: false },
	},
	{
		name: 'describe_table',
		description: 'Columns of a table or view (name, type, nullable, default), its primary key and its foreign keys in both directions.',
		parameters: {
			type: 'object',
			properties: { connection_id: { type: 'string' }, schema: { type: 'string' }, table: { type: 'string' } },
			required: ['connection_id', 'schema', 'table'],
			additionalProperties: false,
		},
	},
	{
		name: 'run_read_query',
		description: `Runs ONE read-only SQL statement (SELECT, WITH … SELECT, SHOW, EXPLAIN without ANALYZE) on a connected SQL connection and returns at most ${ROWS_MAX} rows (default ${ROWS_DEFAULT}), long values cut. Anything that writes is refused. Prefer aggregates and LIMIT; never select more than needed. Values can be passed as bound parameters: write :name in sql and give it in params.`,
		parameters: {
			type: 'object',
			properties: {
				connection_id: { type: 'string' },
				sql: { type: 'string' },
				schema: { type: 'string', description: 'Default schema for unqualified names' },
				max_rows: { type: 'integer', description: `1–${ROWS_MAX}` },
				params: {
					type: 'array',
					items: {
						type: 'object',
						properties: {
							name: { type: 'string', description: 'The parameter as written in sql without the colon, e.g. customer_id for :customer_id' },
							value: { type: 'string', description: 'The value as text. list: comma separated. Ignored for null.' },
							type: { type: 'string', enum: [...PARAM_TYPES], description: 'Default text. datetime: YYYY-MM-DD or YYYY-MM-DD HH:MM:SS' },
						},
						required: ['name', 'value'],
					},
					description: 'Values for the :name parameters in sql, bound by the driver (never spliced into the SQL). Use them for values taken from the user or from earlier results.',
				},
			},
			required: ['connection_id', 'sql'],
			additionalProperties: false,
		},
	},
	{
		name: 'open_table',
		description: "Opens a table or view in the user's window (data grid tab).",
		parameters: {
			type: 'object',
			properties: { connection_id: { type: 'string' }, schema: { type: 'string' }, table: { type: 'string' } },
			required: ['connection_id', 'schema', 'table'],
			additionalProperties: false,
		},
	},
	{
		name: 'open_console',
		description: "Opens a new query console in the user's window with the given SQL, without running it. Use this to hand over statements the user should review and run themselves.",
		parameters: { type: 'object', properties: { connection_id: { type: 'string' }, sql: { type: 'string' }, schema: { type: 'string' } }, required: ['connection_id', 'sql'], additionalProperties: false },
	},
	{
		name: 'create_virtual_view',
		description:
			'Saves a virtual view: a named read-only SELECT kept in tystie (not in the database) that the explorer lists like a view, and opens it. The statement is checked to be a read and, when connected, test-run first. Only when the user asks for a view.',
		parameters: {
			type: 'object',
			properties: { connection_id: { type: 'string' }, name: { type: 'string', description: 'Up to 100 characters' }, sql: { type: 'string' } },
			required: ['connection_id', 'name', 'sql'],
			additionalProperties: false,
		},
	},
	// Views (boards): pages of charts in tystie, see boardTools.ts.
	...BOARD_TOOL_SPECS,
];

/** Everything the tools need from the app, so they can run (and be tested) without Electron. */
export interface ToolHost {
	connections(): Connection[];
	isConnected(id: string): boolean;
	/** Live schemas when connected, else the cached ones (null: none known). */
	schemas(id: string): Promise<{ schemas: SchemaInfo[]; live: boolean } | null>;
	tableShape(id: string, schema: string, table: string): Promise<TableShape>;
	tableDetails(id: string, schema: string, table: string): Promise<TableDetails>;
	query(id: string, sql: string, maxRows: number, schema?: string, params?: QueryParams): Promise<QueryResult>;
	cancel(id: string): Promise<void>;
	ui(action: CopilotUiAction, signal: AbortSignal): Promise<CopilotUiResult>;
	/** Views (boards): kept in the vault (see boardTools.ts). */
	boards?: BoardToolHost;
}

export interface ToolRun {
	host: ToolHost;
	signal: AbortSignal;
	step: (step: CopilotStep) => void;
}

class ToolFailure extends Error {}

const QUERY_TIMEOUT_MS = 60_000;
const LIST_MAX = 400;

const str = (v: unknown, max = 100_000): string => (typeof v === 'string' ? v.slice(0, max) : '');
const errorText = (err: unknown): string => String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

function connectionFor(host: ToolHost, input: Record<string, unknown>): Connection {
	const id = str(input.connection_id, 100);
	const connection = host.connections().find(c => c.id === id) ?? host.connections().find(c => c.name === id);
	if (!connection) throw new ToolFailure(`Unknown connection "${id}". Call list_connections for the ids.`);
	return connection;
}

function requireConnected(host: ToolHost, c: Connection): void {
	if (!host.isConnected(c.id)) throw new ToolFailure(`"${c.name}" is not connected. Call connect first.`);
}

/** Runs `work` but gives up when the chat is stopped (and asks the database to stop as well). */
async function abortable<T>(signal: AbortSignal, work: Promise<T>, onAbort?: () => void): Promise<T> {
	if (signal.aborted) throw new ToolFailure('Stopped');
	let timer: ReturnType<typeof setTimeout> | undefined;
	let listener: (() => void) | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_resolve, reject) => {
				listener = (): void => {
					onAbort?.();
					reject(new ToolFailure('Stopped'));
				};
				signal.addEventListener('abort', listener, { once: true });
				timer = setTimeout(() => {
					onAbort?.();
					reject(new ToolFailure(`No answer after ${QUERY_TIMEOUT_MS / 1000} s, cancelled.`));
				}, QUERY_TIMEOUT_MS);
			}),
		]);
	} finally {
		clearTimeout(timer);
		if (listener) signal.removeEventListener('abort', listener);
	}
}

type Outcome = { content: string; step?: Partial<CopilotStep> };

async function execute(name: CopilotToolName, input: Record<string, unknown>, run: ToolRun, base: CopilotStep): Promise<Outcome> {
	const { host, signal } = run;
	switch (name) {
		case 'list_connections': {
			const list = host.connections().map(c => ({
				id: c.id,
				name: c.name,
				platform: getPlatform(c.engine).label,
				engine: c.engine,
				database: c.database || undefined,
				sql: isSqlPlatform(c.engine),
				connected: host.isConnected(c.id),
				readOnly: c.readOnly || undefined,
				environment: c.environment || undefined,
			}));
			return { content: JSON.stringify(list), step: { count: list.length } };
		}
		case 'connect': {
			const c = connectionFor(host, input);
			base.args.connection = c.name;
			run.step({ ...base });
			if (host.isConnected(c.id)) return { content: `"${c.name}" is already connected.` };
			const result = await host.ui({ kind: 'connect', connectionId: c.id }, signal);
			if (!result.ok) throw new ToolFailure(result.error);
			return { content: `Connected to "${c.name}"${result.detail ? ` (${result.detail})` : ''}.` };
		}
		case 'list_tables': {
			const c = connectionFor(host, input);
			const wanted = str(input.schema, 500);
			Object.assign(base.args, { connection: c.name, ...(wanted ? { schema: wanted } : {}) });
			run.step({ ...base });
			const known = await abortable(signal, host.schemas(c.id));
			if (!known) throw new ToolFailure(`Nothing known about "${c.name}" yet. Call connect first.`);
			const schemas = wanted ? known.schemas.filter(s => s.name === wanted) : known.schemas;
			if (wanted && !schemas.length) throw new ToolFailure(`No schema "${wanted}". Schemas: ${known.schemas.map(s => s.name).join(', ')}`);
			let count = 0;
			const out = schemas.map(s => ({
				schema: s.name,
				tables: s.tables.slice(0, Math.max(0, LIST_MAX - count)).map(t => {
					count++;
					return t.rowEstimate > 0 ? `${t.name}${t.kind === 'view' ? ' (view)' : ''} ~${t.rowEstimate} rows` : `${t.name}${t.kind === 'view' ? ' (view)' : ''}`;
				}),
				...(s.tables.length > LIST_MAX ? { more: s.tables.length - LIST_MAX } : {}),
			}));
			const total = schemas.reduce((n, s) => n + s.tables.length, 0);
			const note = known.live ? '' : '\n(From the last time it was connected, may be outdated.)';
			return { content: JSON.stringify(out) + (count < total ? `\n(${total - count} more not listed. Ask for one schema.)` : '') + note, step: { count: total } };
		}
		case 'describe_table': {
			const c = connectionFor(host, input);
			const schema = str(input.schema, 500);
			const table = str(input.table, 500);
			if (!table) throw new ToolFailure('`table` is required.');
			Object.assign(base.args, { connection: c.name, schema, table });
			run.step({ ...base });
			requireConnected(host, c);
			const shape = await abortable(signal, host.tableShape(c.id, schema, table));
			let keys: Pick<TableDetails, 'foreignKeys' | 'referencedBy' | 'indexes'> | null = null;
			try {
				keys = await abortable(signal, host.tableDetails(c.id, schema, table));
			} catch (err) {
				if (err instanceof ToolFailure && signal.aborted) throw err;
			}
			const out = {
				kind: shape.kind,
				columns: shape.columns.map(col => ({
					name: col.name,
					type: col.type,
					nullable: col.nullable,
					...(col.hasDefault ? { hasDefault: true } : {}),
					...(col.generated ? { generated: true } : {}),
					...(col.options ? { options: col.options.slice(0, 50) } : {}),
				})),
				primaryKey: shape.primaryKey,
				...(keys
					? {
							foreignKeys: keys.foreignKeys.map(f => `${f.columns.join(', ')} → ${f.schema}.${f.table}(${f.otherColumns.join(', ')})`),
							referencedBy: keys.referencedBy.map(f => `${f.schema}.${f.table}(${f.columns.join(', ')}) → ${f.otherColumns.join(', ')}`),
							indexes: keys.indexes.slice(0, 50).map(i => `${i.name}: ${i.columns.join(', ')}${i.unique ? ' (unique)' : ''}`),
						}
					: {}),
			};
			return { content: JSON.stringify(out), step: { count: shape.columns.length } };
		}
		case 'run_read_query': {
			const c = connectionFor(host, input);
			const sql = str(input.sql).trim();
			const schema = str(input.schema, 200) || undefined;
			const requested = typeof input.max_rows === 'number' && Number.isFinite(input.max_rows) ? Math.floor(input.max_rows) : ROWS_DEFAULT;
			const maxRows = Math.max(1, Math.min(ROWS_MAX, requested));
			Object.assign(base.args, { connection: c.name });
			base.sql = sql;
			run.step({ ...base });
			const refused = refuseQuery(sql, c.engine);
			if (refused) throw new ToolFailure(refused);
			const params = toolParams(input.params, sql, c.engine);
			requireConnected(host, c);
			const result = await abortable(signal, host.query(c.id, sql, maxRows + 1, schema, params), () => void host.cancel(c.id).catch(() => undefined));
			const formatted = formatResult(result, maxRows);
			return { content: `${formatted.text}\n(${result.durationMs} ms)`, step: { count: formatted.rows } };
		}
		case 'open_table': {
			const c = connectionFor(host, input);
			const schema = str(input.schema, 500);
			const table = str(input.table, 500);
			Object.assign(base.args, { connection: c.name, table });
			run.step({ ...base });
			const result = await host.ui({ kind: 'openTable', connectionId: c.id, schema, table }, signal);
			if (!result.ok) throw new ToolFailure(result.error);
			return { content: `Opened ${schema ? `${schema}.` : ''}${table}.` };
		}
		case 'open_console': {
			const c = connectionFor(host, input);
			const sql = str(input.sql, 1_000_000);
			Object.assign(base.args, { connection: c.name });
			base.sql = sql;
			run.step({ ...base });
			if (!hasQueries(c.engine)) throw new ToolFailure(`${getPlatform(c.engine).label} has no query console.`);
			const result = await host.ui({ kind: 'openConsole', connectionId: c.id, sql, ...(str(input.schema, 200) ? { schema: str(input.schema, 200) } : {}) }, signal);
			if (!result.ok) throw new ToolFailure(result.error);
			return { content: 'Opened a new console with the statement (not run). The user can review and run it.' };
		}
		case 'create_virtual_view': {
			const c = connectionFor(host, input);
			const name = str(input.name, 200).trim();
			const sql = str(input.sql).trim().replace(/;\s*$/, '');
			Object.assign(base.args, { connection: c.name, name });
			base.sql = sql;
			run.step({ ...base });
			if (!name || name.length > 100) throw new ToolFailure('A name of 1–100 characters is required.');
			const refused = refuseQuery(sql, c.engine);
			if (refused) throw new ToolFailure(refused);
			// A view that fails on its first open helps nobody: try it first where possible.
			if (host.isConnected(c.id)) {
				try {
					await abortable(signal, host.query(c.id, sql, 1), () => void host.cancel(c.id).catch(() => undefined));
				} catch (err) {
					if (signal.aborted) throw err;
					throw new ToolFailure(`The statement fails: ${errorText(err)}`);
				}
			}
			const result = await host.ui({ kind: 'createVirtualView', connectionId: c.id, name, sql }, signal);
			if (!result.ok) throw new ToolFailure(result.error);
			return { content: `Saved the virtual view "${name}" and opened it.` };
		}
	}
}

/** Runs one tool call; failures go back to the model as an error result, and to the chat as a failed step. */
/** run_read_query's `params` as query parameters; undefined when the statement has none. */
function toolParams(raw: unknown, sql: string, engine: PlatformId): QueryParams | undefined {
	const names = paramNames(sql, engine);
	if (!names.length) return undefined;
	if (!canBindParams(engine)) throw new ToolFailure(`${getPlatform(engine).label} cannot bind parameters. Write the values into the statement.`);
	const params: QueryParams = {};
	for (const p of Array.isArray(raw) ? (raw as Record<string, unknown>[]) : []) {
		const name = typeof p?.name === 'string' ? p.name.trim().replace(/^:/, '') : '';
		const type = (PARAM_TYPES as readonly string[]).includes(String(p?.type)) ? (p.type as ParamType) : 'text';
		const value = p?.value === null || p?.value === undefined ? '' : typeof p.value === 'object' ? JSON.stringify(p.value) : String(p.value);
		if (name) params[name] = { type: p?.value === null ? 'null' : type, value: value.slice(0, 100_000) };
	}
	const missing = names.filter(n => !params[n]);
	if (missing.length) throw new ToolFailure(`No value for ${missing.map(paramLabel).join(', ')}. Give it in params, or write the value into the statement.`);
	return params;
}

export async function runTool(call: ToolCall, run: ToolRun): Promise<ToolResult> {
	const base: CopilotStep = { id: call.id, tool: call.name, status: 'running', args: {} };
	const result = (content: string, isError: boolean): ToolResult => ({ id: call.id, name: call.name, content, isError, ...(call.providerId ? { providerId: call.providerId } : {}) });
	if (!TOOL_SPECS.some(t => t.name === call.name)) {
		run.step({ ...base, status: 'error', error: 'Unknown tool' });
		return result(`Unknown tool "${call.name}".`, true);
	}
	if (call.invalid) {
		run.step({ ...base, status: 'error', error: 'Invalid arguments' });
		return result('The arguments were not valid JSON. Call the tool again with complete arguments.', true);
	}
	try {
		const { host } = run;
		const outcome = isBoardTool(call.name)
			? host.boards
				? await executeBoardTool(
						call.name,
						call.input ?? {},
						{
							connections: () => host.connections(),
							isConnected: id => host.isConnected(id),
							query: (id, sql, maxRows, schema, params) => host.query(id, sql, maxRows, schema, params),
							ui: (action, signal) => host.ui(action, signal),
							boards: host.boards,
							signal: run.signal,
							step: run.step,
						},
						base,
					)
				: { content: 'Views are not available here.' }
			: await execute(call.name as CopilotToolName, call.input ?? {}, run, base);
		run.step({ ...base, ...outcome.step, status: 'done' });
		return result(outcome.content, false);
	} catch (err) {
		const message = errorText(err);
		run.step({ ...base, status: 'error', error: message.slice(0, 300) });
		return result(message, true);
	}
}
