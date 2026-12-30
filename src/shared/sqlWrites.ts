import type { PlatformId } from './platforms';
import { dialectOf, isSqlPlatform } from './platforms';
import { isReadStatement } from './sqlStatements';
import { analyzeMongoWrite } from './mongoWrites';
import { analyzeCypherWrite } from './cypherWrites';
import { analyzeRedisWrite } from './redisWrites';
import { analyzeMemcachedWrite } from './kvStore';
import { gridCommand, parseGridCommand } from './gridCommands';
import { analyzeVectorWrite, isVectorEngine } from './vectorRequests';
import { analyzeRestSql, analyzeRestWrite, isRestEngine } from './restRequests';
import { parseSearchStatement } from './searchRequests';

/**
 * What a console statement changes, for the safety checks before it runs (UPDATE / DELETE without
 * WHERE, TRUNCATE, DROP, how many rows an UPDATE / DELETE would change). Works on tokens: strings,
 * quoted names, comments and dollar-quoted bodies never count, and a WHERE inside parentheses (a
 * subquery, a CTE) is not the statement's own.
 */
export interface WriteCheck {
	/** `flush`: Redis FLUSHDB / FLUSHALL. `command`: a server command that changes no data but asks anyway (CONFIG SET, SHUTDOWN, …). */
	kind: 'update' | 'delete' | 'truncate' | 'drop' | 'insert' | 'merge' | 'flush' | 'command' | 'other';
	/** UPDATE / DELETE without a WHERE of its own: every row of the table (MongoDB: an empty filter, Cypher: MATCH without WHERE, Redis: every key). */
	unfiltered: boolean;
	/** The table as written (`public.users`, `TABLE users` for DROP), for the question. MongoDB: the collection, Cypher: label or pattern, Redis: the setting. */
	target?: string;
	/** A read-only `select count(*)` with the statement's own table and WHERE (none: the whole table); only for simple forms. Other consoles: their own read (countDocuments, RETURN count(*), DBSIZE). */
	countSql?: string;
	/** `LIMIT n` (MySQL, SQLite): at most this many rows change. */
	limit?: number;
	/** Changes rows (INSERT, UPDATE, DELETE, MERGE, writable CTEs): what a held transaction is for. */
	dml: boolean;
	/** Not SQL: the console language, for the wording of the question. */
	lang?: 'mongo' | 'cypher' | 'redis' | 'kv' | 'vector' | 'bigtable';
	/** The operation as written (deleteMany, DETACH DELETE, FLUSHDB, CONFIG SET, …). */
	op?: string;
	/** How the count is read from countSql's result: its first cell (default), or the keys summed over INFO keyspace. */
	countRead?: 'first' | 'keyspace' | 'curr_items' | 'rows';
	/** A read that names the target when the statement does not (Redis: the console's database, MongoDB: the current database). */
	targetSql?: string;
	/** Cypher: what MATCH finds. `all`: every node, `label`: every node with the label in `target`, `pattern`: every match of `target`. */
	scope?: 'all' | 'label' | 'pattern';
	/** What is counted: documents (MongoDB), nodes or relationships (Cypher), keys (Redis). */
	unit?: 'document' | 'node' | 'relationship' | 'key' | 'point' | 'row';
}

interface Token {
	kind: 'word' | 'sym' | 'str' | 'ident' | 'num';
	/** Words lowercased; everything else as written. */
	text: string;
	from: number;
	to: number;
	/** Parentheses around the token. */
	depth: number;
}

const DML = new Set(['insert', 'update', 'delete', 'merge', 'replace', 'upsert']);
const MAIN_VERBS = new Set(['select', 'insert', 'update', 'delete', 'merge', 'values', 'table', 'replace', 'upsert']);

/** The statement's tokens, without comments. */
function tokenize(sql: string, engine: PlatformId): Token[] {
	const dialect = dialectOf(engine);
	const backslashStrings = dialect === 'mysql' || dialect === 'clickhouse' || dialect === 'bigquery' || dialect === 'databricks';
	const tokens: Token[] = [];
	let depth = 0;
	let i = 0;
	const push = (kind: Token['kind'], from: number, to: number, text = sql.slice(from, to)): void => void tokens.push({ kind, text, from, to, depth });
	while (i < sql.length) {
		const ch = sql[i];
		const next = sql[i + 1];
		if (/\s/.test(ch)) i++;
		else if (ch === '-' && next === '-') i = lineEnd(sql, i);
		else if (ch === '#' && dialect === 'mysql') i = lineEnd(sql, i);
		else if (ch === '/' && next === '*') i = blockCommentEnd(sql, i, dialect === 'postgres');
		else if (ch === "'") {
			// PostgreSQL's E'…' strings escape with a backslash.
			const escaped = backslashStrings || (dialect === 'postgres' && /[eE]$/.test(sql.slice(0, i)) && !/[\w$]/.test(sql[i - 2] ?? ''));
			const end = quoteEnd(sql, i, "'", escaped);
			push('str', i, end);
			i = end;
		} else if (ch === '"' || ch === '`') {
			const end = quoteEnd(sql, i, ch, backslashStrings && ch === '"');
			push('ident', i, end);
			i = end;
		} else if (ch === '[' && dialect === 'sqlserver') {
			const end = quoteEnd(sql, i, ']', false);
			push('ident', i, end);
			i = end;
		} else if (ch === '$' && (dialect === 'postgres' || dialect === 'snowflake' || dialect === 'duckdb') && /^\$[A-Za-z_]?[A-Za-z0-9_]*\$/.test(sql.slice(i))) {
			const tag = /^\$[A-Za-z_]?[A-Za-z0-9_]*\$/.exec(sql.slice(i))![0];
			const close = sql.indexOf(tag, i + tag.length);
			const end = close < 0 ? sql.length : close + tag.length;
			push('str', i, end);
			i = end;
		} else if (/[\p{L}_]/u.test(ch)) {
			const word = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(sql.slice(i))![0];
			push('word', i, i + word.length, word.toLowerCase());
			i += word.length;
		} else if (/\d/.test(ch)) {
			const num = /^\d+(\.\d+)?/.exec(sql.slice(i))![0];
			push('num', i, i + num.length);
			i += num.length;
		} else if (ch === '(') {
			push('sym', i, i + 1);
			depth++;
			i++;
		} else if (ch === ')') {
			depth = Math.max(0, depth - 1);
			push('sym', i, i + 1);
			i++;
		} else {
			push('sym', i, i + 1);
			i++;
		}
	}
	return tokens;
}

function lineEnd(sql: string, i: number): number {
	const end = sql.indexOf('\n', i);
	return end < 0 ? sql.length : end;
}

/** PostgreSQL nests block comments. */
function blockCommentEnd(sql: string, i: number, nested: boolean): number {
	let level = 0;
	let j = i;
	while (j < sql.length) {
		if (sql[j] === '/' && sql[j + 1] === '*') {
			level++;
			j += 2;
			if (!nested && level > 1) level = 1;
		} else if (sql[j] === '*' && sql[j + 1] === '/') {
			level--;
			j += 2;
			if (level === 0) return j;
		} else j++;
	}
	return sql.length;
}

function quoteEnd(sql: string, i: number, close: string, backslash: boolean): number {
	let j = i + 1;
	while (j < sql.length) {
		if (backslash && sql[j] === '\\') j += 2;
		else if (sql[j] === close) {
			if (sql[j + 1] === close) j += 2;
			else return j + 1;
		} else j++;
	}
	return sql.length;
}

const NOTHING: WriteCheck = { kind: 'other', unfiltered: false, dml: false };

/** What `sql` (one statement) changes; `other` for reads and anything not checked. MongoDB, Cypher and Redis: see their own analyzers. */
export function analyzeWrite(sql: string, engine: PlatformId): WriteCheck {
	// The other console languages have analyzers of their own.
	const dialect = dialectOf(engine);
	if (dialect === 'mongodb') return isReadStatement(sql, engine) ? NOTHING : analyzeMongoWrite(sql);
	if (dialect === 'cypher') return isReadStatement(sql, engine) ? NOTHING : analyzeCypherWrite(sql);
	if (dialect === 'redis') return isReadStatement(sql, engine) ? NOTHING : analyzeRedisWrite(sql);
	if (engine === 'memcached') return isReadStatement(sql, engine) ? NOTHING : analyzeMemcachedWrite(sql);
	// Qdrant, Weaviate, Milvus, Chroma: dropping and deleting by filter, counted with the platform's own count.
	if (isVectorEngine(engine)) return analyzeVectorWrite(sql, engine);
	// Meilisearch, Typesense, Solr, CouchDB: dropping and deleting (by request or their small SQL), counted first.
	if (isRestEngine(engine)) {
		if (isReadStatement(sql, engine)) return NOTHING;
		const request = parseSearchStatement(sql);
		return request.kind === 'rest' ? analyzeRestWrite(sql, engine) : analyzeRestSql(request.sql);
	}
	// Hazelcast and Ignite: clear() empties the whole structure (counted with size() first), destroy() drops it.
	const grid = dialect === 'hazelcast' || dialect === 'ignite' ? parseGridCommand(sql) : null;
	if (grid) {
		const target = `${grid.kind}(${JSON.stringify(grid.name)})`;
		if (grid.op === 'clear') return { kind: 'delete', unfiltered: true, target, countSql: gridCommand(grid.kind, grid.name, 'size'), dml: false };
		return grid.op === 'destroy' ? { kind: 'drop', unfiltered: false, target, dml: false } : NOTHING;
	}
	if (!isSqlPlatform(engine) || dialectOf(engine) === 'opensearch' || isReadStatement(sql, engine)) return NOTHING;
	const tokens = tokenize(sql, engine);
	const top = tokens.filter(t => t.depth === 0 && !(t.kind === 'sym' && (t.text === '(' || t.text === ')')));
	const firstWord = top.find(t => t.kind === 'word');
	if (!firstWord) return NOTHING;
	let main = top.indexOf(firstWord);
	// WITH …: the statement after the CTEs (their bodies are in parentheses).
	if (firstWord.text === 'with') {
		main = top.findIndex((t, i) => i > main && t.kind === 'word' && MAIN_VERBS.has(t.text));
		if (main < 0) return { ...NOTHING, dml: true };
	}
	const verb = top[main].text;
	const dml = DML.has(verb) || firstWord.text === 'with';
	const rest = top.slice(main + 1);
	const isWord = (t: Token | undefined, ...words: string[]): boolean => !!t && t.kind === 'word' && words.includes(t.text);
	/** The text from `from` up to `to` (exclusive), without comments or a semicolon at its end. */
	const slice = (from: Token | undefined, to: Token | undefined): string => {
		if (!from) return '';
		const limit = to ? to.from : sql.length;
		const last = tokens.filter(t => t.from >= from.from && t.to <= limit && !(t.kind === 'sym' && t.text === ';')).pop();
		return last ? sql.slice(from.from, last.to).trim() : '';
	};
	// Only the plain forms are counted; WITH, joins, USING / FROM lists and TOP are left to the question.
	const simple = (target: Token[]): boolean => firstWord.text !== 'with' && target.length > 0 && !target.some(t => (t.kind === 'sym' && t.text === ',') || isWord(t, 'join', 'top'));

	if (verb === 'truncate') {
		const start = isWord(rest[0], 'table') ? 1 : 0;
		return { kind: 'truncate', unfiltered: true, target: slice(rest[start], undefined), dml: false };
	}
	if (verb === 'drop') return { kind: 'drop', unfiltered: false, target: slice(rest[0], undefined), dml: false };
	if (verb === 'insert' || verb === 'replace' || verb === 'upsert') return { kind: 'insert', unfiltered: false, dml: true };
	if (verb === 'merge') return { kind: 'merge', unfiltered: false, dml: true };
	if (verb !== 'update' && verb !== 'delete') return { ...NOTHING, dml };

	let j = 0;
	// Modifiers before the table: MySQL's LOW_PRIORITY / QUICK / IGNORE, SQLite's OR REPLACE.
	while (isWord(rest[j], 'low_priority', 'quick', 'ignore')) j++;
	if (isWord(rest[j], 'or') && rest[j + 1]?.kind === 'word') j += 2;
	const where = rest.findIndex(t => isWord(t, 'where'));
	const ends = (t: Token): boolean => isWord(t, 'returning', 'order', 'limit', 'option', 'output');
	let targetFrom = j;
	let targetTo: number;
	let complex = isWord(rest[j], 'top');
	if (verb === 'update') {
		targetTo = rest.findIndex(t => isWord(t, 'set'));
		if (targetTo < 0) return { kind: 'update', unfiltered: false, dml: true };
		// UPDATE … SET … FROM … (PostgreSQL, SQL Server) joins other tables.
		if (rest.slice(targetTo, where < 0 ? undefined : where).some(t => isWord(t, 'from'))) complex = true;
	} else {
		if (isWord(rest[j], 'from')) targetFrom = j + 1;
		// `DELETE t1 FROM t1 JOIN …` (MySQL, SQL Server) deletes through a join.
		else if (rest.slice(j, where < 0 ? undefined : where).some(t => isWord(t, 'from'))) complex = true;
		const stop = rest.findIndex((t, i) => i >= targetFrom && (isWord(t, 'where', 'using') || ends(t)));
		targetTo = stop < 0 ? rest.length : stop;
		if (isWord(rest[targetTo], 'using')) complex = true;
	}
	const targetTokens = rest.slice(targetFrom, targetTo);
	const target = slice(targetTokens[0], rest[targetTo]);
	// MySQL / SQLite: `LIMIT n` caps the rows changed.
	const limitAt = rest.findIndex((t, i) => i > Math.max(where, targetTo) && isWord(t, 'limit'));
	const limit = limitAt >= 0 && rest[limitAt + 1]?.kind === 'num' ? Number(rest[limitAt + 1].text) : undefined;
	const capped = limit !== undefined && Number.isFinite(limit) ? { limit } : {};
	// Every row: counted as a whole where the form is simple.
	if (where < 0) return { kind: verb, unfiltered: true, target, dml: true, ...capped, ...(!complex && simple(targetTokens) && target ? { countSql: `select count(*) from ${target}` } : {}) };
	if (isWord(rest[where + 1], 'current') && isWord(rest[where + 2], 'of')) return { kind: verb, unfiltered: false, target, dml: true };
	const whereEnd = rest.findIndex((t, i) => i > where && ends(t));
	const condition = slice(
		tokens.find(t => t.from > rest[where].from),
		whereEnd < 0 ? undefined : rest[whereEnd],
	);
	const countable = !complex && simple(targetTokens) && !!condition;
	return {
		kind: verb,
		unfiltered: false,
		target,
		dml: true,
		...(countable ? { countSql: `select count(*) from ${target} where ${condition}` } : {}),
		...capped,
	};
}

/** Platforms where tystie can hold a transaction open on a connection of its own (see main/drivers/transactions). */
export const canHoldTransaction = (engine: PlatformId): boolean => dialectOf(engine) === 'postgres';

/** BEGIN, COMMIT, ROLLBACK, …: a held transaction is ended with its buttons, not by a statement. */
export function isTransactionControl(sql: string, engine: PlatformId): boolean {
	const words = tokenize(sql, engine)
		.filter(t => t.kind === 'word')
		.slice(0, 3)
		.map(t => t.text);
	const [a, b] = words;
	if (a === 'rollback') return b !== 'to';
	if (a === 'start') return b === 'transaction';
	if (a === 'prepare') return b === 'transaction';
	if (a === 'commit') return true;
	return a === 'begin' || a === 'end' || a === 'abort';
}

/** PostgreSQL statements that refuse to run inside a transaction block (and would abort the one held). */
export function cannotRunInTransaction(sql: string, engine: PlatformId): boolean {
	const words = tokenize(sql, engine)
		.filter(t => t.kind === 'word' && t.depth === 0)
		.map(t => t.text);
	const [a, b] = words;
	if (a === 'vacuum' || (a === 'alter' && b === 'system')) return true;
	if ((a === 'create' || a === 'drop') && (b === 'database' || b === 'tablespace')) return true;
	// CREATE / DROP INDEX CONCURRENTLY, REINDEX … CONCURRENTLY.
	return (a === 'create' || a === 'drop' || a === 'reindex') && words.slice(0, 6).includes('concurrently');
}
