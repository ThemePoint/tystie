import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
	AGGREGATES,
	BOARD_NAME_MAX,
	BOARD_VARIABLES_MAX,
	BOARD_WIDGETS_MAX,
	BOARD_COLUMNS,
	CHART_KINDS,
	NUMBER_STYLES,
	SOURCE_KINDS,
	VARIABLE_CHOICES_MAX,
	VARIABLE_NAME_PATTERN,
	VARIABLE_OPTIONS_MAX,
	VARIABLE_TYPES,
	VARIABLE_VALUE_MAX,
	WIDGET_HEIGHTS,
	WIDGET_TITLE_MAX,
	SERIES_MAX,
	paramNamesOf,
	type Board,
} from '../../shared/boards';
import { TS_LANGUAGES } from '../../shared/timeseries';

/**
 * Boards ("Views" in the UI) as stored in the vault (`VaultData.boards`). Optional in older vaults
 * (defaults to none), so no format version change: nothing that was there is touched.
 */

const id = z.string().min(1).max(100);
const column = z.string().max(500);

const sourceSchema = z
	.object({
		connectionId: id.optional(),
		variableId: id.optional(),
		kind: z.enum(SOURCE_KINDS),
		sql: z.string().max(100_000).optional(),
		schema: z.string().max(500).optional(),
		table: z.string().max(500).optional(),
		viewId: id.optional(),
		language: z.enum(TS_LANGUAGES).optional(),
		range: z.object({ last: z.string().max(20).optional(), from: z.string().max(40).optional(), to: z.string().max(40).optional(), step: z.string().max(20).optional(), instant: z.boolean().optional() }).optional(),
	})
	.refine(s => !!s.connectionId !== !!s.variableId, 'A source needs either a connection or a variable');

const widgetSchema = z.object({
	id,
	title: z.string().trim().max(WIDGET_TITLE_MAX),
	source: sourceSchema,
	chart: z.enum(CHART_KINDS),
	mapping: z.object({
		x: column.optional(),
		y: z.array(column).max(SERIES_MAX).optional(),
		series: column.optional(),
		value: column.optional(),
		compare: column.optional(),
		columns: z.array(column).max(200).optional(),
		aggregate: z.enum(AGGREGATES).optional(),
	}),
	format: z
		.object({
			style: z.enum(NUMBER_STYLES),
			decimals: z.number().int().min(0).max(10).optional(),
			currency: z
				.string()
				.regex(/^[A-Z]{3}$/)
				.optional(),
		})
		.optional(),
	width: z.number().int().min(1).max(BOARD_COLUMNS),
	height: z.enum(WIDGET_HEIGHTS),
});

// Value variables (text, number, date, …) came later: older vaults only hold `connection` ones, which read as before.
const variableSchema = z
	.object({
		id,
		name: z.string().regex(VARIABLE_NAME_PATTERN),
		label: z.string().trim().max(60).optional(),
		type: z.enum(VARIABLE_TYPES),
		options: z
			.array(z.object({ id, label: z.string().trim().min(1).max(60), connectionId: id }))
			.max(VARIABLE_OPTIONS_MAX)
			.default([]),
		choices: z.array(z.string().max(VARIABLE_VALUE_MAX)).max(VARIABLE_CHOICES_MAX).optional(),
		defaultValue: z.string().max(VARIABLE_VALUE_MAX).optional(),
	})
	.refine(v => v.type === 'connection' || v.options.length === 0, 'Only connection variables have connection options');

export const boardSchema = z
	.object({
		id,
		name: z.string().trim().min(1).max(BOARD_NAME_MAX),
		widgets: z.array(widgetSchema).max(BOARD_WIDGETS_MAX),
		variables: z.array(variableSchema).max(BOARD_VARIABLES_MAX).default([]),
		selection: z.record(id, id).default({}),
		values: z.record(id, z.string().max(VARIABLE_VALUE_MAX)).optional(),
		refreshSeconds: z.number().int().min(0).max(86_400).default(0),
		categoryId: id.optional(),
		updatedAt: z.string().max(40),
	})
	.refine(b => new Set(b.variables.map(v => v.name.toLowerCase())).size === b.variables.length, 'Variable names must be unique')
	.refine(b => {
		// A date range `period` gives :period_from and :period_to, which no other variable may be called.
		const names = b.variables.flatMap(v => (v.type === 'dateRange' ? [v.name, ...paramNamesOf(v)] : [v.name])).map(n => n.toLowerCase());
		return new Set(names).size === names.length;
	}, 'Variable names must be unique') satisfies z.ZodType<Board, unknown>;

/** Drops duplicate widget, variable and option ids and selections of variables that are gone; keeps everything else as it is. */
export function normalizeBoard(board: Board): Board {
	// A repeated id gets a new one: nothing the user made is dropped.
	const unique = <T extends { id: string }>(items: T[]): T[] => {
		const seen = new Set<string>();
		return items.map(item => {
			const next = seen.has(item.id) ? { ...item, id: randomUUID() } : item;
			seen.add(next.id);
			return next;
		});
	};
	const variables = unique(board.variables).map(v => ({ ...v, options: unique(v.options) }));
	const selection = Object.fromEntries(Object.entries(board.selection).filter(([variableId, optionId]) => variables.some(v => v.id === variableId && v.options.some(o => o.id === optionId))));
	const values = Object.fromEntries(Object.entries(board.values ?? {}).filter(([variableId]) => variables.some(v => v.id === variableId && v.type !== 'connection')));
	return { ...board, widgets: unique(board.widgets), variables, selection, values };
}
