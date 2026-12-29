import { ipcMain, type WebContents } from 'electron';
import { z } from 'zod';
import { IPC } from '../../shared/ipc';
import { CURSOR_HANDLE_PATTERN, CURSOR_MAX_FETCH, type CursorPage } from '../../shared/cursors';
import { cleanParams } from '../../shared/sqlParams';
import * as cursors from '../drivers/cursors';

const handle = z.string().regex(CURSOR_HANDLE_PATTERN);
const rows = z.number().int().min(1).max(CURSOR_MAX_FETCH);
const openRequest = z
	.object({
		handle,
		connectionId: z.string().min(1).max(200),
		sql: z
			.string()
			.min(1)
			.max(5_000_000)
			.refine(s => s.trim().length > 0, 'Empty statement'),
		rows,
		schema: z.string().max(200).optional(),
		params: z.unknown().optional(),
		skip: z.number().int().min(0).max(1_000_000_000).optional(),
	})
	.strict();

/** Windows whose reload or close is watched: their consoles' cursors are closed with them. */
const watched = new WeakSet<WebContents>();
function watch(sender: WebContents): void {
	if (watched.has(sender)) return;
	watched.add(sender);
	const id = sender.id;
	sender.on('did-start-navigation', details => {
		if (details.isMainFrame && !details.isSameDocument) void cursors.closeOwnedBy(id);
	});
	sender.once('destroyed', () => void cursors.closeOwnedBy(id));
}

/** Console results through an open cursor: first page, next pages, close (see main/drivers/cursors). */
export function registerCursorsIpc(): void {
	ipcMain.handle(IPC.CURSOR_SUPPORTED, (_e, id: unknown): boolean => typeof id === 'string' && cursors.supported(id));
	ipcMain.handle(IPC.CURSOR_OPEN, (e, request: unknown): Promise<CursorPage> => {
		const r = openRequest.parse(request);
		watch(e.sender);
		return cursors.open(r.handle, r.connectionId, r.sql, r.rows, r.schema || undefined, cleanParams(r.params), e.sender.id, r.skip ?? 0);
	});
	ipcMain.handle(IPC.CURSOR_FETCH, (_e, h: unknown, n: unknown): Promise<CursorPage | null> => cursors.fetch(handle.parse(h), rows.parse(n)));
	// Closing also stops a first page or fetch that is still running.
	ipcMain.handle(IPC.CURSOR_CLOSE, (_e, h: unknown): Promise<void> => cursors.close(handle.parse(h)));
}
