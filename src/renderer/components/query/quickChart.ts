import { reactive } from 'vue';
import type { QueryResult } from '../../../shared/ipc';
import {
	BOARD_VARIABLES_MAX,
	SERIES_MAX,
	VARIABLE_NAME_PATTERN,
	VARIABLE_VALUE_MAX,
	checkMapping,
	columnKinds,
	defaultMapping,
	paramNamesOf,
	type Board,
	type BoardVariable,
	type ChartKind,
	type SeriesData,
	type WidgetMapping,
} from '../../../shared/boards';
import { isSqlPlatform, type PlatformId } from '../../../shared/platforms';
import { isDateOnly, paramNames, type QueryParams } from '../../../shared/sqlParams';
import { isReadStatement, splitStatements } from '../../../shared/sqlStatements';

/**
 * Quick chart of a console's result: the Views' charts and mapping (shared/boards) on the rows that are
 * loaded, kept per console in memory, and what "Add to View" makes of it (the widget's variables).
 */

export const QUICK_CHARTS = ['line', 'area', 'bar', 'stackedBar'] as const satisfies readonly ChartKind[];
export type QuickChartKind = (typeof QUICK_CHARTS)[number];

/** Points drawn at most: lines stay readable far longer than bars. */
export const POINTS_MAX: Record<QuickChartKind, number> = { line: 2000, area: 2000, bar: 100, stackedBar: 300 };

/** How a console shows its result: the grid, the chart, and for graph results (Neo4j) the graph and JSON. */
export type ResultView = 'table' | 'chart' | 'graph' | 'json' | 'logs';

export interface QuickChartState {
	view: ResultView;
	chart: QuickChartKind;
	mapping: WidgetMapping;
	/** The columns the mapping was made for. */
	columns: string[];
}

/** Per console (or file), for this window's lifetime. */
const states = reactive(new Map<string, QuickChartState>());

/** A chart that suits the columns: a time column draws a line, categories draw bars. */
export function suggestChart(result: Pick<QueryResult, 'columns' | 'rows'>): QuickChartKind {
	const kinds = columnKinds(result);
	if (kinds.includes('time')) return 'line';
	if (kinds.includes('text')) return 'bar';
	return 'line';
}

/** The mapping the widget editor would pick, with Y capped to what a widget may hold. */
export function suggestMapping(chart: QuickChartKind, result: Pick<QueryResult, 'columns' | 'rows'>): WidgetMapping {
	const mapping = defaultMapping(chart, result);
	// Keys (`id`, `customer_id`) are numbers but rarely what is meant: other numeric columns come first.
	const key = (c: string): boolean => /^id$|_id$|^id_/i.test(c);
	if (mapping.y?.some(key)) {
		const kinds = columnKinds(result);
		const measures = result.columns.filter((c, i) => kinds[i] === 'number' && !key(c) && c !== mapping.x);
		if (measures.length) mapping.y = mapping.series ? [measures[0]] : [...mapping.y.filter(c => !key(c)), ...measures.filter(c => !mapping.y!.includes(c))].slice(0, chart === 'bar' ? 1 : SERIES_MAX);
	}
	if (mapping.y) mapping.y = mapping.y.slice(0, SERIES_MAX);
	return mapping;
}

/**
 * The state for a new result: kept while the columns overlap (fields that are gone are dropped, and a
 * mapping that no longer fits is suggested again), started over when they changed completely.
 */
export function reconcile(state: QuickChartState | undefined, result: Pick<QueryResult, 'columns' | 'rows'>): QuickChartState {
	const columns = [...result.columns];
	if (!state || !state.columns.some(c => columns.includes(c))) {
		const chart = suggestChart(result);
		return { view: state?.view ?? 'table', chart, mapping: suggestMapping(chart, result), columns };
	}
	if (state.columns.length === columns.length && state.columns.every((c, i) => c === columns[i])) return state;
	const has = (c: string | undefined): c is string => !!c && columns.includes(c);
	const mapping: WidgetMapping = {
		...(has(state.mapping.x) ? { x: state.mapping.x } : {}),
		...(state.mapping.y?.some(has) ? { y: state.mapping.y.filter(has) } : {}),
		...(has(state.mapping.series) ? { series: state.mapping.series } : {}),
		...(state.mapping.aggregate ? { aggregate: state.mapping.aggregate } : {}),
	};
	const fits = result.rows.length === 0 || checkMapping(state.chart, mapping, result).length === 0;
	return { ...state, mapping: fits ? mapping : { ...suggestMapping(state.chart, result), ...(mapping.aggregate ? { aggregate: mapping.aggregate } : {}) }, columns };
}

/** The console's chart state, brought up to date with its current result. */
export function chartStateFor(docId: string, result: Pick<QueryResult, 'columns' | 'rows'>): QuickChartState {
	const before = states.get(docId);
	const next = reconcile(before, result);
	if (next !== before) states.set(docId, next);
	return states.get(docId)!;
}

export const chartState = (docId: string): QuickChartState | undefined => states.get(docId);

export const chartView = (docId: string): ResultView => states.get(docId)?.view ?? 'table';

export function setChartView(docId: string, view: ResultView, result: Pick<QueryResult, 'columns' | 'rows'>): void {
	chartStateFor(docId, result).view = view;
	if (view === 'table') tablePicked.add(docId);
	else tablePicked.delete(docId);
}

/** Consoles whose table was picked by hand (log results open in the log view otherwise). */
const tablePicked = reactive(new Set<string>());

/** How a result is shown: Loki's log lines in the log view unless the table or chart was picked. */
export function viewOf(docId: string, result: Pick<QueryResult, 'logs'>): ResultView {
	const view = chartView(docId);
	if (result.logs) return view === 'chart' || (view === 'table' && tablePicked.has(docId)) ? view : 'logs';
	return view === 'logs' ? 'table' : view;
}

export function updateChart(docId: string, change: (state: QuickChartState) => void): void {
	const state = states.get(docId);
	if (state) change(state);
}

/** The first `max` points of a series chart, and how many there were. */
export function capPoints(data: SeriesData, max: number): { data: SeriesData; total: number } {
	const total = data.labels.length;
	if (total <= max) return { data, total };
	return {
		data: { ...data, labels: data.labels.slice(0, max), times: data.times.slice(0, max), series: data.series.map(s => ({ ...s, values: s.values.slice(0, max) })) },
		total,
	};
}

// ---- "Add to View" ----

export type WidgetSqlProblem = 'platform' | 'empty' | 'several' | 'writes';

/** Why a console's statement cannot feed a widget (Views run one statement that reads); main checks again on save. */
export function widgetSqlProblem(sql: string, engine: PlatformId): WidgetSqlProblem | null {
	if (!isSqlPlatform(engine)) return 'platform';
	const statements = splitStatements(sql, engine);
	if (!statements.length) return 'empty';
	if (statements.length > 1) return 'several';
	return isReadStatement(statements[0].text, engine) ? null : 'writes';
}

export interface VariablePlan {
	/** Variables the board gets, with the console's values as defaults. */
	created: BoardVariable[];
	/** Parameters the board already has a variable for. */
	existing: string[];
	/** Parameters that cannot become a variable (`$1`, names a variable may not have, a clash). */
	refused: { name: string; reason: 'positional' | 'name' | 'clash' | 'full' }[];
	/** Lists become text variables: they hold one value. */
	lists: string[];
}

/**
 * The value variables a widget with `sql` needs on `board`: those it has already, and new ones typed
 * after the console's values (a date-only value a date, `x_from` and `x_to` together a date range).
 */
export function planVariables(board: Pick<Board, 'variables'> | null, sql: string, engine: PlatformId, params: QueryParams | undefined, newId: () => string = () => crypto.randomUUID()): VariablePlan {
	const plan: VariablePlan = { created: [], existing: [], refused: [], lists: [] };
	const variables = board?.variables ?? [];
	const provided = new Map(variables.flatMap(v => paramNamesOf(v).map(n => [n, v] as const)));
	const taken = new Set(variables.flatMap(v => [v.name, ...paramNamesOf(v)]).map(n => n.toLowerCase()));
	const names = paramNames(sql, engine);
	const value = (name: string): string => {
		const p = params?.[name];
		return !p || p.type === 'null' ? '' : p.value.slice(0, VARIABLE_VALUE_MAX);
	};
	const handled = new Set<string>();
	const add = (variable: BoardVariable): boolean => {
		if (variables.length + plan.created.length >= BOARD_VARIABLES_MAX) return false;
		plan.created.push(variable);
		for (const n of [variable.name, ...paramNamesOf(variable)]) taken.add(n.toLowerCase());
		return true;
	};
	for (const name of names) {
		if (handled.has(name)) continue;
		handled.add(name);
		if (provided.has(name)) {
			plan.existing.push(name);
			continue;
		}
		if (name.startsWith('$')) {
			plan.refused.push({ name, reason: 'positional' });
			continue;
		}
		// :period_from with :period_to, both dates (or empty): one date range `period`.
		const range = /^(.+)_(from|to)$/.exec(name);
		if (range) {
			const base = range[1];
			const other = `${base}_${range[2] === 'from' ? 'to' : 'from'}`;
			const dates = [`${base}_from`, `${base}_to`].every(n => !value(n) || isDateOnly(value(n)));
			if (names.includes(other) && !provided.has(other) && dates && VARIABLE_NAME_PATTERN.test(base) && ![base, `${base}_from`, `${base}_to`].some(n => taken.has(n.toLowerCase()))) {
				handled.add(other);
				const [from, to] = [value(`${base}_from`), value(`${base}_to`)];
				if (!add({ id: newId(), name: base, type: 'dateRange', options: [], ...(from || to ? { defaultValue: `${from}/${to}` } : {}) })) plan.refused.push({ name, reason: 'full' }, { name: other, reason: 'full' });
				continue;
			}
		}
		if (!VARIABLE_NAME_PATTERN.test(name)) {
			plan.refused.push({ name, reason: 'name' });
			continue;
		}
		if (taken.has(name.toLowerCase())) {
			plan.refused.push({ name, reason: 'clash' });
			continue;
		}
		const p = params?.[name];
		const v = value(name);
		const type: BoardVariable['type'] = p?.type === 'number' ? 'number' : p?.type === 'datetime' && isDateOnly(v) ? 'date' : 'text';
		if (p?.type === 'list') plan.lists.push(name);
		if (!add({ id: newId(), name, type, options: [], ...(v ? { defaultValue: v } : {}) })) plan.refused.push({ name, reason: 'full' });
	}
	return plan;
}
