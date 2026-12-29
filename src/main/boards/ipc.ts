import { ipcMain } from 'electron';
import { IPC, type QueryResult } from '../../shared/ipc';
import type { Board, BoardInput, WidgetSource } from '../../shared/boards';
import { getVaultData } from '../storage/vaultStore';
import * as sessions from '../drivers/sessions';
import { deleteBoard, saveBoard } from './store';
import { runSource } from './run';
import { cleanParams } from '../../shared/sqlParams';
import { TS_LANGUAGES, cleanRange, type TsLanguage } from '../../shared/timeseries';

/** Boards ("Views"): kept in the vault; their widgets run read-only through runSource. */
export function registerBoardsIpc(): void {
	ipcMain.handle(IPC.BOARDS_LIST, (): Board[] => getVaultData().boards);

	ipcMain.handle(IPC.BOARD_SAVE, (_e, input: BoardInput): { boards: Board[]; id: string } => {
		const board = saveBoard(input);
		return { boards: getVaultData().boards, id: board.id };
	});

	ipcMain.handle(IPC.BOARD_DELETE, (_e, boardId: unknown): Board[] => {
		if (typeof boardId !== 'string') throw new Error('Unknown view');
		return deleteBoard(boardId);
	});

	// The window resolves variables (it knows what is picked); the statement is built and checked here.
	// `params`: the values of the board's value variables; only those the statement uses are bound.
	ipcMain.handle(IPC.BOARD_RUN, (_e, connectionId: unknown, source: WidgetSource, params: unknown): Promise<QueryResult> => {
		const data = getVaultData();
		const connection = data.connections.find(c => c.id === connectionId);
		if (!connection) throw new Error('The connection no longer exists');
		if (!source || typeof source !== 'object') throw new Error('Invalid source');
		const clean: WidgetSource = {
			connectionId: connection.id,
			kind: source.kind,
			...(typeof source.sql === 'string' ? { sql: source.sql.slice(0, 100_000) } : {}),
			...(typeof source.schema === 'string' ? { schema: source.schema.slice(0, 500) } : {}),
			...(typeof source.table === 'string' ? { table: source.table.slice(0, 500) } : {}),
			...(typeof source.viewId === 'string' ? { viewId: source.viewId.slice(0, 100) } : {}),
			...(TS_LANGUAGES.includes(source.language as TsLanguage) ? { language: source.language } : {}),
			...(source.range && typeof source.range === 'object' ? { range: cleanRange(source.range) } : {}),
		};
		const host = { isConnected: (id: string): boolean => sessions.active()[id]?.status === 'connected', query: sessions.query, timeseries: sessions.timeseriesRequest };
		return runSource(host, connection, data.virtualViews, clean, { params: cleanParams(params) });
	});
}
