/**
 * The OpenSearch / Elasticsearch console (main/drivers/opensearch): Dev Tools requests, a method and a
 * path on one line and an optional JSON body below (NDJSON for _bulk and _msearch), and SQL statements
 * ending at `;`. Lines starting with `#` or `//` are comments. Shared, so the editor splits and the
 * read-only check classify exactly what the driver runs.
 */

export interface SearchStatement {
	from: number;
	to: number;
	text: string;
}

export type SearchRequest = { kind: 'rest'; method: string; path: string; body: string | undefined } | { kind: 'sql'; sql: string };

/** A request line, not SQL's `DELETE FROM …`. */
const METHOD_LINE = /^(GET|POST|PUT|DELETE(?![ \t]+from\b)|HEAD|PATCH)[ \t]+\S/i;
const COMMENT_LINE = /^[ \t]*(#|\/\/)/;

/** Splits a console: a request line starts a request, `;` (outside strings and brackets) ends a statement. */
export function splitSearchStatements(source: string): SearchStatement[] {
	const statements: SearchStatement[] = [];
	let start = 0;
	let depth = 0;
	/** The current statement is a request (its body may span lines). */
	let rest: boolean | null = null;
	let i = 0;
	const push = (end: number, next: number): void => {
		const raw = source.slice(start, end);
		const text = raw.trim();
		// A statement of comments only is no statement.
		if (text && text.split('\n').some(line => line.trim() && !COMMENT_LINE.test(line))) {
			const from = start + raw.indexOf(text);
			statements.push({ from, to: from + text.length, text });
		}
		start = next;
		depth = 0;
		rest = null;
	};
	while (i < source.length) {
		const ch = source[i];
		const lineStart = i === 0 || source[i - 1] === '\n';
		if (lineStart && depth === 0) {
			const line = source.slice(i, lineEnd(source, i));
			if (COMMENT_LINE.test(line)) {
				i = lineEnd(source, i);
				continue;
			}
			const trimmed = line.trim();
			if (trimmed) {
				const hasContent = source
					.slice(start, i)
					.split('\n')
					.some(l => l.trim() && !COMMENT_LINE.test(l));
				// A request line always starts a statement; after a request, so does any line that is no body.
				if (METHOD_LINE.test(trimmed) || (rest && hasContent && !/^[[{]/.test(trimmed))) {
					if (hasContent) push(i, i);
					rest = METHOD_LINE.test(trimmed);
				} else if (rest === null) rest = false;
			}
		}
		if (ch === '"' && source.startsWith('"""', i)) {
			const end = source.indexOf('"""', i + 3);
			i = end < 0 ? source.length : end + 3;
		} else if (ch === '"') i = quoteEnd(source, i, '"');
		else if (ch === "'" && !rest) i = quoteEnd(source, i, "'");
		else if (ch === '{' || ch === '[') {
			depth++;
			i++;
		} else if (ch === '}' || ch === ']') {
			depth = Math.max(0, depth - 1);
			i++;
		} else if (ch === '-' && source[i + 1] === '-' && !rest) i = lineEnd(source, i);
		else if (ch === ';' && depth === 0) {
			push(i, i + 1);
			i++;
		} else i++;
	}
	push(source.length, source.length);
	return statements;
}

/** A statement as the driver runs it: a request (method, path without leading slash, body) or SQL. */
export function parseSearchStatement(text: string): SearchRequest {
	const lines = text.split('\n').filter(line => !COMMENT_LINE.test(line));
	const first = lines.findIndex(line => line.trim());
	const head = (lines[first] ?? '').trim();
	const match = METHOD_LINE.test(head) ? /^(\S+)[ \t]+(\S+)[ \t]*(.*)$/.exec(head) : null;
	if (!match) return { kind: 'sql', sql: text.trim().replace(/;\s*$/, '') };
	// A body on the request line itself (`POST _sql {"query": …}`) is allowed too.
	const body = [match[3], ...lines.slice(first + 1)].join('\n').trim();
	return { kind: 'rest', method: match[1].toUpperCase(), path: match[2].replace(/^\/+/, ''), body: body || undefined };
}

/** Bodies sent as one JSON value per line. */
export const isNdjsonPath = (path: string): boolean => /(^|\/)(_bulk|_msearch)(\/template)?(\?|$)/.test(path.split('#')[0]);

/** Kibana's `"""…"""` strings (scripts, queries) as JSON strings. */
const tripleQuotes = (body: string): string => body.replace(/"""([\s\S]*?)"""/g, (_m, inner: string) => JSON.stringify(inner));

/**
 * The body as it goes over the wire: compact JSON, or NDJSON (each top-level value on a line of its
 * own, ending with a newline). Throws a readable error when it is not JSON.
 */
export function encodeBody(path: string, body: string | undefined): string | undefined {
	if (body === undefined || !body.trim()) return undefined;
	const source = tripleQuotes(body);
	const values = topLevelValues(source);
	const parse = (part: { text: string; line: number }): unknown => {
		try {
			return JSON.parse(part.text);
		} catch (err) {
			throw new Error(`The body is not valid JSON (from line ${part.line + 1} of the body): ${(err as Error).message}`);
		}
	};
	if (isNdjsonPath(path)) return values.map(v => JSON.stringify(parse(v))).join('\n') + '\n';
	if (values.length !== 1) throw new Error(values.length ? 'The body has more than one JSON value. Only _bulk and _msearch take several.' : 'The body is empty');
	return JSON.stringify(parse(values[0]));
}

/** Top-level JSON values of a text (objects, arrays, or a bare value per line), with the line each starts on. */
function topLevelValues(source: string): { text: string; line: number }[] {
	const values: { text: string; line: number }[] = [];
	let depth = 0;
	let start = -1;
	for (let i = 0; i < source.length; i++) {
		const ch = source[i];
		if (ch === '"') {
			if (start < 0) start = i;
			i = quoteEnd(source, i, '"') - 1;
			continue;
		}
		if (ch === '{' || ch === '[') {
			if (depth === 0 && start < 0) start = i;
			depth++;
		} else if (ch === '}' || ch === ']') {
			depth--;
			if (depth === 0 && start >= 0) {
				values.push({ text: source.slice(start, i + 1), line: source.slice(0, start).split('\n').length - 1 });
				start = -1;
			}
		} else if (depth === 0 && ch === '\n' && start >= 0) {
			values.push({ text: source.slice(start, i).trim(), line: source.slice(0, start).split('\n').length - 1 });
			start = -1;
		} else if (depth === 0 && start < 0 && !/\s/.test(ch)) start = i;
	}
	if (start >= 0 && source.slice(start).trim()) values.push({ text: source.slice(start).trim(), line: source.slice(0, start).split('\n').length - 1 });
	return values;
}

/** Endpoints that only read when POSTed (the last path segment, or the last two). */
const READ_ENDPOINTS = new Set([
	'_search',
	'_msearch',
	'_count',
	'_mget',
	'_field_caps',
	'_terms_enum',
	'_analyze',
	'_mtermvectors',
	'_termvectors',
	'_rank_eval',
	'_pit',
	'_async_search',
	'_query',
	'_sql',
	'_ppl',
	'_search/template',
	'_msearch/template',
	'_render/template',
	'_search/scroll',
	'_search/point_in_time',
	'_validate/query',
	'_sql/translate',
	'_sql/close',
	'_sql/_explain',
	'_ppl/_explain',
	'_eql/search',
	'_query/async',
]);
/** Endpoints taking an id after them (`_explain/<id>`). */
const READ_WITH_ID = new Set(['_explain', '_termvectors', '_render/template']);
/** Segments that make any request a write, whatever comes after them. */
const WRITE_SEGMENTS = new Set([
	'_doc',
	'_create',
	'_update',
	'_bulk',
	'_delete_by_query',
	'_update_by_query',
	'_reindex',
	'_flush',
	'_refresh',
	'_forcemerge',
	'_cache',
	'_rollover',
	'_shrink',
	'_split',
	'_clone',
	'_open',
	'_close',
	'_freeze',
	'_unfreeze',
]);

/**
 * Whether a console statement only reads: GET and HEAD (except the few that act), and POST to search,
 * count, SQL, … endpoints. SQL (also inside a SQL endpoint's body) is judged by `sqlRead`. Errs on the
 * side of "writes": PUT, DELETE, PATCH and every other POST count as writes.
 */
export function isSearchRead(text: string, sqlRead: (sql: string) => boolean): boolean {
	const request = parseSearchStatement(text);
	if (request.kind === 'sql') return sqlRead(request.sql);
	const segments = request.path.split(/[?#]/)[0].split('/').filter(Boolean);
	// Reading a document (`GET orders/_doc/1`) is the one read among them.
	if (segments.some(s => WRITE_SEGMENTS.has(s))) return (request.method === 'GET' || request.method === 'HEAD') && segments.every(s => s === '_doc' || !WRITE_SEGMENTS.has(s));
	if (request.method === 'GET' || request.method === 'HEAD') return true;
	if (request.method !== 'POST') return false;
	const last = segments.at(-1) ?? '';
	const lastTwo = segments.slice(-2).join('/');
	const beforeId = segments.slice(-3, -1).join('/');
	const read = READ_ENDPOINTS.has(last) || READ_ENDPOINTS.has(lastTwo) || READ_WITH_ID.has(segments.at(-2) ?? '') || READ_WITH_ID.has(beforeId);
	if (!read) return false;
	// The SQL endpoints run what the body says (OpenSearch can be set up to allow DELETE there).
	if (segments.includes('_sql') && !/^(close|translate)$/.test(last)) {
		try {
			const body = JSON.parse(encodeBody(request.path, request.body) ?? '{}') as { query?: unknown; cursor?: unknown };
			if (typeof body.query === 'string') return sqlRead(body.query);
			return typeof body.cursor === 'string';
		} catch {
			return false;
		}
	}
	return true;
}

/** Pretty-prints the JSON bodies of the requests in `source` (SQL and comments stay as written). */
export function formatSearchSource(source: string): string {
	const statements = splitSearchStatements(source);
	let out = '';
	let at = 0;
	for (const s of statements) {
		out += source.slice(at, s.from);
		at = s.to;
		const request = parseSearchStatement(s.text);
		if (request.kind !== 'rest' || !request.body) {
			out += s.text;
			continue;
		}
		try {
			const encoded = encodeBody(request.path, request.body) ?? '';
			const body = isNdjsonPath(request.path) ? encoded.trim() : JSON.stringify(JSON.parse(encoded), null, 2);
			const head = s.text.split('\n').find(line => line.trim() && !COMMENT_LINE.test(line)) ?? '';
			out += `${/^(\S+[ \t]+\S+)/.exec(head.trim())?.[1] ?? head.trim()}\n${body}`;
		} catch {
			out += s.text;
		}
	}
	return out + source.slice(at);
}

function lineEnd(source: string, i: number): number {
	const end = source.indexOf('\n', i);
	return end < 0 ? source.length : end;
}

/** Index after the closing quote; `\` escapes (JSON), a doubled quote too (SQL). */
function quoteEnd(source: string, i: number, close: string): number {
	let j = i + 1;
	while (j < source.length) {
		if (source[j] === '\\') j += 2;
		else if (source[j] === close) {
			if (close === "'" && source[j + 1] === close) j += 2;
			else return j + 1;
		} else j++;
	}
	return source.length;
}
