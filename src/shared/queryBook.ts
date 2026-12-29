import { dialectOf, type PlatformId } from './platforms';
import type { ParamSpec } from './paramSpecs';

/**
 * The Query Book: a personal library of reusable queries and snippets, kept in the vault (per account)
 * and shared by every connection. `:name` parameters in an entry are asked for when it runs, as in a
 * console. Entries open as tabs of kind `querybook` (connectionId QUERY_BOOK_TAB_SCOPE).
 */
export interface QueryBookEntry {
	id: string;
	name: string;
	/** The SQL (or mongosh, Redis, …) text. */
	sql: string;
	/** The platform the text is written for; unset: any. Entries match a connection by dialect. */
	engine?: PlatformId;
	/** No longer shown or edited; kept so nothing stored is lost. */
	tags?: string[];
	folder?: string;
	/** A connection category (same list as the connections'); unknown ids count as none. */
	categoryId?: string;
	description?: string;
	/** A short word that offers the entry in the editor's completion (besides its name). */
	prefix?: string;
	/** Typed parameters: how some `:name` are asked for (see shared/paramSpecs); names without one as before. */
	params?: ParamSpec[];
	createdAt: string;
	updatedAt: string;
}

export type QueryBookInput = Omit<QueryBookEntry, 'id' | 'createdAt' | 'updatedAt'> & { id?: string };

export const QUERY_BOOK_MAX = 1000;
export const QUERY_BOOK_NAME_MAX = 100;
export const QUERY_BOOK_SQL_MAX = 100_000;
export const QUERY_BOOK_DESCRIPTION_MAX = 2000;
export const QUERY_BOOK_FOLDER_MAX = 100;
export const QUERY_BOOK_TAG_MAX = 40;
export const QUERY_BOOK_TAGS_MAX = 20;
/** A shortcut is one word: letters, digits, `_` and `-`, starting with a letter or `_`. */
export const QUERY_BOOK_PREFIX_PATTERN = /^[A-Za-z_][\w-]{0,31}$/;

/** Query Book tabs belong to no connection; their OpenTab carries this instead. */
export const QUERY_BOOK_TAB_SCOPE = '@querybook';

/** Whether an entry is meant for a connection of `engine` (same dialect, or written for any). */
export const entryFits = (entry: Pick<QueryBookEntry, 'engine'>, engine: PlatformId): boolean => !entry.engine || dialectOf(entry.engine) === dialectOf(engine);

/** Tags as typed in one field: split at commas, trimmed, without empty and repeated ones. */
export function parseTags(text: string): string[] {
	const seen = new Set<string>();
	return text
		.split(',')
		.map(tag => tag.trim().slice(0, QUERY_BOOK_TAG_MAX))
		.filter(tag => tag && !seen.has(tag.toLowerCase()) && !!seen.add(tag.toLowerCase()))
		.slice(0, QUERY_BOOK_TAGS_MAX);
}

/** A name for an entry made from `sql`: its first line that is not a comment, shortened. */
export function nameFromSql(sql: string, fallback: string): string {
	const line = sql
		.split('\n')
		.map(l => l.trim())
		.find(l => l && !l.startsWith('--') && !l.startsWith('//') && !l.startsWith('#') && !l.startsWith('/*'));
	const text = (line ?? '').replace(/\s+/g, ' ').replace(/;$/, '');
	if (!text) return fallback;
	return text.length > 60 ? `${text.slice(0, 59).trimEnd()}…` : text;
}

/** `base`, else `base 2`, `base 3`, … whichever is not taken. */
export function freeEntryName(base: string, taken: Iterable<string>): string {
	const names = new Set(taken);
	const trimmed = base.trim().slice(0, QUERY_BOOK_NAME_MAX - 4) || 'Query';
	if (!names.has(trimmed)) return trimmed;
	for (let n = 2; ; n++) if (!names.has(`${trimmed} ${n}`)) return `${trimmed} ${n}`;
}
