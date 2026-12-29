import type { QueryParams } from './sqlParams';

/**
 * A console result kept to compare later results with ("Ergebnis festhalten"). In memory by default;
 * kept with the console in the vault only when asked for, and then capped, since every vault write
 * carries it.
 */
export interface PinnedResult {
	consoleId: string;
	sql: string;
	/** The values its `:name` parameters were bound to. */
	params?: QueryParams;
	/** When it was pinned (ISO). */
	at: string;
	columns: string[];
	rows: (string | null)[][];
	/** The result had more rows than were kept. */
	truncated?: boolean;
	/** Key columns chosen for matching rows; unset: primary key if known, else position. */
	matchColumns?: string[];
	/** Matching by row position, chosen by the user. */
	matchPosition?: boolean;
}

/** Rows and JSON size kept with a console, and how many consoles keep one. */
export const PIN_KEEP_ROWS = 1000;
export const PIN_KEEP_BYTES = 128 * 1024;
export const PIN_KEEP_MAX = 10;

/** Statements compared as written, apart from spacing and a closing semicolon. */
export const sameStatement = (a: string, b: string): boolean => {
	const norm = (s: string): string => s.trim().replace(/;\s*$/, '').replace(/\s+/g, ' ');
	return norm(a) === norm(b);
};

/** The pin cut to what is kept with the console: at most PIN_KEEP_ROWS rows and PIN_KEEP_BYTES of JSON. */
export function keptPin(pin: PinnedResult): PinnedResult {
	let rows = pin.rows.slice(0, PIN_KEEP_ROWS);
	let size = JSON.stringify(rows).length;
	while (rows.length && size > PIN_KEEP_BYTES) {
		rows = rows.slice(0, Math.floor(rows.length * (PIN_KEEP_BYTES / size) * 0.95));
		size = JSON.stringify(rows).length;
	}
	return { ...pin, rows, truncated: pin.truncated || rows.length < pin.rows.length };
}
