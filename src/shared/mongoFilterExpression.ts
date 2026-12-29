import { ShellSyntaxError, tokenize, type Token } from './mongoTokens';

/**
 * The data view's MongoDB filter can be a document (`{ country: 'DE' }`) or an expression read like
 * SQL: `country = "DE" and (total > 100 or tags in ["vip"])`. This turns an expression into the
 * document it means, as mongosh source, so the driver, the console and exports all read the same.
 *
 * Comparisons: `= != <> < <= > >=`, `in […]` / `not in […]`, `like 'Ann%'` / `ilike` (any case),
 * `~ /regex/`, `exists` / `not exists`, `is null` / `is not null`. Joined with `and` / `&&`,
 * `or` / `||`, `not` / `!` and parentheses; a `{ … }` document may stand in for a condition.
 * Fields may be dotted (`name.first`) or quoted; values are shell values (`ObjectId('…')`,
 * `ISODate('…')`, numbers, strings, arrays), and a bare word is a string (`country = DE`).
 */
export function filterDocument(source: string): string {
	const text = source.trim();
	if (!text || text.startsWith('{')) return text;
	return new Translator(text).run();
}

/** Whether the filter is written as an expression (not empty, not a document). */
export const isFilterExpression = (source: string | undefined): boolean => !!source?.trim() && !source.trim().startsWith('{');

const LITERALS = new Set(['true', 'false', 'null', 'undefined', 'Infinity', 'NaN']);
const COMPARE: Record<string, string> = { '<': '$lt', '<=': '$lte', '>': '$gt', '>=': '$gte' };
const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

const key = (name: string): string => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name));
const regexLiteral = (body: string, flags: string = ''): string => `/${body.replace(/(^|[^\\])\//g, '$1\\/')}/${flags}`;

class Translator {
	private i: number = 0;
	private readonly tokens: Token[];
	constructor(private readonly src: string) {
		this.tokens = tokenize(src);
	}

	run(): string {
		const out = this.expression();
		if (this.i < this.tokens.length) throw new ShellSyntaxError(`Filter: unexpected "${this.tokens[this.i].v}"`);
		return out;
	}

	private peek(offset: number = 0): Token | undefined {
		return this.tokens[this.i + offset];
	}
	private next(): Token {
		const t = this.tokens[this.i++];
		if (!t) throw new ShellSyntaxError('Filter: unexpected end');
		return t;
	}
	private is(v: string): boolean {
		const t = this.peek();
		return !!t && t.t === 'punct' && t.v === v;
	}
	private word(...words: string[]): boolean {
		const t = this.peek();
		return !!t && t.t === 'id' && words.includes(t.v.toLowerCase());
	}
	private take(...vs: string[]): boolean {
		if (vs.some(v => this.is(v)) || this.word(...vs)) {
			this.i++;
			return true;
		}
		return false;
	}
	private expect(v: string): void {
		const t = this.next();
		if (t.t !== 'punct' || t.v !== v) throw new ShellSyntaxError(`Filter: expected "${v}" at ${t.pos}, found "${t.v}"`);
	}
	/** The source of a bracketed group starting at the current token, brackets included. */
	private group(): string {
		const first = this.next();
		const stack = [OPEN[first.v]];
		let last = first;
		while (stack.length) {
			last = this.next();
			if (last.t !== 'punct') continue;
			if (OPEN[last.v]) stack.push(OPEN[last.v]);
			else if (last.v === stack[stack.length - 1]) stack.pop();
			else if (')]}'.includes(last.v)) throw new ShellSyntaxError(`Filter: unexpected "${last.v}" at ${last.pos}`);
		}
		return this.src.slice(first.pos, last.end);
	}

	expression(): string {
		const parts = [this.conjunction()];
		while (this.take('or', '||')) parts.push(this.conjunction());
		return parts.length === 1 ? parts[0] : `{ $or: [${parts.join(', ')}] }`;
	}
	private conjunction(): string {
		const parts = [this.negation()];
		while (this.take('and', '&&')) parts.push(this.negation());
		return parts.length === 1 ? parts[0] : `{ $and: [${parts.join(', ')}] }`;
	}
	private negation(): string {
		if (this.take('not', '!')) return `{ $nor: [${this.negation()}] }`;
		if (this.is('{')) return this.group();
		if (this.is('(')) {
			this.i++;
			const inner = this.expression();
			this.expect(')');
			return inner;
		}
		return this.comparison();
	}

	/** `name.first`, `items.0.qty`, `"order status"`. */
	private field(): string {
		let name = '';
		for (;;) {
			const t = this.next();
			if (t.t !== 'id' && t.t !== 'str' && t.t !== 'num') throw new ShellSyntaxError(`Filter: expected a field name at ${t.pos}, found "${t.v}"`);
			name += t.v;
			if (t.t === 'num' && t.v.endsWith('.')) continue; // `0.` took the dot of `items.0.qty`
			if (!this.is('.')) return name;
			this.i++;
			name += '.';
		}
	}
	/** A value as shell source; a bare word becomes a string. */
	private value(): { text: string; token: Token } {
		const t = this.peek();
		if (!t) throw new ShellSyntaxError('Filter: a value is missing at the end');
		if (t.t === 'str' || t.t === 'num' || t.t === 'regex') {
			this.i++;
			return { text: this.src.slice(t.pos, t.end), token: t };
		}
		if (t.t === 'punct' && (t.v === '[' || t.v === '{')) return { text: this.group(), token: t };
		if (t.t === 'id') {
			const call = this.peek(1)?.v === '(' || t.v === 'new';
			if (!call) {
				this.i++;
				return { text: LITERALS.has(t.v) ? t.v : JSON.stringify(t.v), token: t };
			}
			// `ObjectId('…')`, `new Date('…')`: through the closing parenthesis.
			this.i++;
			if (t.v === 'new') this.next();
			if (this.is('(')) this.group();
			return { text: this.src.slice(t.pos, this.tokens[this.i - 1].end), token: t };
		}
		throw new ShellSyntaxError(`Filter: expected a value at ${t.pos}, found "${t.v}"`);
	}
	/** `["a", "b"]` or `("a", "b")`; bare words in it are strings too. */
	private list(): string {
		const close = this.is('[') ? ']' : this.is('(') ? ')' : null;
		if (!close) throw new ShellSyntaxError(`Filter: expected a list like ["a", "b"] at ${this.peek()?.pos ?? 'the end'}`);
		this.i++;
		const items: string[] = [];
		while (!this.is(close)) {
			items.push(this.value().text);
			if (!this.is(close)) this.expect(',');
		}
		this.expect(close);
		return `[${items.join(', ')}]`;
	}
	/** SQL `like`: % any run, _ one character; `ilike` ignores case. */
	private like(): string {
		const insensitive = this.next().v.toLowerCase() === 'ilike';
		const t = this.next();
		if (t.t !== 'str' && t.t !== 'id') throw new ShellSyntaxError(`Filter: "like" expects a text like 'Ann%' at ${t.pos}`);
		const body = t.v
			.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
			.replace(/%/g, '.*')
			.replace(/_/g, '.');
		return regexLiteral(`^${body}$`, insensitive ? 'is' : 's');
	}

	private comparison(): string {
		const field = this.field();
		const is = (condition: string): string => `{ ${key(field)}: ${condition} }`;
		if (this.take('exists')) return is('{ $exists: true }');
		if (this.take('is')) {
			const negated = this.take('not');
			if (!this.take('null')) throw new ShellSyntaxError('Filter: expected "null" after "is"');
			return is(negated ? '{ $ne: null }' : 'null');
		}
		if (this.word('not')) {
			this.i++;
			if (this.take('exists')) return is('{ $exists: false }');
			if (this.take('in')) return is(`{ $nin: ${this.list()} }`);
			if (this.word('like', 'ilike')) return is(`{ $not: ${this.like()} }`);
			throw new ShellSyntaxError('Filter: expected "in", "like" or "exists" after "not"');
		}
		if (this.take('in')) return is(`{ $in: ${this.list()} }`);
		if (this.word('like', 'ilike')) return is(this.like());
		const op = this.next();
		if (op.t !== 'punct') throw new ShellSyntaxError(`Filter: expected a comparison like = or > after "${field}" at ${op.pos}`);
		const { text, token } = this.value();
		const regex = token.t === 'regex';
		switch (op.v) {
			case '~':
				return is(regex ? text : regexLiteral(token.v));
			case '=':
			case '==':
				// A hex string for `_id` also finds the ObjectId it spells.
				if (field === '_id' && token.t === 'str' && /^[0-9a-f]{24}$/i.test(token.v)) return is(`{ $in: [${text}, ObjectId(${text})] }`);
				return is(regex ? text : `{ $eq: ${text} }`);
			case '!=':
			case '<>':
				return is(regex ? `{ $not: ${text} }` : `{ $ne: ${text} }`);
		}
		if (COMPARE[op.v]) return is(`{ ${COMPARE[op.v]}: ${text} }`);
		throw new ShellSyntaxError(`Filter: unknown comparison "${op.v}" at ${op.pos}`);
	}
}
