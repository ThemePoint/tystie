import type { Connection, QueryResult } from '../../../shared/ipc';
import { getPlatform, isSqlPlatform, isTimeSeries } from '../../../shared/platforms';
import { boardParams, plainCopy, resolveConnection, type Board, type BoardWidget } from '../../../shared/boards';
import { useExplorer } from '../../composables/useExplorer';
import i18n from '../../i18n';

/** What a widget shows right now. `result` stays while it reloads, drawn dimmed. */
export interface WidgetRun {
	status: 'idle' | 'loading' | 'done' | 'error' | 'notConnected' | 'unresolved';
	result?: QueryResult;
	error?: string;
	connection?: Connection;
	/** When the result arrived. */
	at?: number;
}

const errorText = (err: unknown): string => String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** The connection a widget reads from, or why there is none (translated). */
export function widgetConnection(board: Pick<Board, 'variables' | 'selection'>, widget: BoardWidget): { connection: Connection } | { problem: string } {
	const t = i18n.global.t;
	const resolved = resolveConnection(board, widget.source);
	if (!resolved.ok) return { problem: t(`boards.widget.unresolved.${resolved.reason}`, { name: resolved.variable?.label || resolved.variable?.name || '' }) };
	const connection = useExplorer().connections.value.find(c => c.id === resolved.connectionId);
	if (!connection) return { problem: t('boards.widget.unresolved.missingConnection') };
	// InfluxDB and Prometheus run with the widget's time range (see main/boards/run).
	if (!isSqlPlatform(connection.engine) && !isTimeSeries(connection.engine)) return { problem: t('boards.widget.unresolved.platform', { platform: getPlatform(connection.engine).label }) };
	return { connection };
}

/** Runs one widget's source (read-only, row cap and timeout are applied in main). */
/** The board's value variables go along as parameters; main binds those the statement uses (`:name`). */
export async function runWidget(board: Pick<Board, 'variables' | 'selection' | 'values'>, widget: BoardWidget, previous?: WidgetRun): Promise<WidgetRun> {
	const found = widgetConnection(board, widget);
	if ('problem' in found) return { status: 'unresolved', error: found.problem };
	const { connection } = found;
	if (useExplorer().statusOf(connection.id) !== 'connected') return { status: 'notConnected', connection, ...(previous?.result ? { result: previous.result } : {}) };
	try {
		// A plain copy: the widget comes from reactive state, and IPC cannot clone Vue's proxies.
		const result = await window.api.boards.run(connection.id, plainCopy(widget.source), plainCopy(boardParams(board)));
		return { status: 'done', result, connection, at: Date.now() };
	} catch (err) {
		return { status: 'error', error: errorText(err), connection };
	}
}
