import { BrowserWindow, dialog, ipcMain } from 'electron';
import { writeFile } from 'node:fs/promises';
import { EXPORT_FORMATS, IPC, type CellValue, type ExportFormat, type ExportOutcome } from '../../shared/ipc';
import { EXTENSIONS, formatRows, type ExportTable } from '../../shared/exporters';
import { isReadStatement } from '../../shared/sqlStatements';
import { getVaultData } from '../storage/vaultStore';
import { connectionLog } from '../logger';
import * as sessions from '../drivers/sessions';
import { MAX_RESULT_ROWS } from '../drivers/types';
import { toXlsx } from './xlsx';
import { streamExport } from './streamExport';
import { cleanParams } from '../../shared/sqlParams';
import { z } from 'zod';

/** A console's schema and parameter values for the export's run. */
const queryOptions = z
	.object({ schema: z.string().max(200).optional(), params: z.unknown().optional() })
	.strict()
	.optional();

const LABELS: Record<ExportFormat, string> = { csv: 'CSV', tsv: 'TSV', json: 'JSON', xlsx: 'Excel', sql: 'SQL', markdown: 'Markdown', xml: 'XML' };

function checkFormat(format: unknown): ExportFormat {
	if (!EXPORT_FORMATS.includes(format as ExportFormat)) throw new Error('Unknown export format');
	return format as ExportFormat;
}

/** Asks where to save; the file name is only a suggestion the user can change. */
async function askPath(format: ExportFormat, name: string): Promise<string | null> {
	const window = BrowserWindow.getFocusedWindow();
	const safeName = name.replace(/[/\\:*?"<>|]+/g, '_').slice(0, 100) || 'export';
	const options: Electron.SaveDialogOptions = { defaultPath: `${safeName}.${EXTENSIONS[format]}`, filters: [{ name: LABELS[format], extensions: [EXTENSIONS[format]] }] };
	const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
	return result.canceled || !result.filePath ? null : result.filePath;
}

const writeTable = (file: string, format: ExportFormat, table: ExportTable): Promise<void> => writeFile(file, format === 'xlsx' ? toXlsx(table) : formatRows(format, table), format === 'xlsx' ? undefined : 'utf8');

/** Asks where to save, then writes. */
async function save(format: ExportFormat, name: string, table: ExportTable): Promise<string | null> {
	const file = await askPath(format, name);
	if (file) await writeTable(file, format, table);
	return file;
}

const tableOf = (table: unknown): ExportTable['table'] => {
	const t = table as { schema?: unknown; name?: unknown } | undefined;
	return t && typeof t.schema === 'string' && typeof t.name === 'string' ? { schema: t.schema, name: t.name } : undefined;
};

export function registerExportIpc(): void {
	// Rows the renderer already has (a selection, or a result that is not run again).
	ipcMain.handle(IPC.EXPORT_ROWS, async (_e, id: string, format: unknown, name: unknown, columns: unknown, rows: unknown, table: unknown): Promise<ExportOutcome> => {
		const connection = getVaultData().connections.find(c => c.id === id);
		if (!connection || !Array.isArray(columns) || !Array.isArray(rows)) throw new Error('Nothing to export');
		const data: ExportTable = { columns: columns.map(String), rows: rows as CellValue[][], engine: connection.engine, table: tableOf(table) };
		const file = await save(checkFormat(format), String(name ?? 'export'), data);
		if (file) connectionLog(id).info(`Exported ${data.rows.length} rows`);
		return file ? { file, rows: data.rows.length, truncated: false } : null;
	});

	// A whole table or query: runs the statement again. Through a cursor where the driver has one, straight
	// into the file and without a row cap; otherwise for up to MAX_RESULT_ROWS rows.
	ipcMain.handle(IPC.EXPORT_QUERY, async (_e, id: string, sql: unknown, format: unknown, name: unknown, table: unknown, options: unknown): Promise<ExportOutcome> => {
		const connection = getVaultData().connections.find(c => c.id === id);
		if (!connection || typeof sql !== 'string' || !sql.trim()) throw new Error('Nothing to export');
		// Exporting runs the statement again; that must never write twice.
		if (!isReadStatement(sql, connection.engine)) throw new Error('Only statements that read can be exported');
		const kind = checkFormat(format);
		const given = queryOptions.parse(options);
		const run = { schema: given?.schema || undefined, params: cleanParams(given?.params) };
		const target = { engine: connection.engine, table: tableOf(table) };
		const file = await askPath(kind, String(name ?? 'export'));
		if (!file) return null;
		const streamed = await streamExport(id, sql, kind, file, target, run);
		if (streamed) {
			connectionLog(id).info(`Exported ${streamed.rows} rows through a cursor${streamed.truncated ? ' (sheet full)' : ''}`);
			return { file, rows: streamed.rows, truncated: streamed.truncated };
		}
		const result = await sessions.query(id, sql, MAX_RESULT_ROWS, run.schema, run.params);
		await writeTable(file, kind, { columns: result.columns, rows: result.rows, ...target });
		connectionLog(id).info(`Exported ${result.rows.length} rows${result.truncated ? ' (limit reached)' : ''}`);
		return { file, rows: result.rows.length, truncated: result.truncated };
	});
}
