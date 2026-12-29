import { randomUUID } from 'node:crypto';
import type { Board, BoardInput } from '../../shared/boards';
import type { Connection } from '../../shared/ipc';
import { dialectOf, isSqlPlatform, isTimeSeries } from '../../shared/platforms';
import { isTimeSeriesRead } from '../../shared/timeseries';
import { refuseQuery } from '../copilot/readOnly';
import { getVaultData, updateVaultData } from '../storage/vaultStore';

/** The connections a widget may read from: its own, or every option of its variable. */
function connectionsOf(board: BoardInput, widget: Board['widgets'][number], connections: Connection[]): Connection[] {
	const ids = widget.source.variableId ? (board.variables.find(v => v.id === widget.source.variableId)?.options.map(o => o.connectionId) ?? []) : [widget.source.connectionId];
	return connections.filter(c => ids.includes(c.id));
}

/**
 * Why a board may not be saved: a widget statement that does not only read (checked for every
 * connection it can run on). Statements are checked again each time they run.
 */
export function boardProblem(board: BoardInput, connections: Connection[]): string | null {
	for (const widget of board.widgets) {
		if (widget.source.kind !== 'sql') continue;
		for (const c of connectionsOf(board, widget, connections)) {
			if (isTimeSeries(c.engine)) {
				const dialect = dialectOf(c.engine) === 'prometheus' ? 'prometheus' : 'influxdb';
				if (widget.source.language === 'lineProtocol' || !isTimeSeriesRead(widget.source.sql ?? '', dialect)) return `${widget.title || 'Widget'}: Only queries that read are allowed.`;
				continue;
			}
			if (!isSqlPlatform(c.engine)) continue;
			const refused = refuseQuery(widget.source.sql ?? '', c.engine);
			if (refused) return `${widget.title || 'Widget'}: ${refused}`;
		}
	}
	return null;
}

/** Saves a new (no id) or changed board; the vault schema validates the rest. */
export function saveBoard(input: BoardInput): Board {
	if (!input || typeof input !== 'object' || !Array.isArray(input.widgets) || !Array.isArray(input.variables)) throw new Error('Invalid view');
	const problem = boardProblem(input, getVaultData().connections);
	if (problem) throw new Error(problem);
	const boardId = typeof input.id === 'string' && input.id ? input.id : randomUUID();
	const board: Board = {
		id: boardId,
		name: String(input.name ?? ''),
		widgets: input.widgets,
		variables: input.variables,
		selection: input.selection && typeof input.selection === 'object' ? input.selection : {},
		values: input.values && typeof input.values === 'object' ? input.values : {},
		refreshSeconds: Number(input.refreshSeconds) || 0,
		...(typeof input.categoryId === 'string' && input.categoryId ? { categoryId: input.categoryId } : {}),
		updatedAt: new Date().toISOString(),
	};
	const data = updateVaultData(d => {
		const index = d.boards.findIndex(b => b.id === boardId);
		if (index >= 0) d.boards[index] = board;
		else d.boards.push(board);
	});
	return data.boards.find(b => b.id === boardId)!;
}

export const deleteBoard = (boardId: string): Board[] => updateVaultData(d => void (d.boards = d.boards.filter(b => b.id !== boardId))).boards;
