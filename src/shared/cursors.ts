import type { QueryResult } from './ipc';

/**
 * Console results read through an open cursor (DataGrip style): the first page comes with the run,
 * "load more" fetches the next rows from the same cursor instead of running the statement again.
 * The cursor lives in main and is named by a handle the console picks (see main/drivers/cursors).
 */
export interface CursorPage {
	/** This page's rows; `truncated` says whether more exist. */
	result: QueryResult;
	/** The cursor stays open: further rows can be fetched by its handle. False: closed (done, or no cursor here). */
	open: boolean;
}

/** Handles are random ids the console makes up; never data. */
export const CURSOR_HANDLE_PATTERN = /^[\w-]{8,100}$/;

/** A cursor nobody fetched from for this long is closed (it holds a server connection and a snapshot). */
export const CURSOR_IDLE_MS = 10 * 60_000;

/** Rows per fetch when "All" reads from a cursor. */
export const CURSOR_CHUNK_ROWS = 5000;

/** Most rows one fetch may ask for. */
export const CURSOR_MAX_FETCH = 100_000;

/** "All" from a cursor stops after this many rows per click, so a huge table can not fill the window's memory unasked. */
export const CURSOR_ALL_STEP = 1_000_000;
