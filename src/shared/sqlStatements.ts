import type { PlatformId } from './platforms';
import { dialectOf } from './platforms';
import { isSearchRead, splitSearchStatements } from './searchRequests';
import { isRestEngine, isRestRead } from './restRequests';
import { isCypherRead, splitCypher } from './cypher';
import { isFirestoreRead } from './firestoreQuery';
import { isTimeSeriesRead, splitTimeSeries, tsDialect } from './timeseries';
import { isMemcachedRead } from './kvStore';
import { isClusterCommand, parseGridCommand } from './gridCommands';
import { isVectorEngine, isVectorRead, splitVectorStatements } from './vectorRequests';

export interface Statement {
	from: number;
	to: number;
	text: string;
}

/**
 * Splits a script at top-level semicolons, skipping those inside strings, quoted names, comments and
 * PostgreSQL dollar quotes. SQL Server's `go` on a line of its own separates batches as well.
 */
export function splitStatements(source: string, engine: PlatformId): Statement[] {
	if (dialectOf(engine) === 'redis' || dialectOf(engine) === 'kvstore') return redisLines(source);
	// OpenSearch: Dev Tools requests (a method line and a JSON body) besides SQL.
	if (dialectOf(engine) === 'opensearch' || dialectOf(engine) === 'rest') return splitSearchStatements(source);
	// Vector databases: the same requests (and Weaviate's GraphQL), see vectorRequests.
	if (dialectOf(engine) === 'vector') return splitVectorStatements(source);
	// Cypher: `//` comments, and `--` is a pattern (`(a)--(b)`), not a comment.
	if (dialectOf(engine) === 'cypher') return splitCypher(source);
	// InfluxDB (a Flux script is one statement, InfluxQL and SQL split at semicolons) and PromQL (blank lines).
	if (dialectOf(engine) === 'influxdb' || dialectOf(engine) === 'prometheus' || dialectOf(engine) === 'loki') {
		const own = splitTimeSeries(source, tsDialect(dialectOf(engine)));
		if (own) return own;
	}
	const statements: Statement[] = [];
	let start = 0;
	let i = 0;
	const push = (end: number, next: number): void => {
		const raw = source.slice(start, end);
		const text = raw.trim();
		if (text) {
			const from = start + raw.indexOf(text);
			statements.push({ from, to: from + text.length, text });
		}
		start = next;
	};
	const dialect = dialectOf(engine);
	/** MongoDB and Firestore consoles are JavaScript-like: `//` comments, brackets, a new `db.` line starts a statement. */
	const js = dialect === 'mongodb' || dialect === 'firestore';
	/** Bracket depth (MongoDB): a line starting with `db.` inside a document does not start a statement. */
	let depth = 0;
	/** Oracle PL/SQL (CREATE PROCEDURE …, BEGIN … END;) has semicolons inside; it ends at a `/` line. */
	const inPlsql = (): boolean => dialect === 'oracle' && /^\s*(create\s+(or\s+replace\s+)?((non)?editionable\s+)?(procedure|function|trigger|package|type)\b|begin\b|declare\b)/i.test(source.slice(start, i));
	while (i < source.length) {
		const ch = source[i];
		const next = source[i + 1];
		if (js && ch === '/' && next === '/') {
			i = lineEnd(source, i);
		} else if (js && (ch === '(' || ch === '[' || ch === '{')) {
			depth++;
			i++;
		} else if (js && (ch === ')' || ch === ']' || ch === '}')) {
			depth = Math.max(0, depth - 1);
			i++;
		} else if (
			js &&
			depth === 0 &&
			isLineStart(source, i) &&
			i > start &&
			/^(db\s*[.[]|show\s|use\s)/.test(source.slice(i)) &&
			source
				.slice(start, i)
				.replace(/\/\/[^\n]*/g, '')
				.trim() &&
			!/\.\s*$/.test(source.slice(start, i))
		) {
			// mongosh statements need no semicolon: a new `db.…` line at the top level starts the next one.
			push(i, i);
		} else if (ch === '-' && next === '-' && !js) {
			i = lineEnd(source, i);
		} else if (ch === '#' && dialectOf(engine) === 'mysql') {
			i = lineEnd(source, i);
		} else if (ch === '/' && next === '*') {
			const end = source.indexOf('*/', i + 2);
			i = end < 0 ? source.length : end + 2;
		} else if (ch === "'" || ch === '"' || ch === '`') {
			i = quoteEnd(source, i, ch, (dialect === 'mysql' || dialect === 'clickhouse' || dialect === 'bigquery' || dialect === 'databricks' || dialect === 'firestore') && ch !== '`');
		} else if (ch === '[' && dialectOf(engine) === 'sqlserver') {
			i = quoteEnd(source, i, ']', false);
		} else if (ch === '$' && (dialect === 'postgres' || dialect === 'snowflake' || dialect === 'duckdb')) {
			const tag = /^\$[A-Za-z_]?[A-Za-z0-9_]*\$/.exec(source.slice(i))?.[0];
			if (tag) {
				const end = source.indexOf(tag, i + tag.length);
				i = end < 0 ? source.length : end + tag.length;
			} else i++;
		} else if (ch === ';' && !inPlsql()) {
			push(i, i + 1);
			i++;
		} else if (dialect === 'oracle' && ch === '/' && isLineStart(source, i) && /^\/\s*$/.test(source.slice(i, lineEnd(source, i)))) {
			push(i, lineEnd(source, i));
			i = lineEnd(source, i);
		} else if (dialectOf(engine) === 'sqlserver' && /^go\s*$/im.test(source.slice(i, lineEnd(source, i))) && isLineStart(source, i)) {
			push(i, lineEnd(source, i));
			i = lineEnd(source, i);
		} else i++;
	}
	push(source.length, source.length);
	return statements;
}

/** Redis: every line is a command; lines starting with # are comments. */
function redisLines(source: string): Statement[] {
	const statements: Statement[] = [];
	let from = 0;
	for (const line of source.split('\n')) {
		const text = line.trim();
		if (text && !text.startsWith('#')) {
			const start = from + line.indexOf(text);
			statements.push({ from: start, to: start + text.length, text });
		}
		from += line.length + 1;
	}
	return statements;
}

/** Redis commands that only read (production confirmation, "load more", export). */
const REDIS_READS = new Set(
	'get mget getrange strlen exists type ttl pttl expiretime keys scan randomkey dbsize hget hmget hgetall hkeys hvals hlen hexists hscan hstrlen hrandfield lrange lindex llen lpos smembers sismember smismember scard srandmember sscan sinter sunion sdiff zrange zrangebyscore zrangebylex zrevrange zrevrangebyscore zscore zmscore zrank zrevrank zcard zcount zlexcount zscan xrange xrevrange xlen xread xinfo json.get json.type json.objkeys json.arrlen json.strlen info ping echo time lastsave memory object dump bitcount getbit pfcount geopos geodist georadius_ro geosearch select command slowlog lolwut'.split(
		' ',
	),
);

/** MongoDB shell methods that only read. */
const MONGO_READS = new Set(['find', 'findOne', 'aggregate', 'count', 'countDocuments', 'estimatedDocumentCount', 'distinct', 'getIndexes', 'indexes', 'stats', 'getName', 'getCollectionNames', 'getCollectionInfos', 'version', 'serverStatus']);

/** For a mongosh statement (`db.…`, `show …`, `use …`) whether it only reads; `null` for anything else. */
function isMongoRead(text: string): boolean | null {
	const code = text.replace(/\/\/[^\n]*/g, '').trim();
	if (/^(show|use)\s/i.test(code)) return true;
	if (!/^db\s*[.[]/.test(code)) return null;
	// The collection's (or db's) method: the first call after `db.<name>` / `db.getCollection(…)`.
	const call = /^db\s*(?:\.\s*getCollection\s*\([^)]*\)|\[[^\]]*\]|(?:\.\s*[\w$]+)+?)\s*\.\s*([\w$]+)\s*\(/.exec(code) ?? /^db\s*\.\s*([\w$]+)\s*\(/.exec(code);
	const method = call?.[1] ?? '';
	if (method === 'runCommand' || method === 'adminCommand') return false;
	return MONGO_READS.has(method) && !/\$(out|merge)\b/.test(code);
}

/** Inside a query, these make it write (writable CTEs, `select … into`, `for update` locks). */
const WRITES_IN_QUERY = /\b(insert|update|delete|merge|into)\b/i;
const QUERIES = new Set(['select', 'with', 'values', 'table']);
const OTHER_READS = new Set(['show', 'describe', 'desc', 'use']);

/** Text without comments, literals and quoted names, so keywords inside them don't count. */
function codeOnly(sql: string): string {
	return sql
		.replace(/--[^\n]*/g, ' ')
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/'(?:[^']|'')*'/g, "''")
		.replace(/"(?:[^"]|"")*"/g, '""')
		.replace(/`[^`]*`/g, '``')
		.replace(/\[[^\]]*\]/g, '[]')
		.replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, "''");
}

/**
 * Whether a statement only reads. Errs on the side of "writes": whatever is not clearly a read counts
 * as one (asks before running on production, refused on read-only connections). Functions called by a
 * select can still write; no client can see that.
 */
export function isReadStatement(sql: string, engine?: PlatformId): boolean {
	if (engine && dialectOf(engine) === 'kvstore') return isMemcachedRead(sql);
	if (engine && dialectOf(engine) === 'redis') return REDIS_READS.has((/^\s*([\w.]+)/.exec(sql)?.[1] ?? '').toLowerCase());
	// OpenSearch requests by method and endpoint; its SQL (also in a SQL endpoint's body) like any SQL.
	if (engine && dialectOf(engine) === 'opensearch') return isSearchRead(sql, text => isReadStatement(text));
	// Meilisearch, Typesense, Solr, CouchDB: requests by method and endpoint, their small SQL like any SQL.
	if (engine && isRestEngine(engine)) return isRestRead(sql, engine, text => isReadStatement(text));
	if (engine && dialectOf(engine) === 'cypher') return isCypherRead(sql);
	if (engine && isVectorEngine(engine)) return isVectorRead(sql, engine);
	if (engine && dialectOf(engine) === 'firestore') return isFirestoreRead(sql);
	if (engine && (dialectOf(engine) === 'influxdb' || dialectOf(engine) === 'prometheus' || dialectOf(engine) === 'loki')) return isTimeSeriesRead(sql, tsDialect(dialectOf(engine)));
	// Hazelcast and Ignite structure commands (see gridCommands): only size() reads.
	const grid = engine && (dialectOf(engine) === 'hazelcast' || dialectOf(engine) === 'ignite') ? parseGridCommand(sql) : null;
	if (grid) return grid.op === 'size';
	if (engine && (dialectOf(engine) === 'hazelcast' || dialectOf(engine) === 'ignite') && isClusterCommand(sql)) return true;
	const mongo = isMongoRead(sql);
	if (mongo !== null) return mongo;
	const code = codeOnly(sql)
		.trim()
		.replace(/^\(+\s*/, '');
	const first = (/^[A-Za-z]+/.exec(code)?.[0] ?? '').toLowerCase();
	if (QUERIES.has(first)) return !WRITES_IN_QUERY.test(code);
	// `explain analyze` runs the statement it explains.
	if (first === 'explain') return !/\banaly[sz]e\b/i.test(code) || !WRITES_IN_QUERY.test(code);
	if (first === 'pragma') return !code.includes('=');
	return OTHER_READS.has(first);
}

/** The statement the cursor is in, or the one just before it (cursor after its semicolon). */
export function statementAt(source: string, engine: PlatformId, pos: number): Statement | undefined {
	const statements = splitStatements(source, engine);
	return statements.find(s => pos >= s.from && pos <= s.to) ?? [...statements].reverse().find(s => s.to <= pos) ?? statements[0];
}

export function lineEnd(source: string, i: number): number {
	const end = source.indexOf('\n', i);
	return end < 0 ? source.length : end;
}

function isLineStart(source: string, i: number): boolean {
	const before = source.slice(source.lastIndexOf('\n', i - 1) + 1, i);
	return before.trim() === '';
}

/** Index after the closing quote; a doubled quote is an escaped one, `\` escapes in MySQL strings. */
export function quoteEnd(source: string, i: number, close: string, backslash: boolean): number {
	let j = i + 1;
	while (j < source.length) {
		if (backslash && source[j] === '\\') j += 2;
		else if (source[j] === close) {
			if (source[j + 1] === close) j += 2;
			else return j + 1;
		} else j++;
	}
	return source.length;
}

/**
 * The row count a statement limits itself to: `LIMIT n` (also `LIMIT offset, n` and `LIMIT n OFFSET m`)
 * or `FETCH FIRST n ROWS ONLY` at its end, or `SELECT TOP n` at its start. Undefined: none, or only
 * inside a subquery.
 */
export function statementLimit(sql: string): number | undefined {
	const code = sql
		.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, ' ')
		.trim()
		.replace(/;\s*$/, '')
		.trim();
	const limit = /\blimit\s+(\d+)(?:\s*,\s*(\d+)|\s+offset\s+\d+)?$/i.exec(code);
	const fetch = /\bfetch\s+(?:first|next)\s+(\d+)\s+rows?\s+(?:only|with\s+ties)$/i.exec(code);
	const top = /^select\s+(?:distinct\s+)?top\s*\(?\s*(\d+)\s*\)?(?!\s*percent)/i.exec(code);
	const n = limit ? Number(limit[2] ?? limit[1]) : fetch ? Number(fetch[1]) : top ? Number(top[1]) : undefined;
	return n !== undefined && Number.isSafeInteger(n) ? n : undefined;
}
