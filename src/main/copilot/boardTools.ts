import { randomUUID } from 'node:crypto';
import type { Connection, EnvironmentDef, VirtualView } from '../../shared/ipc';
import type { CopilotStep, CopilotUiAction, CopilotUiResult } from '../../shared/copilot';
import {
	AGGREGATES,
	BOARD_COLUMNS,
	BOARD_NAME_MAX,
	BOARD_VARIABLES_MAX,
	BOARD_WIDGETS_MAX,
	CHART_KINDS,
	NUMBER_STYLES,
	SERIES_MAX,
	VARIABLE_CHOICES_MAX,
	VARIABLE_NAME_PATTERN,
	VARIABLE_OPTIONS_MAX,
	VARIABLE_TYPES,
	VARIABLE_VALUE_MAX,
	WIDGET_HEIGHTS,
	WIDGET_ROWS_MAX,
	WIDGET_TITLE_MAX,
	boardParams,
	checkMapping,
	isValueVariable,
	paramNamesOf,
	variablesUsedBy,
	variableValue,
	variableValueProblem,
	columnKinds,
	defaultMapping,
	describeIssue,
	resolveConnection,
	sourceProblem,
	suggestOptions,
	type Board,
	type BoardInput,
	type BoardVariable,
	type BoardWidget,
	type ChartKind,
	type NumberFormat,
	type VariableType,
	type WidgetMapping,
	type WidgetSource,
} from '../../shared/boards';
import { runSource, WidgetRunError, type WidgetRunHost } from '../boards/run';
import type { ToolSpec } from './providers';
import { messages } from '../../shared/i18n';

/** A built-in environment has no stored name (the window translates it): its English one here. */
const environmentLabel = (e: EnvironmentDef): string => e.name || (messages.en.environment as Record<string, unknown>)[e.id]?.toString() || e.id;

/**
 * The copilot's tools for boards — called "Views" in the UI. A View is a page of charts, numbers and
 * tables in tystie, not a database view and not a virtual view. Every widget is test-run before it is
 * saved (read-only, row cap, timeout) and its field mapping checked against the actual columns, so the
 * model gets a useful error to fix instead of a broken widget.
 */

export const BOARD_TOOL_NAMES = ['list_view_boards', 'create_view_board', 'add_board_widget', 'update_board_widget', 'remove_board_widget', 'set_board_variable'] as const;
export type BoardToolName = (typeof BOARD_TOOL_NAMES)[number];
export const isBoardTool = (name: string): name is BoardToolName => (BOARD_TOOL_NAMES as readonly string[]).includes(name);

export interface BoardToolHost {
	boards(): Board[];
	views(): VirtualView[];
	environments(): EnvironmentDef[];
	save(input: BoardInput): Board;
}

/** What the board tools need of the copilot's host (see tools.ts ToolHost). */
export interface BoardRun {
	connections(): Connection[];
	isConnected(id: string): boolean;
	query: WidgetRunHost['query'];
	ui(action: CopilotUiAction, signal: AbortSignal): Promise<CopilotUiResult>;
	boards: BoardToolHost;
	signal: AbortSignal;
	step: (step: CopilotStep) => void;
}

export class BoardToolFailure extends Error {}

const WIDGET_PROPERTIES = {
	title: { type: 'string', description: `Up to ${WIDGET_TITLE_MAX} characters` },
	connection_id: { type: 'string', description: 'Fixed connection to read from. Give this or `variable`.' },
	variable: { type: 'string', description: 'Name of a connection variable of the View (e.g. env). The widget then reads from the connection picked in the View toolbar.' },
	sql: {
		type: 'string',
		description: 'ONE read-only statement (SELECT / WITH … SELECT). Aggregate in SQL: return few rows, already grouped and ordered. Value variables of the View go in as :name (bound, no quotes). Give this, `table` or `virtual_view_id`.',
	},
	schema: { type: 'string', description: 'Default schema for `sql`, or the schema of `table`' },
	table: { type: 'string', description: 'Show the rows of this table or database view (needs `schema`)' },
	virtual_view_id: { type: 'string', description: "Run a saved virtual view's statement" },
	chart: { type: 'string', enum: [...CHART_KINDS], description: 'kpi: one number (+ optional comparison). line/area: over time. bar: categories. stackedBar: parts per category or time. table: rows.' },
	x: { type: 'string', description: 'line/area/bar/stackedBar: the time or category column' },
	y: { type: 'array', items: { type: 'string' }, description: `Numeric columns, one series each (at most ${SERIES_MAX}). With \`series\` only the first is used.` },
	series: { type: 'string', description: 'Column whose values become the series (long format), e.g. country' },
	value: { type: 'string', description: 'kpi: the numeric column (first row, or aggregated)' },
	compare: { type: 'string', description: 'kpi: numeric column to compare with (e.g. previous period)' },
	columns: { type: 'array', items: { type: 'string' }, description: 'table: columns to show (empty: all)' },
	aggregate: { type: 'string', enum: [...AGGREGATES], description: 'How rows with the same x (and series) are combined. Default sum. kpi: aggregates all rows instead of using the first.' },
	format: {
		type: 'object',
		properties: { style: { type: 'string', enum: [...NUMBER_STYLES] }, decimals: { type: 'integer' }, currency: { type: 'string', description: 'ISO code, e.g. EUR' } },
		required: ['style'],
		description: 'percent expects ratios (0.25 = 25 %)',
	},
	width: { type: 'integer', description: `Columns spanned, 1–${BOARD_COLUMNS} (default: kpi 1, table 4, charts 2)` },
	height: { type: 'string', enum: [...WIDGET_HEIGHTS] },
};

const VARIABLE_PROPERTIES = {
	name: { type: 'string', description: 'Identifier, e.g. env, country, period' },
	label: { type: 'string', description: 'Shown in the View toolbar' },
	type: {
		type: 'string',
		enum: [...VARIABLE_TYPES],
		description:
			'Default connection: switches the connection of the widgets bound to it (`variable`). The others are value variables: an input in the toolbar, used in widget SQL as :name and bound as a parameter. dateRange gives :name_from and :name_to (YYYY-MM-DD, empty ends are NULL). An empty number or date is NULL.',
	},
	options: {
		type: 'array',
		items: { type: 'object', properties: { label: { type: 'string' }, connection_id: { type: 'string' } }, required: ['label', 'connection_id'] },
		description: 'connection: each option is one connection, e.g. Prod, Staging, Dev',
	},
	suggest_from_connection_id: { type: 'string', description: 'connection, instead of `options`: one option per connection of the same platform, labelled by its environment (dev, staging, prod …)' },
	choices: { type: 'array', items: { type: 'string' }, description: `select: the values to pick from (at most ${VARIABLE_CHOICES_MAX})` },
	default: { type: 'string', description: 'Value variables: the starting value. date: YYYY-MM-DD, dateRange: YYYY-MM-DD/YYYY-MM-DD, select: one of the choices (default: the first)' },
};

const VIEW_WORD = 'a View (a page of charts and numbers in tystie, not a database view and not a virtual view)';

export const BOARD_TOOL_SPECS: ToolSpec[] = [
	{
		name: 'list_view_boards',
		description: `Lists the user's Views: id, name, variables and widgets (id, title, chart, source). A View is ${VIEW_WORD}.`,
		parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
	},
	{
		name: 'create_view_board',
		description: `Creates ${VIEW_WORD} with widgets and opens it. Each widget reads from its own connection or from a connection variable. Every widget is test-run (read-only, at most ${WIDGET_ROWS_MAX} rows) and its columns checked before anything is saved. The connections must be connected. Fix the reported problems and call again.`,
		parameters: {
			type: 'object',
			properties: {
				name: { type: 'string', description: `Up to ${BOARD_NAME_MAX} characters` },
				variables: { type: 'array', items: { type: 'object', properties: VARIABLE_PROPERTIES, required: ['name'] }, description: 'Connection and value variables, defined before the widgets that use them' },
				widgets: { type: 'array', items: { type: 'object', properties: WIDGET_PROPERTIES, required: ['title', 'chart'] } },
			},
			required: ['name', 'widgets'],
			additionalProperties: false,
		},
	},
	{
		name: 'add_board_widget',
		description: 'Adds one widget to an existing View (test-run and checked first) and shows the View.',
		parameters: {
			type: 'object',
			properties: { board_id: { type: 'string' }, widget: { type: 'object', properties: WIDGET_PROPERTIES, required: ['title', 'chart'] }, position: { type: 'integer', description: '0-based, default: at the end' } },
			required: ['board_id', 'widget'],
			additionalProperties: false,
		},
	},
	{
		name: 'update_board_widget',
		description: 'Changes a widget of a View: only the given fields change (a new source or chart is test-run and checked again). Shows the View.',
		parameters: {
			type: 'object',
			properties: { board_id: { type: 'string' }, widget_id: { type: 'string' }, widget: { type: 'object', properties: WIDGET_PROPERTIES, required: [] }, position: { type: 'integer', description: 'Move it to this 0-based place' } },
			required: ['board_id', 'widget_id', 'widget'],
			additionalProperties: false,
		},
	},
	{
		name: 'remove_board_widget',
		description: 'Removes a widget from a View and shows the View.',
		parameters: { type: 'object', properties: { board_id: { type: 'string' }, widget_id: { type: 'string' } }, required: ['board_id', 'widget_id'], additionalProperties: false },
	},
	{
		name: 'set_board_variable',
		description:
			'Creates or replaces a variable of a View, or removes it (`remove`). A connection variable (e.g. env: Prod / Staging / Dev, each one connection) switches the connection of the widgets bound to it. A value variable (text, number, date, dateRange, select) is an input in the toolbar that widget SQL uses as :name. Widgets that use it are test-run with its default.',
		parameters: {
			type: 'object',
			properties: { board_id: { type: 'string' }, ...VARIABLE_PROPERTIES, remove: { type: 'boolean' } },
			required: ['board_id', 'name'],
			additionalProperties: false,
		},
	},
];

// ---- input → model ----

const str = (v: unknown, max = 100_000): string => (typeof v === 'string' ? v.slice(0, max).trim() : '');
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map(x => x.slice(0, 500)) : []);
const has = (input: Record<string, unknown>, key: string): boolean => input[key] !== undefined && input[key] !== null;

function boardFor(run: BoardRun, input: Record<string, unknown>): Board {
	const id = str(input.board_id, 100);
	const board = run.boards.boards().find(b => b.id === id) ?? run.boards.boards().find(b => b.name === id);
	if (!board) throw new BoardToolFailure(`Unknown View "${id}". Call list_view_boards for the ids.`);
	return board;
}

function connectionById(run: BoardRun, id: string): Connection {
	const c = run.connections().find(x => x.id === id) ?? run.connections().find(x => x.name === id);
	if (!c) throw new BoardToolFailure(`Unknown connection "${id}". Call list_connections for the ids.`);
	return c;
}

function variableFrom(run: BoardRun, input: Record<string, unknown>, existing?: BoardVariable): BoardVariable {
	const name = str(input.name, 60);
	if (!VARIABLE_NAME_PATTERN.test(name)) throw new BoardToolFailure(`"${name}" is not a valid variable name: letters, digits and _, starting with a letter.`);
	const type = (has(input, 'type') ? str(input.type, 20) : 'connection') as VariableType;
	if (!(VARIABLE_TYPES as readonly string[]).includes(type)) throw new BoardToolFailure(`type must be one of ${VARIABLE_TYPES.join(', ')}.`);
	if (type !== 'connection') {
		const choices = strList(input.choices)
			.map(c => c.trim().slice(0, VARIABLE_VALUE_MAX))
			.filter(Boolean);
		if (type === 'select' && !choices.length) throw new BoardToolFailure(`The select variable "${name}" needs choices.`);
		if (choices.length > VARIABLE_CHOICES_MAX) throw new BoardToolFailure(`At most ${VARIABLE_CHOICES_MAX} choices.`);
		const defaultValue = str(input.default, VARIABLE_VALUE_MAX);
		const variable: BoardVariable = {
			id: existing?.id ?? randomUUID(),
			name,
			...(str(input.label, 60) ? { label: str(input.label, 60) } : {}),
			type,
			options: [],
			...(type === 'select' ? { choices: [...new Set(choices)] } : {}),
			...(defaultValue ? { defaultValue } : {}),
		};
		const problem = defaultValue ? variableValueProblem(variable, defaultValue) : null;
		if (problem) throw new BoardToolFailure(`The default of "${name}" is ${problem}.`);
		return variable;
	}
	let options: { label: string; connectionId: string }[];
	if (has(input, 'suggest_from_connection_id')) {
		const reference = connectionById(run, str(input.suggest_from_connection_id, 100));
		options = suggestOptions(reference, run.connections(), run.boards.environments(), environmentLabel);
	} else {
		const raw = Array.isArray(input.options) ? (input.options as Record<string, unknown>[]) : [];
		options = raw.map(o => ({ label: str(o?.label, 60), connectionId: connectionById(run, str(o?.connection_id, 100)).id }));
	}
	if (!options.length) throw new BoardToolFailure(`The variable "${name}" needs at least one option (options or suggest_from_connection_id).`);
	if (options.length > VARIABLE_OPTIONS_MAX) throw new BoardToolFailure(`At most ${VARIABLE_OPTIONS_MAX} options.`);
	if (options.some(o => !o.label)) throw new BoardToolFailure('Every option needs a label.');
	return {
		id: existing?.id ?? randomUUID(),
		name,
		...(str(input.label, 60) ? { label: str(input.label, 60) } : {}),
		type: 'connection',
		options: options.map(o => ({ id: existing?.options.find(x => x.connectionId === o.connectionId)?.id ?? randomUUID(), ...o })),
	};
}

const defaultWidth = (chart: ChartKind): number => (chart === 'kpi' ? 1 : chart === 'table' ? 4 : 2);

/** A widget from the model's arguments; `base` is the widget being changed (only given fields change). */
function widgetFrom(run: BoardRun, board: Pick<Board, 'variables'>, input: Record<string, unknown>, base?: BoardWidget): BoardWidget {
	const chart = (has(input, 'chart') ? str(input.chart, 20) : base?.chart) as ChartKind;
	if (!(CHART_KINDS as readonly string[]).includes(chart)) throw new BoardToolFailure(`chart must be one of ${CHART_KINDS.join(', ')}.`);
	const title = has(input, 'title') ? str(input.title, WIDGET_TITLE_MAX) : (base?.title ?? '');

	// The source: a new target or query replaces the old one; otherwise it stays.
	let source: WidgetSource = base ? { ...base.source } : { kind: 'sql' };
	if (has(input, 'connection_id') || has(input, 'variable')) {
		delete source.connectionId;
		delete source.variableId;
		if (has(input, 'variable')) {
			const name = str(input.variable, 60);
			const variable = board.variables.find(v => v.name.toLowerCase() === name.toLowerCase());
			if (!variable) throw new BoardToolFailure(`The View has no variable "${name}". Variables: ${board.variables.map(v => v.name).join(', ') || 'none'}. Define it first (variables / set_board_variable).`);
			if (isValueVariable(variable))
				throw new BoardToolFailure(
					`"${name}" is a ${variable.type} variable, not a connection variable. Use it in the SQL as ${paramNamesOf(variable)
						.map(n => `:${n}`)
						.join(' and ')} and give the widget a connection_id.`,
				);
			source.variableId = variable.id;
		} else source.connectionId = connectionById(run, str(input.connection_id, 100)).id;
	}
	if (has(input, 'sql') || has(input, 'table') || has(input, 'virtual_view_id')) {
		const target = { connectionId: source.connectionId, variableId: source.variableId };
		if (has(input, 'sql')) source = { ...target, kind: 'sql', sql: str(input.sql).replace(/;\s*$/, ''), ...(str(input.schema, 500) ? { schema: str(input.schema, 500) } : {}) };
		else if (has(input, 'table')) source = { ...target, kind: 'table', schema: str(input.schema, 500), table: str(input.table, 500) };
		else {
			const view = run.boards.views().find(v => v.id === str(input.virtual_view_id, 100));
			if (!view) throw new BoardToolFailure(`Unknown virtual view "${str(input.virtual_view_id, 100)}".`);
			source = { ...target, kind: 'view', viewId: view.id };
		}
	} else if (has(input, 'schema') && source.kind === 'sql') source.schema = str(input.schema, 500) || undefined;
	for (const key of Object.keys(source) as (keyof WidgetSource)[]) if (source[key] === undefined) delete source[key];
	if (!source.connectionId && !source.variableId) throw new BoardToolFailure('Give the widget a connection_id or a variable.');
	const problem = sourceProblem(source);
	if (problem) throw new BoardToolFailure(problem);

	// The mapping: given fields replace those of the widget; a changed chart type starts over.
	const mappingKeys = ['x', 'y', 'series', 'value', 'compare', 'columns', 'aggregate'] as const;
	const fresh = !base || (has(input, 'chart') && chart !== base.chart);
	const mapping: WidgetMapping = fresh ? {} : { ...base!.mapping };
	for (const key of mappingKeys) {
		if (!has(input, key)) continue;
		if (key === 'y' || key === 'columns') mapping[key] = strList(input[key]).slice(0, key === 'y' ? SERIES_MAX : 200);
		else if (key === 'aggregate') {
			const value = str(input.aggregate, 10);
			if (value && !(AGGREGATES as readonly string[]).includes(value)) throw new BoardToolFailure(`aggregate must be one of ${AGGREGATES.join(', ')}.`);
			if (value) mapping.aggregate = value as WidgetMapping['aggregate'];
			else delete mapping.aggregate;
		} else {
			const value = str(input[key], 500);
			if (value) mapping[key] = value;
			else delete mapping[key];
		}
	}

	let format: NumberFormat | undefined = base?.format;
	if (has(input, 'format')) {
		const f = input.format as Record<string, unknown>;
		const style = str(f?.style, 20);
		if (!(NUMBER_STYLES as readonly string[]).includes(style)) throw new BoardToolFailure(`format.style must be one of ${NUMBER_STYLES.join(', ')}.`);
		const decimals = typeof f.decimals === 'number' && Number.isFinite(f.decimals) ? Math.max(0, Math.min(10, Math.floor(f.decimals))) : undefined;
		const currency = str(f.currency, 3).toUpperCase();
		if (style === 'currency' && currency && !/^[A-Z]{3}$/.test(currency)) throw new BoardToolFailure('format.currency must be an ISO code like EUR.');
		format = { style: style as NumberFormat['style'], ...(decimals !== undefined ? { decimals } : {}), ...(style === 'currency' ? { currency: currency || 'EUR' } : {}) };
	}
	const width = typeof input.width === 'number' ? Math.max(1, Math.min(BOARD_COLUMNS, Math.floor(input.width))) : (base?.width ?? defaultWidth(chart));
	const heightInput = str(input.height, 5);
	const height = (WIDGET_HEIGHTS as readonly string[]).includes(heightInput) ? (heightInput as BoardWidget['height']) : (base?.height ?? (chart === 'kpi' ? 'sm' : 'md'));
	return { id: base?.id ?? randomUUID(), title, source, chart, mapping, ...(format ? { format } : {}), width, height };
}

/**
 * Runs a widget once and checks its mapping against the result. Fills in a mapping when none was
 * given. Returns a short note for the model (rows, columns), or throws what is wrong.
 */
async function verify(run: BoardRun, board: Pick<Board, 'variables' | 'selection' | 'values'>, widget: BoardWidget): Promise<string> {
	const resolved = resolveConnection(board, widget.source);
	if (!resolved.ok) throw new BoardToolFailure(`Widget "${widget.title}": ${resolved.reason === 'noVariable' ? 'its variable is gone' : resolved.reason === 'noOption' ? 'its variable has no options' : 'no connection'}.`);
	const connection = run.connections().find(c => c.id === resolved.connectionId);
	if (!connection) throw new BoardToolFailure(`Widget "${widget.title}": the connection no longer exists.`);
	let result;
	try {
		result = await runSource(run, connection, run.boards.views(), widget.source, { signal: run.signal, params: boardParams(board) });
	} catch (err) {
		if (run.signal.aborted) throw new BoardToolFailure('Stopped');
		const e = err as WidgetRunError;
		if (e.code === 'notConnected') throw new BoardToolFailure(`Widget "${widget.title}": "${connection.name}" is not connected. Call connect first.`);
		throw new BoardToolFailure(`Widget "${widget.title}": the query fails on "${connection.name}": ${e.message}`);
	}
	const empty = !Object.values(widget.mapping).some(v => (Array.isArray(v) ? v.length : !!v));
	if (empty || (widget.chart !== 'table' && widget.chart !== 'kpi' && !widget.mapping.x)) widget.mapping = { ...defaultMapping(widget.chart, result), ...(widget.mapping.aggregate ? { aggregate: widget.mapping.aggregate } : {}) };
	const issues = result.rows.length ? checkMapping(widget.chart, widget.mapping, result) : checkMapping(widget.chart, widget.mapping, { columns: result.columns, rows: [] }).filter(i => i.code !== 'notNumeric');
	if (issues.length) throw new BoardToolFailure(`Widget "${widget.title}": ${issues.map(i => describeIssue(i, result)).join(' ')}`);
	const kinds = columnKinds(result);
	const sql = widget.source.kind === 'sql' ? (widget.source.sql ?? '') : widget.source.kind === 'view' ? (run.boards.views().find(v => v.id === widget.source.viewId)?.sql ?? '') : '';
	const values = variablesUsedBy(board, sql, connection.engine).map(v => `${v.name} = ${variableValue(board, v) || 'empty'}`);
	const via = [resolved.variable ? `variable ${resolved.variable.name} = ${resolved.option?.label}` : '', ...values].filter(Boolean).join(', ');
	const viaText = via ? ` (${via})` : '';
	const notes = [`${result.rows.length}${result.truncated ? '+' : ''} rows from "${connection.name}"${viaText}`, `columns ${result.columns.map((c, i) => `${c}:${kinds[i]}`).join(', ')}`, `mapping ${JSON.stringify(widget.mapping)}`];
	if (!result.rows.length) notes.push('the query returns no rows now, the widget shows an empty state');
	if (result.truncated) notes.push(`more than ${WIDGET_ROWS_MAX} rows: aggregate in SQL`);
	return `"${widget.title}" (${widget.id}): ${notes.join(' · ')}`;
}

async function saveAndShow(run: BoardRun, input: BoardInput): Promise<Board> {
	let saved: Board;
	try {
		saved = run.boards.save(input);
	} catch (err) {
		throw new BoardToolFailure(`Not saved: ${(err as Error).message}`);
	}
	const shown = await run.ui({ kind: 'openBoard', boardId: saved.id }, run.signal);
	if (!shown.ok && !run.signal.aborted) throw new BoardToolFailure(`Saved, but the View could not be opened: ${shown.error}`);
	return saved;
}

const summary = (board: Board, run: BoardRun): unknown => ({
	id: board.id,
	name: board.name,
	variables: board.variables.map(v =>
		isValueVariable(v)
			? { id: v.id, name: v.name, label: v.label, type: v.type, use_in_sql: paramNamesOf(v).map(n => `:${n}`), ...(v.choices ? { choices: v.choices } : {}), value: variableValue(board, v) }
			: {
					id: v.id,
					name: v.name,
					label: v.label,
					type: 'connection',
					options: v.options.map(o => ({ label: o.label, connection: run.connections().find(c => c.id === o.connectionId)?.name ?? '(deleted)', connection_id: o.connectionId })),
				},
	),
	widgets: board.widgets.map(w => ({
		id: w.id,
		title: w.title,
		chart: w.chart,
		source: w.source.variableId ? `variable ${board.variables.find(v => v.id === w.source.variableId)?.name ?? '?'}` : `connection ${run.connections().find(c => c.id === w.source.connectionId)?.name ?? '(deleted)'} (${w.source.connectionId})`,
		...(w.source.kind === 'sql' ? { sql: (w.source.sql ?? '').slice(0, 400) } : w.source.kind === 'table' ? { table: `${w.source.schema}.${w.source.table}` } : { virtual_view_id: w.source.viewId }),
		mapping: w.mapping,
	})),
});

const inputOf = (board: Board): BoardInput => ({
	id: board.id,
	name: board.name,
	widgets: board.widgets,
	variables: board.variables,
	selection: board.selection,
	values: board.values ?? {},
	refreshSeconds: board.refreshSeconds,
	...(board.categoryId ? { categoryId: board.categoryId } : {}),
});

/** Whether a widget's statement uses a value variable (`:name`, on the connection it reads from now). */
function widgetUses(run: BoardRun, board: Pick<Board, 'variables' | 'selection'>, widget: BoardWidget, variable: BoardVariable): boolean {
	if (!isValueVariable(variable)) return false;
	const sql = widget.source.kind === 'sql' ? (widget.source.sql ?? '') : widget.source.kind === 'view' ? (run.boards.views().find(v => v.id === widget.source.viewId)?.sql ?? '') : '';
	const resolved = resolveConnection(board, widget.source);
	const engine = (resolved.ok ? run.connections().find(c => c.id === resolved.connectionId)?.engine : undefined) ?? 'postgres';
	return variablesUsedBy({ variables: [variable] }, sql, engine).length > 0;
}

export async function executeBoardTool(name: BoardToolName, input: Record<string, unknown>, run: BoardRun, base: CopilotStep): Promise<{ content: string; step?: Partial<CopilotStep> }> {
	switch (name) {
		case 'list_view_boards': {
			const boards = run.boards.boards();
			return { content: JSON.stringify(boards.map(b => summary(b, run))), step: { count: boards.length } };
		}
		case 'create_view_board': {
			const boardName = str(input.name, 200);
			base.args.name = boardName;
			run.step({ ...base });
			if (!boardName || boardName.length > BOARD_NAME_MAX) throw new BoardToolFailure(`A name of 1–${BOARD_NAME_MAX} characters is required.`);
			const rawVariables = Array.isArray(input.variables) ? (input.variables as Record<string, unknown>[]) : [];
			if (rawVariables.length > BOARD_VARIABLES_MAX) throw new BoardToolFailure(`At most ${BOARD_VARIABLES_MAX} variables.`);
			const variables = rawVariables.map(v => variableFrom(run, v ?? {}));
			const allNames = variables.flatMap(v => (v.type === 'dateRange' ? [v.name, ...paramNamesOf(v)] : [v.name])).map(n => n.toLowerCase());
			if (new Set(allNames).size !== allNames.length) throw new BoardToolFailure('Variable names must be unique (a dateRange "x" also takes x_from and x_to).');
			const rawWidgets = Array.isArray(input.widgets) ? (input.widgets as Record<string, unknown>[]) : [];
			if (!rawWidgets.length) throw new BoardToolFailure('Give at least one widget.');
			if (rawWidgets.length > BOARD_WIDGETS_MAX) throw new BoardToolFailure(`At most ${BOARD_WIDGETS_MAX} widgets.`);
			const draft = { variables, selection: {}, values: {} };
			const widgets = rawWidgets.map(w => widgetFrom(run, draft, w ?? {}));
			base.sql = widgets
				.map(w => (w.source.kind === 'sql' ? `-- ${w.title}\n${w.source.sql}` : ''))
				.filter(Boolean)
				.join('\n\n');
			run.step({ ...base });
			// Every widget is checked; all problems go back at once, so one retry can fix them all.
			const notes: string[] = [];
			const problems: string[] = [];
			for (const w of widgets) {
				try {
					notes.push(await verify(run, draft, w));
				} catch (err) {
					if (run.signal.aborted) throw err;
					problems.push((err as Error).message);
				}
			}
			if (problems.length) throw new BoardToolFailure(`Nothing saved. ${problems.join('\n')}`);
			const board = await saveAndShow(run, { name: boardName, widgets, variables, selection: {}, values: {}, refreshSeconds: 0 });
			return { content: `Created the View "${board.name}" (id ${board.id}) and opened it.\n${notes.join('\n')}`, step: { count: widgets.length } };
		}
		case 'add_board_widget': {
			const board = boardFor(run, input);
			const widget = widgetFrom(run, board, (input.widget as Record<string, unknown>) ?? {});
			Object.assign(base.args, { name: board.name, title: widget.title });
			if (widget.source.kind === 'sql') base.sql = widget.source.sql;
			run.step({ ...base });
			if (board.widgets.length >= BOARD_WIDGETS_MAX) throw new BoardToolFailure(`A View holds at most ${BOARD_WIDGETS_MAX} widgets.`);
			const note = await verify(run, board, widget);
			const widgets = [...board.widgets];
			const at = typeof input.position === 'number' ? Math.max(0, Math.min(widgets.length, Math.floor(input.position))) : widgets.length;
			widgets.splice(at, 0, widget);
			await saveAndShow(run, { ...inputOf(board), widgets });
			return { content: `Added to "${board.name}": ${note}` };
		}
		case 'update_board_widget': {
			const board = boardFor(run, input);
			const id = str(input.widget_id, 100);
			const current = board.widgets.find(w => w.id === id) ?? board.widgets.find(w => w.title === id);
			if (!current) throw new BoardToolFailure(`"${board.name}" has no widget "${id}". Widgets: ${board.widgets.map(w => `${w.id} (${w.title})`).join(', ')}`);
			const changes = (input.widget as Record<string, unknown>) ?? {};
			const widget = widgetFrom(run, board, changes, current);
			Object.assign(base.args, { name: board.name, title: widget.title });
			if (widget.source.kind === 'sql') base.sql = widget.source.sql;
			run.step({ ...base });
			const note = await verify(run, board, widget);
			let widgets = board.widgets.map(w => (w.id === current.id ? widget : w));
			if (typeof input.position === 'number') {
				widgets = widgets.filter(w => w.id !== widget.id);
				widgets.splice(Math.max(0, Math.min(widgets.length, Math.floor(input.position))), 0, widget);
			}
			await saveAndShow(run, { ...inputOf(board), widgets });
			return { content: `Updated in "${board.name}": ${note}` };
		}
		case 'remove_board_widget': {
			const board = boardFor(run, input);
			const id = str(input.widget_id, 100);
			const current = board.widgets.find(w => w.id === id) ?? board.widgets.find(w => w.title === id);
			Object.assign(base.args, { name: board.name, title: current?.title ?? id });
			run.step({ ...base });
			if (!current) throw new BoardToolFailure(`"${board.name}" has no widget "${id}".`);
			await saveAndShow(run, { ...inputOf(board), widgets: board.widgets.filter(w => w.id !== current.id) });
			return { content: `Removed "${current.title}" from "${board.name}".` };
		}
		case 'set_board_variable': {
			const board = boardFor(run, input);
			const varName = str(input.name, 60);
			Object.assign(base.args, { name: board.name, variable: varName });
			run.step({ ...base });
			const existing = board.variables.find(v => v.name.toLowerCase() === varName.toLowerCase());
			if (input.remove === true) {
				if (!existing) throw new BoardToolFailure(`"${board.name}" has no variable "${varName}".`);
				const bound = board.widgets.filter(w => w.source.variableId === existing.id || widgetUses(run, board, w, existing));
				if (bound.length)
					throw new BoardToolFailure(`Widgets still use "${varName}": ${bound.map(w => w.title).join(', ')}. ${isValueVariable(existing) ? 'Change their SQL first' : 'Point them to a connection first'} (update_board_widget).`);
				await saveAndShow(run, { ...inputOf(board), variables: board.variables.filter(v => v.id !== existing.id) });
				return { content: `Removed the variable "${varName}".` };
			}
			if (!existing && board.variables.length >= BOARD_VARIABLES_MAX) throw new BoardToolFailure(`At most ${BOARD_VARIABLES_MAX} variables.`);
			const variable = variableFrom(run, input, existing);
			if (existing && isValueVariable(existing) !== isValueVariable(variable) && board.widgets.some(w => w.source.variableId === existing.id || widgetUses(run, board, w, existing)))
				throw new BoardToolFailure(`Widgets use "${varName}" as a ${existing.type} variable. Remove that use first, or pick another name.`);
			const variables = existing ? board.variables.map(v => (v.id === existing.id ? variable : v)) : [...board.variables, variable];
			const taken = variables.flatMap(v => (v.type === 'dateRange' ? [v.name, ...paramNamesOf(v)] : [v.name])).map(n => n.toLowerCase());
			if (new Set(taken).size !== taken.length) throw new BoardToolFailure('Variable names must be unique (a dateRange "x" also takes x_from and x_to).');
			// A new or changed value starts from its default.
			const values = { ...(board.values ?? {}) };
			delete values[variable.id];
			const next = { ...inputOf(board), variables, values };
			// Widgets that use the variable must still run with it (a changed type or default can break them).
			if (isValueVariable(variable)) {
				const problems: string[] = [];
				for (const w of board.widgets.filter(x => widgetUses(run, next, x, variable))) await verify(run, next, w).catch((err: Error) => void problems.push(err.message));
				if (problems.length) throw new BoardToolFailure(`Not saved. ${problems.join('\n')}`);
			}
			await saveAndShow(run, next);
			if (isValueVariable(variable)) {
				const use = paramNamesOf(variable)
					.map(n => `:${n}`)
					.join(' and ');
				return {
					content: `${existing ? 'Replaced' : 'Created'} the ${variable.type} variable "${variable.name}"${variable.choices ? ` (choices ${variable.choices.join(', ')})` : ''}. Use it in widget SQL as ${use}. It is bound as a parameter: no quotes around it.`,
				};
			}
			const options = variable.options.map(o => `${o.label} → ${run.connections().find(c => c.id === o.connectionId)?.name}`).join(', ');
			return { content: `${existing ? 'Replaced' : 'Created'} the variable "${variable.name}" (${options}). Bind widgets to it with variable: "${variable.name}".`, step: { count: variable.options.length } };
		}
	}
}
