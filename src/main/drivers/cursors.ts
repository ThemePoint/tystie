import type { CellValue, Connection, QueryResult } from '../../shared/ipc';
import { CURSOR_IDLE_MS, type CursorPage } from '../../shared/cursors';
import { getPlatform } from '../../shared/platforms';
import { bindParams, canBindParams, findParams, type BoundStatement, type QueryParams } from '../../shared/sqlParams';
import { isReadStatement } from '../../shared/sqlStatements';
import { getVaultData, onVaultLock } from '../storage/vaultStore';
import { connectionLog } from '../logger';
import { toCell, type DriverCursor } from './types';
import * as sessions from './sessions';

/**
 * Console results read through an open cursor (see shared/cursors). The driver reads on a connection of
 * its own (DriverSession.openCursor), so an open cursor never holds up the console's or the explorer's
 * other statements. Cursors are closed when the console runs again or closes, when nobody fetched for
 * CURSOR_IDLE_MS, on disconnect, when the vault locks and on quit (quit and lock disconnect first).
 */
interface Open {
	connectionId: string;
	cursor: DriverCursor;
	columns: string[];
	/** Rows read ahead, to know whether more exist. */
	ahead: CellValue[][];
	/** Rows handed out so far (for the log). */
	rows: number;
	/** One read at a time; closing waits for the running one (after cancelling it). */
	queue: Promise<unknown>;
	reading: boolean;
	timer?: ReturnType<typeof setTimeout>;
	usedAt: number;
	/** The window that opened it (closed when that window reloads or goes away). */
	owner?: number;
}

interface Pending {
	connectionId: string;
	owner?: number;
	cursor?: DriverCursor;
	closed: boolean;
}

const cursors = new Map<string, Open>();
/** Handles whose cursor is being opened; `closed`: given up meanwhile (closed as soon as it arrives). */
const opening = new Map<string, Pending>();
/** Open cursors per connection at most; the one used longest ago is closed for a new one. */
const MAX_PER_CONNECTION = 8;
/** Rows passed over per read when a cursor is opened again further down. */
const SKIP_CHUNK = 10_000;

const connectionOf = (id: string): Connection | undefined => getVaultData().connections.find(c => c.id === id);

/** Whether console reads on this connection can go through a cursor (the driver offers one on its own route). */
export function supported(id: string): boolean {
	const open = sessions.openSessionOf(id);
	return !!open?.session.openCursor;
}

const cells = (rows: unknown[][]): CellValue[][] => rows.map(r => r.map(toCell));

/** `sql` with its name parameters put in (checked in sessions.withIdentifiers) and its values bound for the driver; `bound` undefined when none are left. */
async function bindFor(connection: Connection, sql: string, params: QueryParams | undefined, binds: boolean): Promise<{ sql: string; bound?: BoundStatement }> {
	const named = await sessions.withIdentifiers(connection.id, sql, params);
	if (!named.params || !findParams(named.sql, connection.engine).length) return { sql: named.sql };
	if (!canBindParams(connection.engine) || !binds) throw new Error(`${getPlatform(connection.engine).label} cannot bind parameters on this connection. Write the values into the statement instead`);
	return { sql: named.sql, bound: bindParams(connection.engine, named.sql, named.params) };
}

function arm(handle: string, open: Open): void {
	clearTimeout(open.timer);
	open.usedAt = Date.now();
	open.timer = setTimeout(() => void close(handle, 'idle'), CURSOR_IDLE_MS);
	open.timer.unref?.();
}

/** Closes the cursor behind `handle` (a read still running is cancelled first). Unknown handles are ignored. */
export async function close(handle: string, why: string = 'closed'): Promise<void> {
	const pending = opening.get(handle);
	if (pending) {
		pending.closed = true;
		if (pending.cursor) await pending.cursor.cancel().catch(() => undefined);
		return;
	}
	const open = cursors.get(handle);
	if (!open) return;
	cursors.delete(handle);
	clearTimeout(open.timer);
	if (open.reading) await open.cursor.cancel().catch(() => undefined);
	const done = open.queue.then(() => open.cursor.close());
	await Promise.race([done.catch(() => undefined), new Promise(resolve => setTimeout(resolve, 3000))]);
	connectionLog(open.connectionId).info(`Cursor ${why} after ${open.rows} rows`);
}

/** Runs `read` after the cursor's earlier reads. */
function queued<T>(open: Open, read: () => Promise<T>): Promise<T> {
	const task = async (): Promise<T> => {
		open.reading = true;
		try {
			return await read();
		} finally {
			open.reading = false;
		}
	};
	const next = open.queue.then(task, task);
	open.queue = next.catch(() => undefined);
	return next;
}

/** Reads `n` rows (and one ahead); `more`: rows are left after them. */
async function take(open: Open, n: number): Promise<{ rows: CellValue[][]; more: boolean; notices?: string[] }> {
	const need = n + 1 - open.ahead.length;
	const read = need > 0 ? await open.cursor.read(need) : { columns: open.columns, numeric: [], rows: [] };
	if (read.columns.length) open.columns = read.columns;
	const all = open.ahead.length ? [...open.ahead, ...cells(read.rows)] : cells(read.rows);
	open.ahead = all.slice(n);
	const rows = all.slice(0, n);
	open.rows += rows.length;
	return { rows, more: open.ahead.length > 0, ...(read.notices ? { notices: read.notices } : {}) };
}

/**
 * Runs a read statement with its first `rows` rows; the cursor stays open under `handle` while more exist.
 * `skip`: rows to pass over first (a console whose cursor timed out goes on where it was).
 * Anything a cursor can not read (writes, other drivers, several statements) runs as a plain query.
 */
export async function open(handle: string, id: string, sql: string, rows: number, schema?: string, params?: QueryParams, owner?: number, skip: number = 0): Promise<CursorPage> {
	await close(handle, 'replaced');
	const connection = connectionOf(id);
	const session = sessions.openSessionOf(id)?.session;
	if (!connection || !session) throw new Error('Not connected');
	const plain = async (): Promise<CursorPage> => {
		const result = await sessions.query(id, sql, skip + rows, schema, params);
		return { result: skip ? { ...result, rows: result.rows.slice(skip) } : result, open: false };
	};
	if (!session.openCursor || !isReadStatement(sql, connection.engine)) return plain();
	const started = Date.now();
	const { sql: named, bound } = await bindFor(connection, sql, params, !!session.bindsParams);
	const pending: Pending = { connectionId: id, owner, closed: false };
	opening.set(handle, pending);
	let entry: Open | undefined;
	try {
		const cursor = await session.openCursor(bound?.sql ?? named, { bound, schema: schema || null });
		if (!cursor) {
			opening.delete(handle);
			return plain();
		}
		pending.cursor = cursor;
		entry = { connectionId: id, cursor, columns: [], ahead: [], rows: 0, queue: Promise.resolve(), reading: false, usedAt: Date.now(), owner };
		if (pending.closed) throw new Error('Cancelled');
		for (let left = skip; left > 0 && !pending.closed;) {
			const passed = await queued(entry, () => entry!.cursor.read(Math.min(left, SKIP_CHUNK)));
			if (passed.columns.length) entry.columns = passed.columns;
			left = passed.rows.length < Math.min(left, SKIP_CHUNK) ? 0 : left - passed.rows.length;
		}
		const first = await queued(entry, () => take(entry!, rows));
		if (pending.closed) throw new Error('Cancelled');
		const result: QueryResult = { columns: entry.columns, rows: first.rows, truncated: first.more, durationMs: Date.now() - started, ...(first.notices ? { notices: first.notices } : {}) };
		opening.delete(handle);
		if (!first.more) {
			await cursor.close().catch(() => undefined);
			return { result, open: false };
		}
		cursors.set(handle, entry);
		arm(handle, entry);
		connectionLog(id).info(`Cursor opened (${first.rows.length} rows)`);
		await limitPerConnection(id, handle);
		return { result, open: true };
	} catch (err) {
		opening.delete(handle);
		if (entry) await entry.cursor.close().catch(() => undefined);
		// Only the error's code: messages may quote values.
		const code = (err as { code?: unknown }).code;
		connectionLog(id).warn(typeof code === 'string' || typeof code === 'number' ? `Cursor read failed (code ${code})` : 'Cursor read failed');
		throw err;
	}
}

async function limitPerConnection(id: string, keep: string): Promise<void> {
	const mine = [...cursors].filter(([h, o]) => o.connectionId === id && h !== keep).sort(([, a], [, b]) => a.usedAt - b.usedAt);
	const excess = mine.length + 1 - MAX_PER_CONNECTION;
	for (const [h] of mine.slice(0, Math.max(0, excess))) await close(h, 'closed for a newer one');
}

/** The next `rows` rows of an open cursor; null when it is gone (closed, timed out, disconnected): run again then. */
export async function fetch(handle: string, rows: number): Promise<CursorPage | null> {
	const open = cursors.get(handle);
	if (!open) return null;
	arm(handle, open);
	const started = Date.now();
	try {
		const page = await queued(open, () => take(open, rows));
		const result: QueryResult = { columns: open.columns, rows: page.rows, truncated: page.more, durationMs: Date.now() - started, ...(page.notices ? { notices: page.notices } : {}) };
		if (!page.more) await close(handle, 'read to the end');
		else arm(handle, open);
		return { result, open: page.more };
	} catch (err) {
		await close(handle, 'failed');
		throw err;
	}
}

/** Stops a running first page or fetch; the cursor is closed. */
export const cancel = (handle: string): Promise<void> => close(handle, 'cancelled');

/**
 * Reads a whole statement through a cursor, `chunk` rows at a time, for exports past the result cap.
 * `page` gets each chunk and returns false to stop. Null when this connection or statement has no cursor.
 */
export async function stream(
	id: string,
	sql: string,
	chunk: number,
	page: (columns: string[], numeric: boolean[], rows: CellValue[][]) => Promise<boolean>,
	options: { schema?: string; params?: QueryParams } = {},
): Promise<{ rows: number; stopped: boolean } | null> {
	const connection = connectionOf(id);
	const session = sessions.openSessionOf(id)?.session;
	if (!connection || !session?.openCursor || !isReadStatement(sql, connection.engine)) return null;
	const { sql: named, bound } = await bindFor(connection, sql, options.params, !!session.bindsParams);
	const cursor = await session.openCursor(bound?.sql ?? named, { bound, schema: options.schema || null });
	if (!cursor) return null;
	// Registered like a console's cursor, so disconnecting or locking stops the export too.
	const handle = `export-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const entry: Open = { connectionId: id, cursor, columns: [], ahead: [], rows: 0, queue: Promise.resolve(), reading: false, usedAt: Date.now() };
	cursors.set(handle, entry);
	let numeric: boolean[] = [];
	try {
		for (;;) {
			if (!cursors.has(handle)) throw new Error('The export was stopped (disconnected)');
			arm(handle, entry);
			const read = await queued(entry, () => cursor.read(chunk));
			if (read.columns.length) {
				entry.columns = read.columns;
				numeric = read.numeric;
			}
			entry.rows += read.rows.length;
			const last = read.rows.length < chunk;
			if (read.rows.length || entry.rows === 0) {
				const go = await page(entry.columns, numeric, cells(read.rows));
				if (!go) return { rows: entry.rows, stopped: true };
			}
			if (last) return { rows: entry.rows, stopped: false };
		}
	} finally {
		await close(handle, 'export done');
	}
}

/** Closes every cursor of a connection (or all of them). */
async function closeAll(match: (open: { connectionId: string; owner?: number }) => boolean, why: string): Promise<void> {
	for (const pending of opening.values()) if (match(pending)) pending.closed = true;
	await Promise.all([...opening].filter(([, p]) => match(p) && p.cursor).map(([, p]) => p.cursor!.cancel().catch(() => undefined)));
	await Promise.all([...cursors].filter(([, o]) => match(o)).map(([h]) => close(h, why)));
}

/** The window `owner` reloaded or closed: its consoles' cursors go with it. */
export const closeOwnedBy = (owner: number): Promise<void> => closeAll(o => o.owner === owner, 'closed with its window');

/** Open cursors (for tests and the log). */
export const count = (id?: string): number => [...cursors.values()].filter(o => !id || o.connectionId === id).length;

sessions.onBeforeDisconnect(id => closeAll(o => o.connectionId === id, 'closed on disconnect'));
// Locking disconnects first; this is for anything opened in between.
onVaultLock(() => void closeAll(() => true, 'closed on lock'));
