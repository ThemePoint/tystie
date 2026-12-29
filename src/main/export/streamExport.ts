import { open, unlink } from 'node:fs/promises';
import type { ExportFormat } from '../../shared/ipc';
import { formatStream, type ExportTable } from '../../shared/exporters';
import type { QueryParams } from '../../shared/sqlParams';
import { CURSOR_CHUNK_ROWS } from '../../shared/cursors';
import * as cursors from '../drivers/cursors';
import { XLSX_MAX_ROWS, XlsxStream } from './xlsx';

/**
 * Exports a read statement straight from the database into `file`, through a cursor in chunks, so
 * there is no row cap (Excel stops at its sheet limit). Null when this connection or statement can not
 * be read through a cursor: the caller exports the capped way then. A failed export leaves no file behind.
 */
export async function streamExport(id: string, sql: string, format: ExportFormat, file: string, target: Omit<ExportTable, 'rows' | 'columns'>, options: { schema?: string; params?: QueryParams }): Promise<{ rows: number; truncated: boolean } | null> {
	if (!cursors.supported(id)) return null;
	const handle = await open(file, 'w');
	let rows = 0;
	let started = false;
	let full = false;
	try {
		const xlsx = format === 'xlsx' ? new XlsxStream(handle) : undefined;
		let text: ReturnType<typeof formatStream> | undefined;
		const outcome = await cursors.stream(
			id,
			sql,
			CURSOR_CHUNK_ROWS,
			async (columns, numeric, chunk) => {
				if (!started) {
					started = true;
					if (xlsx) await xlsx.begin(columns);
					else {
						text = formatStream(format as Exclude<ExportFormat, 'xlsx'>, { ...target, columns }, numeric);
						await handle.write(text.head(), null, 'utf8');
					}
				}
				if (xlsx) {
					const room = await xlsx.rows(chunk, numeric);
					rows += Math.min(chunk.length, XLSX_MAX_ROWS - rows);
					if (!room) full = true;
					return room;
				}
				if (chunk.length) await handle.write(text!.rows(chunk), null, 'utf8');
				rows += chunk.length;
				return true;
			},
			options,
		);
		if (!outcome) {
			await handle.close();
			await unlink(file).catch(() => undefined);
			return null;
		}
		if (xlsx) await xlsx.end();
		else if (text) await handle.write(text.tail(), null, 'utf8');
		await handle.close();
		// Stopped early only when the sheet was full: more rows may exist.
		return { rows, truncated: full && outcome.stopped };
	} catch (err) {
		await handle.close().catch(() => undefined);
		await unlink(file).catch(() => undefined);
		throw err;
	}
}
