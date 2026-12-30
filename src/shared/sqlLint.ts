import { dialectOf, isSqlPlatform, type PlatformId } from './platforms';
import { lineEnd, quoteEnd, splitStatements } from './sqlStatements';

/**
 * Warnings for SQL while it is typed: statement by statement, on tokens (comments and strings are
 * never looked at). Heuristics, tuned to stay quiet: a rule that is not sure says nothing.
 *
 * - noWhere (warning): UPDATE or DELETE without WHERE.
 * - eqNull (warning): `= NULL`, `<> NULL`, `!= NULL` in a condition, with a fix to IS [NOT] NULL.
 * - cartesian (warning) / crossJoin (info): a comma join or CROSS JOIN with no condition linking the tables.
 * - selectStarJoin (info): SELECT * over a join.
 * - notInSubquery (info): NOT IN (SELECT …), which finds nothing once the subquery returns a NULL.
 * - unknownTable (info): a table missing from the catalog, only when one is given.
 */

export type LintSeverity = 'warning' | 'info';
export type LintCode = 'noWhere' | 'eqNull' | 'cartesian' | 'crossJoin' | 'selectStarJoin' | 'notInSubquery' | 'unknownTable';

export interface LintIssue {
	from: number;
	to: number;
	severity: LintSeverity;
	code: LintCode;
	/** Values for the message (`verb`, `op`, `fix`, `name`). */
	params?: Record<string, string>;
	/** A replacement of `from…to` that fixes it. */
	fix?: string;
}

/** Tables the connection has, for unknownTable; schema names and table names, any case. */
export interface LintCatalog {
	schemas: { name: string; tables: string[] }[];
}

/** Longer texts are not checked (a pasted dump would make typing slow). */
export const LINT_SCAN_MAX = 200_000;
const ISSUES_MAX = 200;

/** Whether the editor checks text of this platform. */
export const lintable = (engine: PlatformId): boolean => isSqlPlatform(engine) && dialectOf(engine) !== 'opensearch' && dialectOf(engine) !== 'rest';

interface Token {
	kind: 'word' | 'quoted' | 'string' | 'number' | 'op' | 'open' | 'close' | 'comma' | 'dot' | 'semi';
	/** Words in lower case; quoted names without their quotes. */
	text: string;
	from: number;
	to: number;
	/** Parentheses around the token; `(` and `)` count as outside. */
	depth: number;
}

const OPERATORS = ['<>', '!=', '<=', '>=', ':=', '::', '==', '||', '->>', '->', '=>'];

/** The statement's tokens; comments are dropped, strings kept as one token. Offsets are into `source`. */
function tokenize(source: string, from: number, to: number, engine: PlatformId): Token[] {
	const dialect = dialectOf(engine);
	const backslash = dialect === 'mysql' || dialect === 'clickhouse' || dialect === 'bigquery' || dialect === 'databricks';
	const dollarQuotes = dialect === 'postgres' || dialect === 'snowflake' || dialect === 'duckdb';
	const tokens: Token[] = [];
	let depth = 0;
	let i = from;
	const push = (kind: Token['kind'], start: number, end: number, text: string = source.slice(start, end)): void => void tokens.push({ kind, text, from: start, to: end, depth });
	while (i < to) {
		const ch = source[i];
		const next = source[i + 1];
		if (/\s/.test(ch)) i++;
		else if (ch === '-' && next === '-') i = lineEnd(source, i);
		else if (ch === '#' && dialect === 'mysql') i = lineEnd(source, i);
		else if (ch === '/' && next === '*') {
			const end = source.indexOf('*/', i + 2);
			i = end < 0 ? to : end + 2;
		} else if (ch === "'") {
			const end = Math.min(to, quoteEnd(source, i, "'", backslash));
			push('string', i, end);
			i = end;
		} else if (ch === '"' || ch === '`' || (ch === '[' && dialect === 'sqlserver')) {
			const close = ch === '[' ? ']' : ch;
			const end = Math.min(to, quoteEnd(source, i, close, false));
			// MySQL reads "…" as a string unless ANSI_QUOTES is on; as a name it would only make unknownTable check it.
			if (ch === '"' && (dialect === 'mysql' || dialect === 'bigquery' || dialect === 'databricks')) push('string', i, end);
			else push('quoted', i, end, source.slice(i + 1, end - 1));
			i = end;
		} else if (ch === '$' && dollarQuotes && /^\$[A-Za-z_]?[A-Za-z0-9_]*\$/.test(source.slice(i, i + 64))) {
			const tag = /^\$[A-Za-z_]?[A-Za-z0-9_]*\$/.exec(source.slice(i, i + 64))![0];
			const end = source.indexOf(tag, i + tag.length);
			const stop = end < 0 || end + tag.length > to ? to : end + tag.length;
			push('string', i, stop);
			i = stop;
		} else if (/[A-Za-z_@#À-￿]/.test(ch)) {
			let j = i + 1;
			while (j < to && /[\w$@#À-￿]/.test(source[j])) j++;
			push('word', i, j, source.slice(i, j).toLowerCase());
			i = j;
		} else if (/[0-9]/.test(ch)) {
			let j = i + 1;
			while (j < to && /[\w.]/.test(source[j])) j++;
			push('number', i, j);
			i = j;
		} else if (ch === '(') {
			push('open', i, i + 1);
			depth++;
			i++;
		} else if (ch === ')') {
			depth = Math.max(0, depth - 1);
			push('close', i, i + 1);
			i++;
		} else if (ch === ',') {
			push('comma', i, i + 1);
			i++;
		} else if (ch === '.') {
			push('dot', i, i + 1);
			i++;
		} else if (ch === ';') {
			push('semi', i, i + 1);
			i++;
		} else {
			const op = OPERATORS.find(o => source.startsWith(o, i));
			const end = i + (op?.length ?? 1);
			push('op', i, end);
			i = end;
		}
	}
	return tokens;
}

const isWord = (token: Token | undefined, ...words: string[]): boolean => token?.kind === 'word' && (words.length === 0 || words.includes(token.text));

/** Words that end a FROM list or WHERE condition at the same level. */
const CLAUSE_END = new Set([
	'where',
	'group',
	'order',
	'having',
	'limit',
	'union',
	'intersect',
	'except',
	'minus',
	'window',
	'qualify',
	'fetch',
	'offset',
	'for',
	'returning',
	'connect',
	'start',
	'prewhere',
	'settings',
	'format',
	'into',
	'select',
	'set',
	'values',
	'on',
	'using',
]);

/** Words that can not be a table's alias. */
const NOT_ALIAS = new Set([
	...CLAUSE_END,
	'join',
	'inner',
	'left',
	'right',
	'full',
	'outer',
	'cross',
	'natural',
	'lateral',
	'as',
	'with',
	'tablesample',
	'final',
	'sample',
	'array',
	'global',
	'any',
	'all',
	'asof',
	'semi',
	'anti',
	'straight_join',
	'force',
	'ignore',
	'use',
	'partition',
	'apply',
	'pivot',
	'unpivot',
	'at',
	'before',
	'changes',
	'match_recognize',
	'nolock',
]);

/** The first token of the statement's main verb: after a WITH list, else the first token. */
function verbIndex(tokens: Token[]): number {
	if (!isWord(tokens[0], 'with')) return 0;
	for (let i = 1; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok.depth === 0 && isWord(tok, 'select', 'insert', 'update', 'delete', 'merge', 'values', 'table')) return i;
	}
	return -1;
}

/** Index of the matching `)` of the `(` at `open`, or the last token. */
function closeOf(tokens: Token[], open: number): number {
	const depth = tokens[open].depth;
	for (let i = open + 1; i < tokens.length; i++) if (tokens[i].kind === 'close' && tokens[i].depth === depth) return i;
	return tokens.length - 1;
}

/** The `(` that `index` is inside of, or -1. */
function enclosingOpen(tokens: Token[], index: number): number {
	const depth = tokens[index].depth;
	if (depth === 0) return -1;
	for (let i = index - 1; i >= 0; i--) if (tokens[i].kind === 'open' && tokens[i].depth === depth - 1) return i;
	return -1;
}

/** Whether the token sits in parentheses of a function call (`extract(year from x)`), not of a subquery. */
function inFunctionCall(tokens: Token[], index: number): boolean {
	const open = enclosingOpen(tokens, index);
	if (open < 0 || isWord(tokens[open + 1], 'select', 'with', 'values')) return false;
	return isWord(tokens[open - 1]) || tokens[open - 1]?.kind === 'quoted';
}

/** The end of a level: the first later token at a lower depth, or a `select` (union branch) at the same depth. */
function levelEnd(tokens: Token[], start: number, depth: number): number {
	for (let i = start + 1; i < tokens.length; i++) {
		if (tokens[i].depth < depth) return i;
		if (tokens[i].depth === depth && isWord(tokens[i], 'union', 'intersect', 'except', 'minus')) return i;
	}
	return tokens.length;
}

/** Index of the first token at `depth` in `[from, to)` that is one of `words`, or -1. */
function findAt(tokens: Token[], from: number, to: number, depth: number, words: Set<string> | string[]): number {
	const set = words instanceof Set ? words : new Set(words);
	for (let i = from; i < to; i++) if (tokens[i].depth === depth && tokens[i].kind === 'word' && set.has(tokens[i].text)) return i;
	return -1;
}

// ---- rules ----

function noWhere(tokens: Token[], push: (issue: LintIssue) => void): void {
	const at = verbIndex(tokens);
	const verb = tokens[at];
	if (!isWord(verb, 'update', 'delete') || verb.depth !== 0) return;
	const rest = tokens.slice(at + 1);
	// A join (MySQL, SQL Server) or USING list filters as well; WHERE CURRENT OF counts as a WHERE.
	if (rest.some(t => t.depth === 0 && isWord(t, 'where', 'join', 'using'))) return;
	// `UPDATE t SET … FROM u` (SQL Server, PostgreSQL) without WHERE joins nothing: still everything. ON DUPLICATE KEY UPDATE is not this.
	let end = at + 1;
	while (end < tokens.length && isWord(tokens[end], 'from', 'only', 'low_priority', 'quick', 'ignore', 'top')) end++;
	if (tokens[end]?.kind === 'open') end = closeOf(tokens, end) + 1;
	// The table name, also `schema.table`.
	while (end + 2 < tokens.length && tokens[end + 1]?.kind === 'dot') end += 2;
	const last = tokens[Math.min(end, tokens.length - 1)];
	push({ from: verb.from, to: last.to, severity: 'warning', code: 'noWhere', params: { verb: verb.text.toUpperCase() } });
}

/** Clause words that start a condition; reached first going back from a comparison, it is a condition. */
const CONDITION_START = new Set(['where', 'on', 'having', 'when', 'qualify']);
const CONDITION_STOP = new Set(['set', 'select', 'from', 'values', 'then', 'else', 'returning', 'group', 'order', 'limit', 'update', 'declare', 'default', 'by', 'into', 'insert', 'call', 'exec', 'execute']);

function isCondition(tokens: Token[], index: number): boolean {
	let depth = tokens[index].depth;
	for (let i = index - 1; i >= 0; i--) {
		const tok = tokens[i];
		if (tok.depth > depth) continue;
		if (tok.kind === 'open') {
			// Leaving parentheses: those of a function call (`coalesce(x = null)`) are no condition.
			if (isWord(tokens[i - 1]) && !isWord(tokens[i - 1], 'and', 'or', 'not', 'where', 'on', 'having', 'when', 'exists', 'in')) return false;
			depth = tok.depth;
			continue;
		}
		if (tok.kind !== 'word') continue;
		if (CONDITION_START.has(tok.text)) return true;
		if (CONDITION_STOP.has(tok.text)) return false;
	}
	return false;
}

function eqNull(tokens: Token[], push: (issue: LintIssue) => void): void {
	for (let i = 0; i + 1 < tokens.length; i++) {
		const op = tokens[i];
		const value = tokens[i + 1];
		if (op.kind !== 'op' || !['=', '<>', '!='].includes(op.text) || !isWord(value, 'null')) continue;
		if (!isCondition(tokens, i)) continue;
		// The fix keeps the case NULL was written in.
		const lower = /^[a-z]+$/.test(tokensText(value));
		const fix = op.text === '=' ? (lower ? 'is null' : 'IS NULL') : lower ? 'is not null' : 'IS NOT NULL';
		// `a=null` becomes `a is null`, not `ais null`.
		const space = /\s/.test(currentSource[op.from - 1] ?? ' ') ? '' : ' ';
		push({ from: op.from, to: value.to, severity: 'warning', code: 'eqNull', params: { op: op.text, fix: fix.toUpperCase() }, fix: space + fix });
	}
}

/** Raw text of a word token (tokens keep words lower case; the source is needed for the case). */
let currentSource = '';
const tokensText = (token: Token): string => currentSource.slice(token.from, token.to);

/** The items of a FROM list at `depth`, split at commas and joins. */
interface FromItem {
	start: number;
	end: number;
	/** How it was added: first item, `,` or `cross join`; other joins have conditions of their own. */
	via: 'first' | 'comma' | 'cross' | 'join';
}

function fromItems(tokens: Token[], from: number, to: number, depth: number): FromItem[] {
	const items: FromItem[] = [];
	let start = from;
	let via: FromItem['via'] = 'first';
	const close = (end: number, nextVia: FromItem['via'], nextStart: number): void => {
		if (end > start) items.push({ start, end, via });
		start = nextStart;
		via = nextVia;
	};
	for (let i = from; i < to; i++) {
		const tok = tokens[i];
		if (tok.depth !== depth) continue;
		if (tok.kind === 'comma') close(i, 'comma', i + 1);
		else if (isWord(tok, 'cross') && isWord(tokens[i + 1], 'join')) {
			close(i, 'cross', i + 2);
			i++;
		} else if (isWord(tok, 'join')) {
			// Back to the start of `left outer join`, `natural join`, …
			let s = i;
			while (s - 1 >= start && isWord(tokens[s - 1], 'inner', 'left', 'right', 'full', 'outer', 'natural', 'any', 'all', 'asof', 'semi', 'anti', 'global', 'array')) s--;
			close(s, 'join', i + 1);
		}
	}
	close(to, 'first', to);
	return items;
}

/** A FROM item that reads per row of the others (LATERAL, a function such as unnest, ClickHouse ARRAY JOIN). */
function correlated(tokens: Token[], item: FromItem): boolean {
	const first = tokens[item.start];
	if (isWord(first, 'lateral', 'unnest', 'table', 'flatten', 'jsonb_array_elements', 'json_array_elements', 'json_table', 'openjson')) return true;
	for (let i = item.start; i < item.end; i++) if (tokens[i].kind === 'open' && (isWord(tokens[i - 1]) || tokens[i - 1]?.kind === 'quoted') && i - 1 >= item.start && !isWord(tokens[i - 1], 'as')) return true;
	return false;
}

/** Whether a condition compares two columns (`a.id = b.a_id`): the tables are then linked. */
function linksColumns(tokens: Token[], from: number, to: number): boolean {
	const column = (i: number): boolean => (tokens[i]?.kind === 'word' && !['null', 'true', 'false', 'current_date', 'current_timestamp', 'now'].includes(tokens[i].text)) || tokens[i]?.kind === 'quoted';
	for (let i = from; i < to; i++) {
		const tok = tokens[i];
		if (tok.kind !== 'op' || !['=', '<', '>', '<=', '>=', '<>', '!='].includes(tok.text)) continue;
		// The operand before: `x`, `a.x` or `x(+)` (Oracle's outer join).
		let left = i - 1;
		if (tokens[left]?.kind === 'close' && tokens[left - 1]?.text === '+') left -= 3;
		if (column(left) && column(i + 1)) return true;
	}
	// `IN (SELECT …)`, EXISTS and friends link as well; then it is not this rule's business.
	for (let i = from; i < to; i++) if (isWord(tokens[i], 'exists', 'in', 'any', 'some', 'between', 'like', 'ilike')) return true;
	return false;
}

/** The name of a FROM item for messages: its table, or the subquery's alias. */
function itemName(tokens: Token[], item: FromItem): string {
	const first = tokens[item.start];
	if (first.kind === 'open') {
		const after = closeOf(tokens, item.start) + 1;
		const alias = isWord(tokens[after], 'as') ? tokens[after + 1] : tokens[after];
		return alias && after < item.end ? tokensText(alias) : '(…)';
	}
	let end = item.start;
	while (tokens[end + 1]?.kind === 'dot' && end + 2 < item.end) end += 2;
	return currentSource.slice(first.from, tokens[end].to);
}

function selectLevels(tokens: Token[], push: (issue: LintIssue) => void): void {
	for (let s = 0; s < tokens.length; s++) {
		const select = tokens[s];
		if (!isWord(select, 'select')) continue;
		const depth = select.depth;
		const end = levelEnd(tokens, s, depth);
		const fromAt = findAt(tokens, s + 1, end, depth, ['from']);
		if (fromAt < 0) continue;
		const fromEndAt = findAt(tokens, fromAt + 1, end, depth, ['where', 'group', 'order', 'having', 'limit', 'window', 'qualify', 'fetch', 'offset', 'for', 'returning', 'connect', 'start', 'prewhere', 'settings', 'format', 'into']);
		const fromEnd = fromEndAt < 0 ? end : fromEndAt;
		const items = fromItems(tokens, fromAt + 1, fromEnd, depth);

		// SELECT * (also DISTINCT *, TOP n *) over more than one table.
		let star = s + 1;
		while (isWord(tokens[star], 'distinct', 'all', 'top', 'straight_join', 'sql_no_cache', 'sql_calc_found_rows')) {
			star++;
			if (tokens[star - 1].text === 'top') star += tokens[star]?.kind === 'open' ? closeOf(tokens, star) - star + 1 : 1;
		}
		if (tokens[star]?.kind === 'op' && tokens[star].text === '*' && (tokens[star + 1]?.kind === 'comma' || star + 1 === fromAt) && items.length > 1) push({ from: tokens[star].from, to: tokens[star].to, severity: 'info', code: 'selectStarJoin' });

		// Tables added by comma or CROSS JOIN with nothing linking them.
		const extra = items.filter(item => (item.via === 'comma' || item.via === 'cross') && !correlated(tokens, item));
		if (!extra.length) continue;
		const whereAt = fromEndAt >= 0 && isWord(tokens[fromEndAt], 'where') ? fromEndAt : -1;
		const whereEnd =
			whereAt < 0
				? -1
				: (() => {
						const stop = findAt(tokens, whereAt + 1, end, depth, ['group', 'order', 'having', 'limit', 'window', 'qualify', 'fetch', 'offset', 'for', 'returning', 'connect', 'settings', 'format']);
						return stop < 0 ? end : stop;
					})();
		// A condition in the WHERE, or in the ON of a later join, links them (as far as a heuristic can tell).
		if ((whereAt >= 0 && linksColumns(tokens, whereAt + 1, whereEnd)) || items.some(item => item.via === 'join' && linksColumns(tokens, item.start, item.end))) continue;
		for (const item of extra) {
			const from = item.via === 'cross' ? tokens[item.start - 2] : tokens[item.start];
			const last = tokens[item.end - 1];
			push({ from: from.from, to: last.to, severity: item.via === 'cross' ? 'info' : 'warning', code: item.via === 'cross' ? 'crossJoin' : 'cartesian', params: { name: itemName(tokens, item) } });
		}
	}
}

function notIn(tokens: Token[], push: (issue: LintIssue) => void): void {
	for (let i = 0; i + 3 < tokens.length; i++)
		if (isWord(tokens[i], 'not') && isWord(tokens[i + 1], 'in') && tokens[i + 2].kind === 'open' && isWord(tokens[i + 3], 'select', 'with')) push({ from: tokens[i].from, to: tokens[i + 1].to, severity: 'info', code: 'notInSubquery' });
}

/** Schemas of the system catalogs; their tables are never in the connection's catalog. */
const SYSTEM_SCHEMAS = new Set(['information_schema', 'pg_catalog', 'sys', 'mysql', 'performance_schema', 'system', 'sqlite_master', 'sqlite_schema', 'sqlite_temp_master', 'temp', 'pg_temp', 'dual']);

/** Tables named after FROM, JOIN, UPDATE, INTO and DELETE FROM that the catalog does not know. */
function unknownTables(tokens: Token[], catalog: LintCatalog, local: Set<string>, push: (issue: LintIssue) => void): void {
	if (!isWord(tokens[0], 'select', 'with', 'insert', 'update', 'delete', 'merge')) return;
	const verb = verbIndex(tokens);
	const schemas = new Map(catalog.schemas.map(s => [s.name.toLowerCase(), new Set(s.tables.map(t => t.toLowerCase()))]));
	const anyTable = new Set(catalog.schemas.flatMap(s => s.tables.map(t => t.toLowerCase())));
	if (!anyTable.size) return;
	// Names declared in the statement: CTEs (`name as (`) and aliases (`table alias`, `table as alias`).
	const declared = new Set(local);
	for (let i = 0; i + 2 < tokens.length; i++) {
		if ((isWord(tokens[i]) || tokens[i].kind === 'quoted') && (isWord(tokens[i + 1], 'as') ? tokens[i + 2]?.kind === 'open' : tokens[i + 1]?.kind === 'open' && isWord(tokens[i - 1], 'with', 'recursive')))
			declared.add(tokens[i].text.toLowerCase());
		if (tokens[i].kind === 'comma' && (isWord(tokens[i + 1]) || tokens[i + 1].kind === 'quoted') && isWord(tokens[i + 2], 'as') && tokens[i + 3]?.kind === 'open') declared.add(tokens[i + 1].text.toLowerCase());
	}
	const refs: { start: number; end: number; parts: string[] }[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		const prev = tokens[i - 1];
		const starts =
			(isWord(tok, 'from') && !isWord(prev, 'distinct', 'next', 'prior', 'first', 'last', 'absolute', 'relative') && !inFunctionCall(tokens, i)) ||
			isWord(tok, 'join') ||
			(isWord(tok, 'update') && i === verb) ||
			(isWord(tok, 'into') && (isWord(prev, 'insert') || isWord(prev, 'merge')));
		if (!starts) continue;
		let j = i + 1;
		while (isWord(tokens[j], 'only', 'lateral', 'low_priority', 'ignore', 'top')) j++;
		const name = tokens[j];
		if (!name || (name.kind !== 'word' && name.kind !== 'quoted')) continue;
		const parts = [name.text];
		let end = j;
		while (tokens[end + 1]?.kind === 'dot' && (tokens[end + 2]?.kind === 'word' || tokens[end + 2]?.kind === 'quoted')) {
			parts.push(tokens[end + 2].text);
			end += 2;
		}
		// A function (`generate_series(…)`, `numbers(10)`) or a word that is no table; `insert into t (a, b)` names columns.
		if ((tokens[end + 1]?.kind === 'open' && !isWord(tok, 'into', 'update')) || (name.kind === 'word' && NOT_ALIAS.has(name.text))) continue;
		refs.push({ start: j, end, parts });
		// The alias after it.
		const after = tokens[end + 1];
		const alias = isWord(after, 'as') ? tokens[end + 2] : after;
		if (alias && (alias.kind === 'quoted' || (alias.kind === 'word' && !NOT_ALIAS.has(alias.text)))) declared.add(alias.text.toLowerCase());
	}
	for (const ref of refs) {
		const parts = ref.parts.map(p => p.toLowerCase());
		// Three-part names (database.schema.table) and quoted names with dots in them (BigQuery) are left alone.
		if (parts.length > 2 || parts.some(p => p.includes('.'))) continue;
		const [schema, table] = parts.length === 2 ? parts : [undefined, parts[0]];
		if (/^[@#]/.test(table) || table.startsWith('pg_') || table.startsWith('sqlite_') || SYSTEM_SCHEMAS.has(table)) continue;
		if (schema === undefined) {
			if (declared.has(table) || anyTable.has(table)) continue;
		} else {
			if (SYSTEM_SCHEMAS.has(schema)) continue;
			const tables = schemas.get(schema);
			// A schema the catalog does not list, or lists without tables: unknown here, not wrong.
			if (!tables?.size || tables.has(table)) continue;
		}
		push({ from: tokens[ref.start].from, to: tokens[ref.end].to, severity: 'info', code: 'unknownTable', params: { name: currentSource.slice(tokens[ref.start].from, tokens[ref.end].to) } });
	}
}

/** Where table names in statements can be checked against the catalog; elsewhere names have more parts than it lists. */
const CATALOG_DIALECTS = new Set<string>(['postgres', 'mysql', 'sqlserver', 'oracle', 'sqlite', 'duckdb', 'clickhouse', 'snowflake', 'bigquery']);

/** Tables and views the text itself creates (`create table x`, `create temp view y`), lower case. */
function createdNames(statements: Token[][]): Set<string> {
	const names = new Set<string>();
	for (const tokens of statements) {
		if (!isWord(tokens[0], 'create', 'select')) continue;
		for (let i = 0; i + 1 < tokens.length; i++) {
			if (!isWord(tokens[i], 'table', 'view') || (!isWord(tokens[0], 'create') && !isWord(tokens[i - 1], 'into'))) continue;
			let j = i + 1;
			while (isWord(tokens[j], 'if', 'not', 'exists')) j++;
			let end = j;
			while (tokens[end + 1]?.kind === 'dot' && tokens[end + 2]) end += 2;
			if (tokens[end]) names.add(tokens[end].text.toLowerCase());
			break;
		}
		// SQL Server / PostgreSQL `select … into new_table from …`.
		const into = tokens.findIndex((t, i) => isWord(t, 'into') && t.depth === 0 && i > 0);
		if (isWord(tokens[0], 'select') && into > 0 && tokens[into + 1]) names.add(tokens[into + 1].text.toLowerCase());
	}
	return names;
}

/** Warnings for `source`, sorted by position. */
export function lintSql(source: string, engine: PlatformId, catalog?: LintCatalog): LintIssue[] {
	if (!lintable(engine) || !source.trim() || source.length > LINT_SCAN_MAX) return [];
	currentSource = source;
	const issues: LintIssue[] = [];
	const push = (issue: LintIssue): void => {
		if (issues.length < ISSUES_MAX) issues.push(issue);
	};
	const statements = splitStatements(source, engine).map(s => tokenize(source, s.from, s.to, engine).filter(t => t.kind !== 'semi'));
	const created = catalog ? createdNames(statements) : new Set<string>();
	for (const tokens of statements) {
		if (!tokens.length) continue;
		noWhere(tokens, push);
		eqNull(tokens, push);
		selectLevels(tokens, push);
		notIn(tokens, push);
		if (catalog && CATALOG_DIALECTS.has(dialectOf(engine))) unknownTables(tokens, catalog, created, push);
	}
	currentSource = '';
	return issues.sort((a, b) => a.from - b.from);
}
