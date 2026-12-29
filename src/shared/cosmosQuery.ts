/**
 * Cosmos DB SQL as tystie runs it (see main/drivers/cosmosdb). A Cosmos query runs against one
 * container and its FROM only names an alias, so the console reads the container from the FROM:
 * `SELECT * FROM orders o WHERE o.total > @min` runs on the container `orders`. Names that are no
 * identifier (`order-items`) are written in backticks and become `root` before the query is sent.
 * With a single container in the database, any alias works (`SELECT * FROM c`).
 */

/** The alias of the data view's queries (`c.status = 'open'` in its filter). */
export const COSMOS_ALIAS = 'c';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Words that can not name the container in FROM without backticks. */
const KEYWORDS = new Set(
	'select from where order by group having value top offset limit join in and or not as asc desc between exists array true false null undefined distinct like escape is'.split(' '),
);

/** A container as written after FROM: bare where Cosmos takes it, else in backticks. */
export const cosmosContainer = (name: string): string => (IDENT.test(name) && !KEYWORDS.has(name.toLowerCase()) ? name : `\`${name.replace(/`/g, '')}\``);

/** A property of the data view's alias: `c["total"]` (any name works in brackets). */
export const cosmosProperty = (name: string): string => `${COSMOS_ALIAS}[${JSON.stringify(name)}]`;

/** Where the first FROM outside parentheses and strings ends (after its spaces); null when there is none. */
function topLevelFrom(sql: string): number | null {
	let depth = 0;
	for (let i = 0; i < sql.length; i++) {
		const ch = sql[i];
		if (ch === "'" || ch === '"') {
			for (i++; i < sql.length && sql[i] !== ch; i++) if (sql[i] === '\\') i++;
		} else if (ch === '-' && sql[i + 1] === '-') {
			while (i < sql.length && sql[i] !== '\n') i++;
		} else if (ch === '(' || ch === '[') depth++;
		else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
		else if (depth === 0 && /[fF]/.test(ch) && !/[A-Za-z0-9_]/.test(sql[i - 1] ?? '') && /^from\s/i.test(sql.slice(i, i + 5))) {
			let at = i + 4;
			while (at < sql.length && /\s/.test(sql[at])) at++;
			return at;
		}
	}
	return null;
}

/**
 * The container a console statement reads, and the statement as Cosmos takes it. Throws with a
 * message for the user when the FROM names no container of the database.
 */
export function cosmosFrom(sql: string, containers: string[]): { container: string; sql: string } {
	const at = topLevelFrom(sql);
	const only = containers.length === 1 ? containers[0] : undefined;
	const hint = containers.length ? ` Containers here: ${containers.slice(0, 8).join(', ')}${containers.length > 8 ? ', …' : ''}` : ' This database has no containers yet.';
	if (at === null) {
		if (only) return { container: only, sql };
		throw new Error(`Name the container after FROM, e.g. SELECT * FROM orders o.${hint}`);
	}
	const rest = sql.slice(at);
	const m = /^`([^`]+)`/.exec(rest) ?? /^([A-Za-z0-9_][A-Za-z0-9_-]*)/.exec(rest);
	if (!m) {
		if (only) return { container: only, sql };
		throw new Error(`Name the container after FROM, e.g. SELECT * FROM orders o.${hint}`);
	}
	const name = m[1];
	const quoted = m[0].startsWith('`');
	const match = containers.find(c => c === name) ?? containers.find(c => c.toLowerCase() === name.toLowerCase());
	if (!match) {
		// `FROM c` (or `FROM root`) on a database with one container: the usual way to write it.
		if (only && !quoted && IDENT.test(name)) return { container: only, sql };
		throw new Error(`There is no container ${name} in this database.${hint}`);
	}
	const bare = !quoted && IDENT.test(name) && !KEYWORDS.has(name.toLowerCase());
	return { container: match, sql: bare ? sql : `${sql.slice(0, at)}root${sql.slice(at + m[0].length)}` };
}

/** A property path: `c.total`, `c["first name"]`, `o.address.city`. */
const PATH = String.raw`[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\["(?:[^"\\]|\\.)*"\]|\['(?:[^'\\]|\\.)*'\])+`;
const IS_NULL = new RegExp(String.raw`(${PATH})\s+is\s+(not\s+)?null\b`, 'gi');

/**
 * `x is null` and `x is not null` (what the data view's "filter by NULL" writes) as Cosmos says it:
 * a missing field counts as NULL there too.
 */
export function cosmosNulls(sql: string): string {
	return sql.replace(IS_NULL, (_m, path: string, not?: string) => (not ? `(IS_DEFINED(${path}) AND NOT IS_NULL(${path}))` : `(NOT IS_DEFINED(${path}) OR IS_NULL(${path}))`));
}
