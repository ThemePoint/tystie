/**
 * Cypher (Neo4j, Memgraph): statement splitting, the read check behind read-only connections and the
 * protected-environment question, `$name` parameters and quoted names. Strings take backslash escapes,
 * names are quoted with backticks, comments are `//` and `/* … *\/`. `--` is a pattern, not a comment.
 */

export interface CypherStatement {
	from: number;
	to: number;
	text: string;
}

/** Index after a string or backtick name starting at `i`. */
function quotedEnd(source: string, i: number): number {
	const close = source[i];
	let j = i + 1;
	while (j < source.length) {
		if (source[j] === '\\' && close !== '`') j += 2;
		else if (source[j] === close) {
			// ``a``b``: a doubled backtick is part of the name.
			if (close === '`' && source[j + 1] === '`') j += 2;
			else return j + 1;
		} else j++;
	}
	return source.length;
}

/** Walks the code outside strings, names and comments: `visit` gets each index that is code. */
function walk(source: string, visit: (i: number) => number | void): void {
	let i = 0;
	while (i < source.length) {
		const ch = source[i];
		const next = source[i + 1];
		if (ch === '/' && next === '/') {
			const end = source.indexOf('\n', i);
			i = end < 0 ? source.length : end;
		} else if (ch === '/' && next === '*') {
			const end = source.indexOf('*/', i + 2);
			i = end < 0 ? source.length : end + 2;
		} else if (ch === "'" || ch === '"' || ch === '`') i = quotedEnd(source, i);
		else {
			const jump = visit(i);
			i = typeof jump === 'number' ? jump : i + 1;
		}
	}
}

/** Statements at top-level semicolons. */
export function splitCypher(source: string): CypherStatement[] {
	const statements: CypherStatement[] = [];
	let start = 0;
	const push = (end: number): void => {
		const raw = source.slice(start, end);
		const text = raw.trim();
		if (text && codeOf(text).trim()) {
			const from = start + raw.indexOf(text);
			statements.push({ from, to: from + text.length, text });
		}
	};
	walk(source, i => {
		if (source[i] === ';') {
			push(i);
			start = i + 1;
		}
	});
	push(source.length);
	return statements;
}

/** The text with strings, names and comments blanked out (same length), so keywords inside them don't count. */
export function codeOf(source: string): string {
	const out = source.split('');
	let last = 0;
	walk(source, i => {
		for (let j = last; j < i; j++) if (out[j] !== '\n') out[j] = ' ';
		last = i + 1;
	});
	for (let j = last; j < source.length; j++) if (out[j] !== '\n') out[j] = ' ';
	return out.join('');
}

/** Clauses and commands that change data, the schema, users or the server. */
const WRITES = new Set([
	'create',
	'merge',
	'delete',
	'detach',
	'set',
	'remove',
	'drop',
	'alter',
	'grant',
	'revoke',
	'deny',
	'terminate',
	'start',
	'stop',
	'rename',
	'foreach',
	'load',
	'enable',
	'deallocate',
	'reallocate',
	'dryrun',
	'import',
	'insert',
	'nodetach',
]);
/** Procedures that only read; any other CALL counts as a write (APOC and the like can write). */
const READ_PROCEDURES =
	/^(db\.(labels|relationshiptypes|propertykeys|indexes|constraints|info|ping|schema\.\w+|stats\.retrieve\w*|index\.fulltext\.query\w+)|dbms\.(components|listconfig|procedures|functions|showcurrentuser|queryjmx|cluster\.overview|routing\.\w+|info)|apoc\.meta\.\w+|mg\.\w+)$/i;

/**
 * Whether a statement only reads. Errs on the side of "writes": a write keyword anywhere (also in a
 * subquery) or a procedure not known to read makes it one. Property names (`n.set`), labels (`:Create`),
 * parameters (`$delete`) and map keys (`{remove: 1}`) are not keywords.
 */
export function isCypherRead(sql: string): boolean {
	const code = codeOf(sql);
	const words = /[A-Za-z_][A-Za-z0-9_]*/g;
	let m: RegExpExecArray | null;
	while ((m = words.exec(code))) {
		const word = m[0].toLowerCase();
		const before = code.slice(0, m.index).trimEnd().slice(-1);
		const after = code.slice(m.index + m[0].length).trimStart()[0];
		if (before === '.' || before === '$' || before === ':' || after === ':') continue;
		if (WRITES.has(word)) return false;
		if (word === 'call') {
			const rest = code.slice(m.index + 4);
			if (/^\s*\{/.test(rest)) continue;
			const name = /^\s*([A-Za-z_][\w]*(?:\s*\.\s*[A-Za-z_`][\w]*)*)/.exec(rest)?.[1]?.replace(/\s+/g, '');
			if (!name || !READ_PROCEDURES.test(name)) return false;
		}
	}
	return true;
}

/** A `$name` parameter in a statement (also `$0`). */
export interface CypherParamRef {
	name: string;
	from: number;
	to: number;
}

/** The `$name` parameters of a statement, in order (a name can appear more than once). */
export function findCypherParams(sql: string): CypherParamRef[] {
	const refs: CypherParamRef[] = [];
	walk(sql, i => {
		if (sql[i] !== '$') return;
		const m = /^\$([A-Za-z_][A-Za-z0-9_]*|\d{1,4})/.exec(sql.slice(i));
		if (!m || /[A-Za-z0-9_]/.test(sql[i - 1] ?? '')) return;
		refs.push({ name: `$${m[1]}`, from: i, to: i + m[0].length });
		return i + m[0].length;
	});
	return refs;
}

/** A label, relationship type or property name as Cypher writes it: bare when it can be, else in backticks. */
export const cypherName = (name: string): string => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name.replace(/`/g, '``')}\``);

/** A string literal. */
export const cypherString = (value: string): string => `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** Cypher function that reads a temporal value back from its text (`date('2024-05-01')`). */
const TEMPORAL: Record<string, string> = { Date: 'date', DateTime: 'datetime', LocalDateTime: 'localdatetime', Time: 'time', LocalTime: 'localtime', Duration: 'duration' };

/**
 * A condition on one property of the label page's element (`n`, or `r` for relationships), for "filter by
 * this value": `n.name = 'Alice'`, `n.born = 1985`, `n.email IS NULL`. `_id` is the element's id.
 */
export function cypherCondition(variable: string, name: string, value: string | null | undefined, type?: string, negate: boolean = false): string {
	if (value === null || value === undefined) return `${name === '_id' ? `elementId(${variable})` : `${variable}.${cypherName(name)}`} IS ${negate ? 'NOT ' : ''}NULL`;
	// Ids: elementIds (Neo4j 5) are text, Memgraph's and Neo4j 4's are numbers.
	if (name === '_id') return /^\d+$/.test(value) ? `id(${variable}) ${negate ? '<>' : '='} ${value}` : `elementId(${variable}) ${negate ? '<>' : '='} ${cypherString(value)}`;
	const target = `${variable}.${cypherName(name)}`;
	const numeric = (type === 'Integer' || type === 'Float') && /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(value.trim());
	const literal = numeric ? value.trim() : type === 'Boolean' && /^(true|false)$/i.test(value.trim()) ? value.trim().toLowerCase() : type && TEMPORAL[type] ? `${TEMPORAL[type]}(${cypherString(value)})` : cypherString(value);
	return `${target} ${negate ? '<>' : '='} ${literal}`;
}

/** What "open in console" starts with for a label (`Person`) or relationship type (`[KNOWS]`). */
export function cypherMatchAll(table: string, limit: number = 25): string {
	const type = /^\[(.+)\]$/s.exec(table)?.[1];
	return type ? `MATCH p = ()-[r:${cypherName(type)}]->() RETURN p LIMIT ${limit}` : `MATCH (n:${cypherName(table)}) RETURN n LIMIT ${limit}`;
}
