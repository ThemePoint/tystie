/**
 * The small SQL of the `rest` platforms (Meilisearch, Typesense, Solr, CouchDB; see shared/restRequests):
 * `select * | count(*) | fields from t [where …] [order by …] [limit n] [offset m]`, `delete from t [where …]`
 * and `drop table t`. The WHERE is parsed into conditions each driver writes in its own filter syntax;
 * one that is no SQL condition goes to the platform as typed (its own filter syntax), and `match('…')`
 * (or a bare word or string) is the full-text search.
 */

export type Literal = string | number | boolean | null;

export type Cond =
	| { op: 'and' | 'or'; parts: Cond[] }
	| { op: 'not'; part: Cond }
	| { op: 'cmp'; field: string; cmp: '=' | '<>' | '<' | '<=' | '>' | '>='; value: Literal }
	| { op: 'in'; field: string; values: Literal[]; negate: boolean }
	| { op: 'between'; field: string; low: Literal; high: Literal; negate: boolean }
	/** `negate`: IS NOT NULL. */
	| { op: 'null'; field: string; negate: boolean }
	| { op: 'like'; field: string; pattern: string; negate: boolean; ci: boolean };

/** A data view or SQL filter: conditions, the search text, or the platform's own syntax as typed. */
export interface Where {
	cond: Cond | null;
	match: string | null;
	native: string | null;
}

export interface OrderItem {
	field: string;
	desc: boolean;
}

export type MiniSql =
	{ kind: 'select'; table: string; columns: string[] | null; count: boolean; where: Where; orderBy: OrderItem[]; limit: number | null; offset: number } | { kind: 'delete'; table: string; where: Where } | { kind: 'drop'; table: string };

// ---------------------------------------------------------------- tokens

type Token = { kind: 'ident' | 'string' | 'number' | 'op' | 'word' | 'punct'; value: string; at: number };

function tokenize(text: string): Token[] | null {
	const tokens: Token[] = [];
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === '-' && text[i + 1] === '-') {
			const end = text.indexOf('\n', i);
			i = end < 0 ? text.length : end;
			continue;
		}
		if (ch === '`' || ch === '"' || ch === "'") {
			let j = i + 1;
			let value = '';
			while (j < text.length) {
				if (text[j] === ch && text[j + 1] === ch) {
					value += ch;
					j += 2;
				} else if (text[j] === ch) break;
				else value += text[j++];
			}
			if (j >= text.length) return null;
			tokens.push({ kind: ch === "'" ? 'string' : 'ident', value, at: i });
			i = j + 1;
			continue;
		}
		const num = /^-?\d+(\.\d+)?([eE][-+]?\d+)?/.exec(text.slice(i));
		if (num && !/[\w.]/.test(text[i + num[0].length] ?? '') && !(ch === '-' && tokens.at(-1) && ['ident', 'number', 'string'].includes(tokens.at(-1)!.kind))) {
			tokens.push({ kind: 'number', value: num[0], at: i });
			i += num[0].length;
			continue;
		}
		const op = /^(<>|!=|<=|>=|=|<|>)/.exec(text.slice(i));
		if (op) {
			tokens.push({ kind: 'op', value: op[0] === '!=' ? '<>' : op[0], at: i });
			i += op[0].length;
			continue;
		}
		if (ch === '(' || ch === ')' || ch === ',' || ch === '*' || ch === ';') {
			tokens.push({ kind: 'punct', value: ch, at: i });
			i++;
			continue;
		}
		const word = /^[A-Za-z_@$][\w.@$-]*/.exec(text.slice(i));
		if (word) {
			tokens.push({ kind: 'word', value: word[0], at: i });
			i += word[0].length;
			continue;
		}
		return null;
	}
	return tokens;
}

// ---------------------------------------------------------------- conditions

const KEYWORDS = new Set(['and', 'or', 'not', 'is', 'null', 'like', 'ilike', 'in', 'between', 'true', 'false', 'match']);

class CondParser {
	at: number = 0;
	match: string[] = [];
	constructor(private readonly tokens: Token[]) {}

	parse(): Cond | null {
		const cond = this.or(true);
		if (this.at < this.tokens.length) throw new Error('unexpected text');
		return cond;
	}
	private peek(): Token | undefined {
		return this.tokens[this.at];
	}
	private isWord(word: string): boolean {
		const t = this.peek();
		return t?.kind === 'word' && t.value.toLowerCase() === word;
	}
	private isPunct(p: string): boolean {
		const t = this.peek();
		return t?.kind === 'punct' && t.value === p;
	}
	private take(): Token {
		const t = this.tokens[this.at++];
		if (!t) throw new Error('unexpected end');
		return t;
	}
	private expectPunct(p: string): void {
		if (!this.isPunct(p)) throw new Error(`expected ${p}`);
		this.at++;
	}
	/** `top`: conjuncts of the whole filter, where match('…') may stand. */
	private or(top: boolean = false): Cond | null {
		const parts = [this.and(top)];
		while (this.isWord('or')) {
			this.at++;
			parts.push(this.and(false));
		}
		if (parts.length > 1 && parts.some(p => p === null)) throw new Error('match() can only be combined with AND');
		return parts.length === 1 ? parts[0] : { op: 'or', parts: parts as Cond[] };
	}
	private and(top: boolean): Cond | null {
		const parts: (Cond | null)[] = [this.not(top)];
		while (this.isWord('and')) {
			this.at++;
			parts.push(this.not(top));
		}
		const kept = parts.filter((p): p is Cond => p !== null);
		if (!kept.length) return null;
		return kept.length === 1 ? kept[0] : { op: 'and', parts: kept };
	}
	private not(top: boolean): Cond | null {
		if (this.isWord('not')) {
			this.at++;
			const inner = this.not(false);
			if (!inner) throw new Error('match() can not be negated');
			return { op: 'not', part: inner };
		}
		return this.primary(top);
	}
	private primary(top: boolean): Cond | null {
		if (this.isPunct('(')) {
			this.at++;
			const inner = this.or(top);
			this.expectPunct(')');
			return inner;
		}
		// match('text'): the full-text search, only at the top (ANDed with the rest).
		if (this.isWord('match') && this.tokens[this.at + 1]?.kind === 'punct' && this.tokens[this.at + 1].value === '(') {
			if (!top) throw new Error('match() can only be combined with AND');
			this.at += 2;
			const text = this.take();
			if (text.kind !== 'string') throw new Error("match() takes a string: match('text')");
			this.expectPunct(')');
			this.match.push(text.value);
			return null;
		}
		const name = this.take();
		if (name.kind !== 'ident' && !(name.kind === 'word' && !KEYWORDS.has(name.value.toLowerCase()))) throw new Error('expected a field');
		const field = name.value;
		const next = this.take();
		if (next.kind === 'op') {
			const value = this.literal();
			if (value === null) return { op: 'null', field, negate: next.value === '<>' };
			return { op: 'cmp', field, cmp: next.value as '=' | '<>' | '<' | '<=' | '>' | '>=', value };
		}
		let word = next.kind === 'word' ? next.value.toLowerCase() : '';
		let negate = false;
		if (word === 'not') {
			negate = true;
			word = this.take().value.toLowerCase();
		}
		if (word === 'is') {
			let isNot = false;
			if (this.isWord('not')) {
				this.at++;
				isNot = true;
			}
			if (!this.isWord('null')) throw new Error('expected NULL');
			this.at++;
			return { op: 'null', field, negate: isNot };
		}
		if (word === 'like' || word === 'ilike') {
			const pattern = this.literal();
			if (typeof pattern !== 'string') throw new Error('LIKE needs a string');
			return { op: 'like', field, pattern, negate, ci: word === 'ilike' };
		}
		if (word === 'in') {
			this.expectPunct('(');
			const values: Literal[] = [this.literal()];
			while (this.isPunct(',')) {
				this.at++;
				values.push(this.literal());
			}
			this.expectPunct(')');
			return { op: 'in', field, values, negate };
		}
		if (word === 'between') {
			const low = this.literal();
			if (!this.isWord('and')) throw new Error('expected AND');
			this.at++;
			const high = this.literal();
			return { op: 'between', field, low, high, negate };
		}
		throw new Error('expected an operator');
	}
	private literal(): Literal {
		const t = this.take();
		if (t.kind === 'string') return t.value;
		if (t.kind === 'number') return Number(t.value);
		if (t.kind === 'word') {
			const w = t.value.toLowerCase();
			if (w === 'true' || w === 'false') return w === 'true';
			if (w === 'null') return null;
		}
		throw new Error('expected a value');
	}
}

/**
 * A filter as typed: SQL conditions (with match('…') for the search), a bare word or string (the
 * search), else the platform's own syntax, passed on as it is.
 */
export function parseWhere(text: string | undefined): Where {
	const where = text?.trim() ?? '';
	if (!where) return { cond: null, match: null, native: null };
	const tokens = tokenize(where);
	if (tokens && tokens.length === 1 && (tokens[0].kind === 'word' || tokens[0].kind === 'string') && !KEYWORDS.has(tokens[0].value.toLowerCase())) return { cond: null, match: tokens[0].value, native: null };
	if (tokens) {
		try {
			const parser = new CondParser(tokens);
			const cond = parser.parse();
			return { cond, match: parser.match.length ? parser.match.join(' ') : null, native: null };
		} catch {
			// Not SQL: the platform's own syntax.
		}
	}
	return { cond: null, match: null, native: where };
}

export const noWhere = (w: Where): boolean => !w.cond && !w.match && !w.native;

/** `` `total` desc, name `` as fields and directions. */
export function parseOrderBy(text: string | undefined): OrderItem[] {
	const order = text?.trim();
	if (!order) return [];
	return splitTop(order, ',').map(part => {
		const m = /^\s*(?:`((?:[^`]|``)+)`|"((?:[^"]|"")+)"|([\w.@$-]+))\s*(asc|desc)?\s*$/i.exec(part);
		if (!m) throw new Error(`Can't sort by "${part.trim()}". Write field names, each with asc or desc.`);
		return { field: m[1]?.replace(/``/g, '`') ?? m[2]?.replace(/""/g, '"') ?? m[3], desc: (m[4] ?? '').toLowerCase() === 'desc' };
	});
}

/** Splits at a separator outside quotes and parentheses. */
function splitTop(text: string, sep: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let quote = '';
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote) {
			if (ch === quote) quote = text[i + 1] === quote ? (i++, quote) : '';
		} else if (ch === "'" || ch === '"' || ch === '`') quote = ch;
		else if (ch === '(') depth++;
		else if (ch === ')') depth--;
		else if (ch === sep && depth === 0) {
			out.push(text.slice(start, i));
			start = i + 1;
		}
	}
	out.push(text.slice(start));
	return out;
}

/** Where top-level keywords (`where`, `order by`, `limit`, `offset`) start, outside quotes and parentheses. */
function clauses(text: string): { at: number; end: number; word: string }[] {
	const out: { at: number; end: number; word: string }[] = [];
	let depth = 0;
	let quote = '';
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote) {
			if (ch === quote) quote = text[i + 1] === quote ? (i++, quote) : '';
			continue;
		}
		if (ch === "'" || ch === '"' || ch === '`') quote = ch;
		else if (ch === '(' || ch === '{' || ch === '[') depth++;
		else if (ch === ')' || ch === '}' || ch === ']') depth--;
		else if (depth === 0 && /\s/.test(ch)) {
			const m = /^\s+(where|order\s+by|limit|offset)\b/i.exec(text.slice(i));
			if (m) {
				out.push({ at: i, end: i + m[0].length, word: m[1].toLowerCase().replace(/\s+/g, ' ') });
				i += m[0].length - 1;
			}
		}
	}
	return out;
}

const NAME = '(`(?:[^`]|``)+`|"(?:[^"]|"")+"|[\\w$.@/-]+)';
const unquote = (name: string): string => (/^`[\s\S]*`$/.test(name) ? name.slice(1, -1).replace(/``/g, '`') : /^"[\s\S]*"$/.test(name) ? name.slice(1, -1).replace(/""/g, '"') : name);

const HELP = 'Write requests like GET path or POST path with a JSON body, or SQL over one table: select … from t where … order by … limit n, delete from t where …, drop table t.';

/** One statement of the small SQL; throws a readable error for anything else. */
export function parseMiniSql(sql: string): MiniSql {
	const text = sql
		.trim()
		.replace(/;\s*$/, '')
		.replace(/^(\s*--[^\n]*\n)+/, '')
		.trim();
	const drop = new RegExp(`^drop\\s+(?:table|index|collection|core|database)\\s+(?:if\\s+exists\\s+)?${NAME}$`, 'i').exec(text);
	if (drop) return { kind: 'drop', table: unquote(drop[1]) };
	const head = new RegExp(`^(select\\s+([\\s\\S]+?)\\s+from|delete\\s+from)\\s+${NAME}`, 'i').exec(text);
	if (!head) throw new Error(/^(update|insert|create|alter|truncate)\b/i.test(text) ? `Only select, delete and drop table are understood here. ${HELP}` : `Not a request or a statement this console understands. ${HELP}`);
	const table = unquote(head[3]);
	const rest = text.slice(head[0].length);
	if (rest && !/^\s/.test(rest)) throw new Error(`Unexpected text after the table name: ${rest.slice(0, 40)}`);
	const parts = clauses(rest);
	if (parts.length && rest.slice(0, parts[0].at).trim()) throw new Error(`Unexpected text after the table name: ${rest.slice(0, parts[0].at).trim().slice(0, 40)}`);
	if (!parts.length && rest.trim()) throw new Error(`Unexpected text after the table name: ${rest.trim().slice(0, 40)}`);
	const get = (word: string): string | undefined => {
		const i = parts.findIndex(p => p.word === word);
		if (i < 0) return undefined;
		return rest.slice(parts[i].end, parts[i + 1]?.at ?? rest.length).trim();
	};
	const order = ['where', 'order by', 'limit', 'offset'];
	for (let i = 1; i < parts.length; i++) if (order.indexOf(parts[i].word) <= order.indexOf(parts[i - 1].word)) throw new Error(`${parts[i].word.toUpperCase()} is in the wrong place`);
	const where = parseWhere(get('where'));
	if (/^delete/i.test(head[1])) {
		if (parts.some(p => p.word !== 'where')) throw new Error('delete takes only a WHERE');
		return { kind: 'delete', table, where };
	}
	const list = head[2].trim();
	const count = /^count\s*\(\s*\*\s*\)$/i.test(list);
	let columns: string[] | null = null;
	if (!count && list !== '*')
		columns = splitTop(list, ',').map(c => {
			const m = new RegExp(`^\\s*${NAME}\\s*$`).exec(c);
			if (!m) throw new Error(`Only * , count(*) or field names can be selected, not ${c.trim()}`);
			return unquote(m[1]);
		});
	const whole = (word: string): number | null => {
		const v = get(word);
		if (v === undefined) return null;
		if (!/^\d+$/.test(v)) throw new Error(`${word.toUpperCase()} takes a whole number`);
		return Number(v);
	};
	return { kind: 'select', table, columns, count, where, orderBy: parseOrderBy(get('order by')), limit: whole('limit'), offset: whole('offset') ?? 0 };
}

// ---------------------------------------------------------------- helpers for the emitters

/** Pushes NOT inward (De Morgan, negated comparisons), for filter languages without a general NOT. */
export function pushNot(cond: Cond, negate: boolean = false): Cond {
	switch (cond.op) {
		case 'not':
			return pushNot(cond.part, !negate);
		case 'and':
		case 'or':
			return { op: negate ? (cond.op === 'and' ? 'or' : 'and') : cond.op, parts: cond.parts.map(p => pushNot(p, negate)) };
		case 'cmp': {
			if (!negate) return cond;
			const flip = { '=': '<>', '<>': '=', '<': '>=', '<=': '>', '>': '<=', '>=': '<' } as const;
			return { ...cond, cmp: flip[cond.cmp] };
		}
		case 'in':
		case 'between':
		case 'null':
		case 'like':
			return negate ? { ...cond, negate: !cond.negate } : cond;
	}
}

/** A LIKE pattern as a regular expression (`%` any text, `_` one character). */
export function likeToRegex(pattern: string): string {
	let out = '^';
	for (const ch of pattern) out += ch === '%' ? '.*' : ch === '_' ? '.' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return `${out}$`;
}
