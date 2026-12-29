import type { Connection, EnvironmentDef, QueryResult } from './ipc';
import type { CopilotBoardContext } from './copilot';
import type { PlatformId } from './platforms';
import { paramNames, type ParamValue, type QueryParams } from './sqlParams';
import type { TimeRange, TsLanguage } from './timeseries';

/**
 * Boards: what the UI calls "Views" — a page of charts, numbers and tables, each widget fed by a
 * read-only query. Not a database view and not a virtual view (a saved query of one connection).
 *
 * A board belongs to no connection: every widget names its own data source, either a connection or a
 * connection variable of the board (`env` with the options Prod, Staging, Dev, each one connection).
 * Switching the variable reloads every widget bound to it. Everything here is pure, so main (saving,
 * the copilot's checks) and the window (drawing) share one model.
 */

export const CHART_KINDS = ['kpi', 'line', 'area', 'bar', 'stackedBar', 'table'] as const;
export type ChartKind = (typeof CHART_KINDS)[number];

export const AGGREGATES = ['sum', 'count', 'avg', 'min', 'max'] as const;
export type Aggregate = (typeof AGGREGATES)[number];

export const NUMBER_STYLES = ['number', 'currency', 'percent'] as const;
export type NumberStyle = (typeof NUMBER_STYLES)[number];

export const WIDGET_HEIGHTS = ['sm', 'md', 'lg'] as const;
export type WidgetHeight = (typeof WIDGET_HEIGHTS)[number];

export const SOURCE_KINDS = ['sql', 'view', 'table'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** Grid columns of a board; a widget spans 1 to 4 of them. */
export const BOARD_COLUMNS = 4;
/** Rows a widget reads at most; more are cut off and the widget says so. */
export const WIDGET_ROWS_MAX = 5000;
/** A widget's query that has not answered by then is reported as timed out. */
export const WIDGET_TIMEOUT_MS = 60_000;
export const BOARD_WIDGETS_MAX = 40;
export const BOARD_VARIABLES_MAX = 10;
export const VARIABLE_OPTIONS_MAX = 20;
export const BOARD_NAME_MAX = 100;
export const WIDGET_TITLE_MAX = 120;
/** Series drawn at most; the rest is folded into "Other". */
export const SERIES_MAX = 8;
/** Auto-refresh choices in seconds (0: off). */
export const REFRESH_CHOICES = [0, 30, 60, 300, 900, 3600] as const;
/** Variable names are identifiers: what the copilot and the UI refer to. */
export const VARIABLE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

export interface WidgetSource {
	/** A fixed connection … */
	connectionId?: string;
	/** … or a connection variable of the board (its id). Exactly one of the two is set. */
	variableId?: string;
	kind: SourceKind;
	/** `sql`: one read-only statement. */
	sql?: string;
	/** `sql`: default schema for unqualified names; `table`: the table's schema. */
	schema?: string;
	/** `table`: all rows of a table or database view (up to the row cap). */
	table?: string;
	/** `view`: a virtual view's statement, run on the source's connection. */
	viewId?: string;
	/** Time series (InfluxDB, Prometheus): the query language (unset: what the text reads like). `schema` is the bucket or database. */
	language?: TsLanguage;
	/** Time series: the range the query covers, relative to each run (unset: the last hour). */
	range?: TimeRange;
}

export interface WidgetMapping {
	/** Category or time column (line, area, bar, stacked bar). */
	x?: string;
	/** Numeric columns, one series each; with `series` only the first is used. */
	y?: string[];
	/** Column whose values become the series (long format). */
	series?: string;
	/** KPI: the number. */
	value?: string;
	/** KPI: a number to compare with (e.g. last period), shown as a change. */
	compare?: string;
	/** Table: the columns shown, in this order (empty: all). */
	columns?: string[];
	/** How rows with the same x (and series) are combined; KPI without it: the first row. */
	aggregate?: Aggregate;
}

export interface NumberFormat {
	style: NumberStyle;
	/** Fixed decimals; unset: as many as needed, at most 2. */
	decimals?: number;
	/** ISO 4217 code for `currency`, e.g. EUR. */
	currency?: string;
}

export interface BoardWidget {
	id: string;
	title: string;
	source: WidgetSource;
	chart: ChartKind;
	mapping: WidgetMapping;
	format?: NumberFormat;
	/** Columns spanned, 1–4. */
	width: number;
	height: WidgetHeight;
}

export interface VariableOption {
	id: string;
	label: string;
	connectionId: string;
}

/** Value variables: entered in the toolbar, referenced as `:name` in a widget's SQL and bound as a parameter. */
export const VALUE_VARIABLE_TYPES = ['text', 'number', 'date', 'dateRange', 'select'] as const;
export type ValueVariableType = (typeof VALUE_VARIABLE_TYPES)[number];
export const VARIABLE_TYPES = ['connection', ...VALUE_VARIABLE_TYPES] as const;
export type VariableType = (typeof VARIABLE_TYPES)[number];
export const VARIABLE_CHOICES_MAX = 50;
export const VARIABLE_VALUE_MAX = 500;

/**
 * A variable of the board, shown in its toolbar. `connection`: picked from options, each one connection,
 * resolved by every widget bound to it. The others hold a value that widgets use as `:name` (a date
 * range as `:name_from` and `:name_to`).
 */
export interface BoardVariable {
	id: string;
	name: string;
	/** Shown in the toolbar; empty: the name. */
	label?: string;
	type: VariableType;
	/** `connection`: the options; empty for value variables. */
	options: VariableOption[];
	/** `select`: the values to pick from. */
	choices?: string[];
	/** Value variables: the value until another one is entered; a date range as `from/to` (either may be empty). */
	defaultValue?: string;
}

export interface Board {
	id: string;
	name: string;
	widgets: BoardWidget[];
	variables: BoardVariable[];
	/** Chosen option per variable id (remembered per board). */
	selection: Record<string, string>;
	/** Current value per value variable id (remembered per board); unset: its default. */
	values?: Record<string, string>;
	/** Seconds between automatic refreshes; 0: off. */
	refreshSeconds: number;
	/** A connection category (same list as the connections'); unknown ids count as none. */
	categoryId?: string;
	updatedAt: string;
}

export type BoardInput = Omit<Board, 'id' | 'updatedAt'> & { id?: string };

// ---- sources ----

/** The option a variable stands for now: the chosen one, else the first. */
export function selectedOption(board: Pick<Board, 'variables' | 'selection'>, variableId: string): VariableOption | undefined {
	const variable = board.variables.find(v => v.id === variableId);
	if (!variable) return undefined;
	return variable.options.find(o => o.id === board.selection[variableId]) ?? variable.options[0];
}

export type ResolvedConnection = { ok: true; connectionId: string; variable?: BoardVariable; option?: VariableOption } | { ok: false; reason: 'noVariable' | 'noOption' | 'noConnection'; variable?: BoardVariable };

/** Which connection a widget reads from right now. */
export function resolveConnection(board: Pick<Board, 'variables' | 'selection'>, source: WidgetSource): ResolvedConnection {
	if (source.variableId) {
		const variable = board.variables.find(v => v.id === source.variableId);
		if (!variable) return { ok: false, reason: 'noVariable' };
		const option = selectedOption(board, variable.id);
		if (!option) return { ok: false, reason: 'noOption', variable };
		return { ok: true, connectionId: option.connectionId, variable, option };
	}
	if (source.connectionId) return { ok: true, connectionId: source.connectionId };
	return { ok: false, reason: 'noConnection' };
}

/** Ids of the widgets that read through `variableId`. */
export const widgetsBoundTo = (board: Board, variableId: string): string[] => board.widgets.filter(w => w.source.variableId === variableId).map(w => w.id);

/** What is wrong with a source as written (before anything runs); null when it is complete. */
export function sourceProblem(source: WidgetSource): string | null {
	if (!!source.connectionId === !!source.variableId) return 'A source needs either a connection or a connection variable.';
	if (source.kind === 'sql' && !source.sql?.trim()) return 'The SQL statement is empty.';
	if (source.kind === 'table' && (!source.table?.trim() || source.schema === undefined)) return 'A table source needs schema and table.';
	if (source.kind === 'view' && !source.viewId) return 'A virtual view source needs the virtual view.';
	return null;
}

// ---- values ----

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
const TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

export function parseNumber(value: string | null | undefined): number | null {
	if (value === null || value === undefined) return null;
	const text = value.trim();
	if (!NUMBER.test(text)) return null;
	const n = Number(text);
	return Number.isFinite(n) ? n : null;
}

/** Dates and timestamps as databases print them (ISO, or with a space); epoch milliseconds or null. */
export function parseTime(value: string | null | undefined): number | null {
	if (!value) return null;
	const m = TIME.exec(value.trim());
	if (!m) return null;
	const [, y, mo, d, h = '0', mi = '0', s = '0', frac = '', zone] = m;
	const ms = frac ? Math.round(Number(frac) * 1000) : 0;
	let time = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), ms);
	if (zone && zone.toUpperCase() !== 'Z') {
		const sign = zone[0] === '-' ? -1 : 1;
		const digits = zone.slice(1).replace(':', '');
		time -= sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || 0)) * 60_000;
	} else if (!zone) {
		// No zone given (a date, a timestamp without time zone): the wall-clock time is meant, shown as written.
		time += new Date(time).getTimezoneOffset() * 60_000;
	}
	return Number.isFinite(time) ? time : null;
}

export type ColumnKind = 'number' | 'time' | 'text' | 'empty';

/** What a result's columns hold, judged by their non-null values (a sample of the first rows). */
export function columnKinds(result: Pick<QueryResult, 'columns' | 'rows'>): ColumnKind[] {
	return result.columns.map((_c, i) => {
		let seen = 0;
		let numbers = 0;
		let times = 0;
		for (const row of result.rows) {
			const v = row[i];
			if (v === null || v === undefined || v === '') continue;
			seen++;
			if (parseNumber(v) !== null) numbers++;
			else if (parseTime(v) !== null) times++;
			if (seen >= 300) break;
		}
		if (!seen) return 'empty';
		if (numbers === seen) return 'number';
		if (times === seen) return 'time';
		return 'text';
	});
}

// ---- mapping ----

export type MappingField = 'x' | 'y' | 'series' | 'value' | 'compare' | 'columns';
export interface MappingIssue {
	code: 'required' | 'missingColumn' | 'notNumeric';
	field: MappingField;
	column?: string;
}

/** Fields a chart needs and which of them must be numeric. */
export function needsOf(chart: ChartKind): { required: MappingField[]; numeric: MappingField[] } {
	switch (chart) {
		case 'kpi':
			return { required: ['value'], numeric: ['value', 'compare'] };
		case 'table':
			return { required: [], numeric: [] };
		default:
			return { required: ['x', 'y'], numeric: ['y'] };
	}
}

/** Mapping problems against an actual result: columns that are missing, or not numbers where numbers are drawn. */
export function checkMapping(chart: ChartKind, mapping: WidgetMapping, result: Pick<QueryResult, 'columns' | 'rows'>): MappingIssue[] {
	const issues: MappingIssue[] = [];
	const kinds = columnKinds(result);
	const kindOf = (column: string): ColumnKind | undefined => {
		const i = result.columns.indexOf(column);
		return i < 0 ? undefined : kinds[i];
	};
	const { required, numeric } = needsOf(chart);
	const countOnly = mapping.aggregate === 'count';
	const has = (field: MappingField): boolean => (field === 'y' || field === 'columns' ? !!mapping[field]?.length : !!mapping[field as 'x']);
	for (const field of required) if (!has(field) && !((field === 'y' || field === 'value') && countOnly)) issues.push({ code: 'required', field });
	const fields: MappingField[] = chart === 'kpi' ? ['value', 'compare'] : chart === 'table' ? ['columns'] : ['x', 'y', 'series'];
	for (const field of fields) {
		const columns = field === 'y' || field === 'columns' ? (mapping[field] ?? []) : mapping[field as 'x'] ? [mapping[field as 'x']!] : [];
		for (const column of columns) {
			const kind = kindOf(column);
			if (kind === undefined) issues.push({ code: 'missingColumn', field, column });
			else if (numeric.includes(field) && !((field === 'y' || field === 'value') && countOnly) && kind !== 'number' && kind !== 'empty') issues.push({ code: 'notNumeric', field, column });
		}
	}
	return issues;
}

/** An issue in plain English, for the copilot (the window translates the codes itself). */
export function describeIssue(issue: MappingIssue, result: Pick<QueryResult, 'columns' | 'rows'>): string {
	const kinds = columnKinds(result);
	const available = result.columns.map((c, i) => `${c} (${kinds[i]})`).join(', ');
	switch (issue.code) {
		case 'required':
			return `"${issue.field}" must be set. Columns: ${available}.`;
		case 'missingColumn':
			return `"${issue.field}" names the column "${issue.column}", which the result does not have. Columns: ${available}.`;
		case 'notNumeric':
			return `"${issue.field}" must be a numeric column, but "${issue.column}" holds ${kinds[result.columns.indexOf(issue.column!)]} values. Cast it in SQL or pick another column.`;
	}
}

/** A sensible first mapping for a chart from the result's columns (used when none is given). */
export function defaultMapping(chart: ChartKind, result: Pick<QueryResult, 'columns' | 'rows'>): WidgetMapping {
	const kinds = columnKinds(result);
	const cols = result.columns;
	const numbers = cols.filter((_c, i) => kinds[i] === 'number');
	const times = cols.filter((_c, i) => kinds[i] === 'time');
	const texts = cols.filter((_c, i) => kinds[i] === 'text');
	switch (chart) {
		case 'kpi':
			return { value: numbers[0] };
		case 'table':
			return {};
		case 'line':
		case 'area': {
			const x = times[0] ?? texts[0] ?? cols[0];
			const ys = numbers.filter(c => c !== x);
			const series = texts.find(c => c !== x);
			return series && ys.length ? { x, y: [ys[0]], series } : { x, y: ys.slice(0, SERIES_MAX) };
		}
		case 'bar':
		case 'stackedBar': {
			const x = (chart === 'bar' ? (texts[0] ?? times[0]) : (times[0] ?? texts[0])) ?? cols[0];
			const ys = numbers.filter(c => c !== x);
			const series = texts.find(c => c !== x);
			if (series && ys.length) return { x, y: [ys[0]], series };
			return { x, y: chart === 'bar' ? ys.slice(0, 1) : ys.slice(0, SERIES_MAX) };
		}
	}
}

// ---- chart data ----

export interface KpiData {
	kind: 'kpi';
	value: number | null;
	compare: number | null;
}

export interface SeriesData {
	kind: 'series';
	/** Time: positions follow the time; category: one slot per label, in the query's order. */
	xKind: 'time' | 'category';
	labels: string[];
	/** Epoch ms per label (time axis). */
	times: number[];
	series: { key: string; name: string; values: (number | null)[] }[];
	/** Series folded into "Other" (sum, count) or left out (avg, min, max). */
	folded: number;
}

export interface TableData {
	kind: 'table';
	columns: string[];
	rows: (string | null)[][];
}

export type ChartData = KpiData | SeriesData | TableData;

interface Acc {
	sum: number;
	n: number;
	rows: number;
	min: number;
	max: number;
}
const newAcc = (): Acc => ({ sum: 0, n: 0, rows: 0, min: Infinity, max: -Infinity });
function add(acc: Acc, value: number | null): void {
	acc.rows++;
	if (value === null) return;
	acc.sum += value;
	acc.n++;
	acc.min = Math.min(acc.min, value);
	acc.max = Math.max(acc.max, value);
}
function finish(acc: Acc | undefined, aggregate: Aggregate): number | null {
	if (!acc) return null;
	switch (aggregate) {
		case 'count':
			return acc.rows;
		case 'sum':
			return acc.n ? acc.sum : null;
		case 'avg':
			return acc.n ? acc.sum / acc.n : null;
		case 'min':
			return acc.n ? acc.min : null;
		case 'max':
			return acc.n ? acc.max : null;
	}
}

export const OTHER_KEY = '\u0000other';
export const NULL_LABEL = '∅';

/** Turns a result into what a chart draws, following the mapping. Assumes `checkMapping` found nothing. */
export function buildChart(chart: ChartKind, mapping: WidgetMapping, result: Pick<QueryResult, 'columns' | 'rows'>): ChartData {
	const index = (column: string | undefined): number => (column ? result.columns.indexOf(column) : -1);
	if (chart === 'table') {
		const wanted = (mapping.columns ?? []).map(index).filter(i => i >= 0);
		const picks = wanted.length ? wanted : result.columns.map((_c, i) => i);
		return { kind: 'table', columns: picks.map(i => result.columns[i]), rows: result.rows.map(r => picks.map(i => r[i] ?? null)) };
	}
	if (chart === 'kpi') {
		const pick = (column: string | undefined): number | null => {
			const i = index(column);
			// Counting rows needs no column.
			if (i < 0) return mapping.aggregate === 'count' && column === mapping.value ? result.rows.length : null;
			if (!mapping.aggregate) return parseNumber(result.rows[0]?.[i]);
			const acc = newAcc();
			for (const row of result.rows) add(acc, parseNumber(row[i]));
			return finish(acc, mapping.aggregate);
		};
		return { kind: 'kpi', value: pick(mapping.value), compare: pick(mapping.compare) };
	}

	const aggregate = mapping.aggregate ?? 'sum';
	const xi = index(mapping.x);
	const kinds = columnKinds(result);
	const xKind: SeriesData['xKind'] = xi >= 0 && kinds[xi] === 'time' ? 'time' : 'category';
	const si = index(mapping.series);
	const ys = (mapping.y ?? []).map(c => ({ column: c, i: index(c) })).filter(y => y.i >= 0);
	const yColumns = si >= 0 ? ys.slice(0, 1) : ys;
	// Counting needs no value column; without one the series is called after the aggregate.
	const countOnly = aggregate === 'count' && !yColumns.length;

	const slots = new Map<string, { label: string; time: number; cells: Map<string, Acc> }>();
	const seriesOrder: string[] = [];
	const seenSeries = new Set<string>();
	const touch = (key: string): void => {
		if (!seenSeries.has(key)) {
			seenSeries.add(key);
			seriesOrder.push(key);
		}
	};
	for (const row of result.rows) {
		const raw = xi >= 0 ? row[xi] : null;
		const time = xKind === 'time' ? parseTime(raw) : 0;
		if (xKind === 'time' && time === null) continue;
		const key = raw ?? NULL_LABEL;
		let slot = slots.get(key);
		if (!slot) {
			slot = { label: key, time: time ?? 0, cells: new Map() };
			slots.set(key, slot);
		}
		const cell = (seriesKey: string): Acc => {
			touch(seriesKey);
			let acc = slot!.cells.get(seriesKey);
			if (!acc) slot!.cells.set(seriesKey, (acc = newAcc()));
			return acc;
		};
		if (si >= 0) add(cell(row[si] ?? NULL_LABEL), yColumns[0] ? parseNumber(row[yColumns[0].i]) : 1);
		else if (countOnly) add(cell('count'), 1);
		else for (const y of yColumns) add(cell(y.column), parseNumber(row[y.i]));
	}
	let ordered = [...slots.values()];
	if (xKind === 'time') ordered = ordered.sort((a, b) => a.time - b.time);

	let keys = seriesOrder;
	let folded = 0;
	const values = (key: string): (number | null)[] => ordered.map(s => finish(s.cells.get(key), aggregate));
	let other: (number | null)[] | null = null;
	if (keys.length > SERIES_MAX) {
		const total = (key: string): number => values(key).reduce<number>((sum, v) => sum + Math.abs(v ?? 0), 0);
		const ranked = [...keys].sort((a, b) => total(b) - total(a));
		const kept = new Set(ranked.slice(0, SERIES_MAX - 1));
		const rest = keys.filter(k => !kept.has(k));
		folded = rest.length;
		if (aggregate === 'sum' || aggregate === 'count') {
			other = ordered.map(s => {
				let sum: number | null = null;
				for (const k of rest) {
					const v = finish(s.cells.get(k), aggregate);
					if (v !== null) sum = (sum ?? 0) + v;
				}
				return sum;
			});
		}
		keys = keys.filter(k => kept.has(k));
	}
	const series = keys.map(key => ({ key, name: key, values: values(key) }));
	if (other) series.push({ key: OTHER_KEY, name: OTHER_KEY, values: other });
	return { kind: 'series', xKind, labels: ordered.map(s => s.label), times: ordered.map(s => s.time), series, folded };
}

// ---- numbers ----

/** Decimals a value needs when none are fixed: none for whole numbers, else up to 2. */
const autoDecimals = (value: number): number => (Number.isInteger(value) ? 0 : Math.abs(value) >= 100 ? 1 : 2);

/**
 * A number as the board shows it. `compact`: 12.9K / €4.2M from 10,000 up (axis ticks, stat tiles);
 * percent expects a ratio (0.25 → 25 %).
 */
export function formatNumber(value: number | null, format: NumberFormat | undefined, locale: string, compact: boolean = false): string {
	if (value === null || !Number.isFinite(value)) return '–';
	const style = format?.style ?? 'number';
	const fixed = format?.decimals;
	const shown = style === 'percent' ? value * 100 : value;
	const decimals = fixed ?? (compact && Math.abs(shown) >= 10_000 ? 1 : autoDecimals(shown));
	const options: Intl.NumberFormatOptions = {
		maximumFractionDigits: Math.min(10, Math.max(0, decimals)),
		minimumFractionDigits: fixed !== undefined ? Math.min(10, Math.max(0, fixed)) : 0,
		...(compact && Math.abs(shown) >= 10_000 ? { notation: 'compact' } : {}),
	};
	try {
		if (style === 'currency') return new Intl.NumberFormat(locale, { ...options, style: 'currency', currency: format?.currency || 'EUR' }).format(value);
		if (style === 'percent') return new Intl.NumberFormat(locale, { ...options, style: 'percent' }).format(value);
		return new Intl.NumberFormat(locale, options).format(value);
	} catch {
		return String(value);
	}
}

/** Round axis ticks from 0 (or below, for negative values) to the largest value. */
export function niceTicks(min: number, max: number, count: number = 4): number[] {
	const lo = Math.min(0, min);
	const hi = Math.max(0, max);
	if (lo === hi) return [0, 1];
	const raw = (hi - lo) / count;
	const power = 10 ** Math.floor(Math.log10(raw));
	const step = [1, 2, 2.5, 5, 10].map(f => f * power).find(s => s >= raw) ?? raw;
	const start = Math.floor(lo / step) * step;
	const ticks: number[] = [];
	for (let v = start; v <= hi + step * 0.5; v += step) ticks.push(Number(v.toPrecision(12)));
	if (ticks[ticks.length - 1] < hi) ticks.push(Number((ticks[ticks.length - 1] + step).toPrecision(12)));
	return ticks;
}

// ---- variables ----

export const isValueVariable = (v: Pick<BoardVariable, 'type'>): boolean => v.type !== 'connection';

/** The value a value variable stands for now: the entered one, else its default (a select: its first choice). */
export function variableValue(board: Pick<Board, 'values'>, variable: BoardVariable): string {
	const value = board.values?.[variable.id] ?? variable.defaultValue ?? '';
	if (variable.type === 'select' && !(variable.choices ?? []).includes(value)) return variable.choices?.[0] ?? '';
	return value;
}

/** The parameter names a variable gives the SQL: `name`, a date range `name_from` and `name_to`. */
export const paramNamesOf = (variable: Pick<BoardVariable, 'name' | 'type'>): string[] => (variable.type === 'connection' ? [] : variable.type === 'dateRange' ? [`${variable.name}_from`, `${variable.name}_to`] : [variable.name]);

/** A date range value `from/to` as its two ends ('' where open). */
export const rangeParts = (value: string): [string, string] => {
	const [from = '', to = ''] = value.split('/');
	return [from.trim(), to.trim()];
};

/** The board's value variables as query parameters; an empty number or date is NULL. */
export function boardParams(board: Pick<Board, 'variables' | 'values'>): QueryParams {
	const out: QueryParams = {};
	const numeric = /^[-+]?(\d+\.?\d*|\.\d+)$/;
	for (const v of board.variables) {
		const value = variableValue(board, v).trim();
		const date = (text: string): ParamValue => (text ? { type: 'datetime', value: text } : { type: 'null', value: '' });
		if (v.type === 'text') out[v.name] = { type: 'text', value };
		else if (v.type === 'number') out[v.name] = value ? { type: 'number', value } : { type: 'null', value: '' };
		else if (v.type === 'date') out[v.name] = date(value);
		else if (v.type === 'dateRange') {
			const [from, to] = rangeParts(value);
			out[`${v.name}_from`] = date(from);
			out[`${v.name}_to`] = date(to);
		} else if (v.type === 'select') out[v.name] = (v.choices ?? []).length && (v.choices ?? []).every(c => numeric.test(c.trim())) && value ? { type: 'number', value } : { type: 'text', value };
	}
	return out;
}

/** Why a variable's value does not fit its type (as entered in the toolbar or by the copilot); null when it fits. */
export function variableValueProblem(variable: Pick<BoardVariable, 'type' | 'choices'>, value: string): string | null {
	const v = value.trim();
	const isDate = (text: string): boolean => !text || /^\d{4}-\d{2}-\d{2}$/.test(text);
	if (variable.type === 'number' && v && !/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(v)) return 'not a number';
	if (variable.type === 'date' && !isDate(v)) return 'not a date (YYYY-MM-DD)';
	if (variable.type === 'dateRange' && !rangeParts(v).every(isDate)) return 'not a date range (YYYY-MM-DD/YYYY-MM-DD)';
	if (variable.type === 'select' && v && !(variable.choices ?? []).includes(v)) return 'not one of the choices';
	return null;
}

/** Names of the board's value variables a statement uses (`:name`); unknown ones are left to the binding's error. */
export function variablesUsedBy(board: Pick<Board, 'variables'>, sql: string, engine: PlatformId): BoardVariable[] {
	const used = new Set(paramNames(sql, engine));
	return board.variables.filter(v => paramNamesOf(v).some(n => used.has(n)));
}

/**
 * Options for a connection variable, suggested from the environments: connections of the same
 * platform as `reference` that carry an environment, one option each, in the environments' order.
 * Without at least two of those, every connection of that platform.
 */
export function suggestOptions(reference: Connection, connections: Connection[], environments: EnvironmentDef[], environmentName: (e: EnvironmentDef) => string): { label: string; connectionId: string }[] {
	const same = connections.filter(c => c.engine === reference.engine);
	const order = new Map(environments.map((e, i) => [e.id, i]));
	const withEnv = same.filter(c => c.environment && order.has(c.environment)).sort((a, b) => order.get(a.environment!)! - order.get(b.environment!)!);
	if (withEnv.length >= 2) {
		const envOf = (c: Connection): EnvironmentDef => environments.find(e => e.id === c.environment)!;
		const counts = new Map<string, number>();
		for (const c of withEnv) counts.set(c.environment!, (counts.get(c.environment!) ?? 0) + 1);
		return withEnv.map(c => ({ label: counts.get(c.environment!)! > 1 ? `${environmentName(envOf(c))} · ${c.name}` : environmentName(envOf(c)), connectionId: c.id }));
	}
	return same.map(c => ({ label: c.name, connectionId: c.id }));
}

/** A copy of a widget under a new id (duplicating, and copying boards). */
/** A deep copy of board data (plain JSON). Unlike structuredClone it also takes Vue's reactive proxies. */
export const plainCopy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export const copyWidget = (widget: BoardWidget, id: string): BoardWidget => ({ ...plainCopy(widget), id });

/** `connectionId` of a board's tab: boards belong to no connection (tabs are otherwise per connection). */
export const BOARD_TAB_SCOPE = '@views';

/** A View as the copilot sees it: widgets with their sources and the connections they resolve to right now. */
export function boardContext(board: Board, connections: Pick<Connection, 'id' | 'name' | 'engine' | 'readOnly' | 'environment'>[], views: { id: string; name: string }[]): CopilotBoardContext {
	const byId = new Map(connections.map(c => [c.id, c]));
	const used = new Map<string, (typeof connections)[number]>();
	const cap = (text: string | undefined): string => (text ? text.replace(/\s+/g, ' ').slice(0, 400) : '');
	const widgets = board.widgets.map(w => {
		const resolved = resolveConnection(board, w.source);
		const c = resolved.ok ? byId.get(resolved.connectionId) : undefined;
		if (c) used.set(c.id, c);
		const variable = w.source.variableId ? (board.variables.find(v => v.id === w.source.variableId)?.name ?? null) : null;
		const source =
			w.source.kind === 'sql'
				? `sql: ${cap(w.source.sql)}`
				: w.source.kind === 'table'
					? `table ${w.source.schema ? `${w.source.schema}.` : ''}${w.source.table ?? ''}`
					: `virtual view "${views.find(v => v.id === w.source.viewId)?.name ?? ''}"`;
		return { id: w.id, title: w.title.slice(0, 200), chart: w.chart, connection: c?.name ?? null, variable, source };
	});
	// Every connection a variable can switch to belongs to the View as well.
	for (const v of board.variables)
		for (const o of v.options) {
			const c = byId.get(o.connectionId);
			if (c && !used.has(c.id)) used.set(c.id, c);
		}
	return {
		id: board.id,
		name: board.name,
		connections: [...used.values()].map(c => ({ id: c.id, name: c.name, engine: c.engine, readOnly: !!c.readOnly, ...(c.environment ? { environment: c.environment } : {}) })),
		variables: board.variables.map(v =>
			isValueVariable(v)
				? { name: v.name, type: v.type, current: variableValue(board, v) || null, options: v.choices ?? [], params: paramNamesOf(v).map(n => `:${n}`) }
				: { name: v.name, current: v.options.find(o => o.id === board.selection[v.id])?.label ?? null, options: v.options.map(o => o.label) },
		),
		widgets,
	};
}
