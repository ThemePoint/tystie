import { ShellSyntaxError, tokenize, type Token } from '../../shared/mongoTokens';

/**
 * The Firestore console's statements and values (see shared/firestoreQuery), parsed without running
 * any JavaScript: `db` followed by calls (`.collection('orders').where('total', '>', 100)`). Values are
 * relaxed JSON plus constructors (`Timestamp('2024-05-01T10:00:00Z')`, `GeoPoint(48.1, 11.5)`,
 * `Ref('users/alice')`, `Bytes('aGVsbG8=')`, `serverTimestamp()`, …), which the driver turns into the
 * SDK's types through `construct`.
 */
export interface Step {
	method: string;
	args: unknown[];
	pos: number;
}

export type Construct = (name: string, args: unknown[], pos: number) => unknown;

export { ShellSyntaxError };

class Parser {
	private i: number = 0;
	constructor(
		private readonly tokens: Token[],
		private readonly construct: Construct,
	) {}

	peek(offset: number = 0): Token | undefined {
		return this.tokens[this.i + offset];
	}
	next(): Token {
		const t = this.tokens[this.i++];
		if (!t) throw new ShellSyntaxError('Unexpected end of input');
		return t;
	}
	is(v: string): boolean {
		const t = this.peek();
		return !!t && t.t === 'punct' && t.v === v;
	}
	expect(v: string): void {
		const t = this.next();
		if (t.t !== 'punct' || t.v !== v) throw new ShellSyntaxError(`Expected "${v}" at ${t.pos}, found "${t.v}"`);
	}
	ident(): Token {
		const t = this.next();
		if (t.t !== 'id') throw new ShellSyntaxError(`Expected a name at ${t.pos}`);
		return t;
	}
	done(): boolean {
		while (this.is(';')) this.i++;
		return this.i >= this.tokens.length;
	}
	args(): unknown[] {
		this.expect('(');
		const out: unknown[] = [];
		while (!this.is(')')) {
			out.push(this.value());
			if (!this.is(')')) this.expect(',');
		}
		this.expect(')');
		return out;
	}
	value(): unknown {
		const t = this.next();
		if (t.t === 'str') return t.v;
		if (t.t === 'num') return Number(t.v);
		if (t.t === 'regex') throw new ShellSyntaxError(`Firestore has no regular expressions (at ${t.pos})`);
		if (t.t === 'punct' && t.v === '{') {
			const obj: Record<string, unknown> = {};
			while (!this.is('}')) {
				const k = this.next();
				if (k.t !== 'id' && k.t !== 'str' && k.t !== 'num') throw new ShellSyntaxError(`Expected a key at ${k.pos}`);
				this.expect(':');
				obj[k.v] = this.value();
				if (!this.is('}')) this.expect(',');
			}
			this.expect('}');
			return obj;
		}
		if (t.t === 'punct' && t.v === '[') {
			const arr: unknown[] = [];
			while (!this.is(']')) {
				arr.push(this.value());
				if (!this.is(']')) this.expect(',');
			}
			this.expect(']');
			return arr;
		}
		if (t.t === 'id') {
			if (t.v === 'true') return true;
			if (t.v === 'false') return false;
			if (t.v === 'null' || t.v === 'undefined') return null;
			if (t.v === 'Infinity') return Infinity;
			if (t.v === 'NaN') return NaN;
			const name = t.v === 'new' ? this.ident().v : t.v;
			return this.construct(name, this.is('(') ? this.args() : [], t.pos);
		}
		throw new ShellSyntaxError(`Unexpected "${t.v}" at ${t.pos}`);
	}
}

/** `db.…` as its calls; `db.orders` (a name without a call right after db) is `collection('orders')`. */
export function parseStatement(source: string, construct: Construct): Step[] {
	const p = new Parser(tokenize(source), construct);
	const first = p.peek();
	if (!first) throw new ShellSyntaxError('Empty statement');
	if (p.ident().v !== 'db') throw new ShellSyntaxError("Statements start with db., e.g. db.collection('orders').limit(20)");
	const steps: Step[] = [];
	while (p.is('.')) {
		p.next();
		const name = p.ident();
		if (p.is('(')) steps.push({ method: name.v, args: p.args(), pos: name.pos });
		else if (!steps.length) steps.push({ method: 'collection', args: [name.v], pos: name.pos });
		else throw new ShellSyntaxError(`Expected a call after .${name.v} at ${name.pos}`);
	}
	if (!p.done()) throw new ShellSyntaxError(`Unexpected "${p.peek()?.v}" at ${p.peek()?.pos}`);
	if (!steps.length) throw new ShellSyntaxError("Say what to read, e.g. db.collection('orders').limit(20)");
	return steps;
}

/** One value (grid cells of maps and arrays, documents to write). */
export function parseValue(source: string, construct: Construct): unknown {
	const p = new Parser(tokenize(source), construct);
	const v = p.value();
	if (!p.done()) throw new ShellSyntaxError(`Unexpected "${p.peek()?.v}"`);
	return v;
}

/** A condition of the data view's filter (`total > 100 and (paid = true or vip = true)`). */
export type FilterNode = { kind: 'and' | 'or'; parts: FilterNode[] } | { kind: 'cond'; field: string; op: FirestoreOp; value: unknown };

export type FirestoreOp = '<' | '<=' | '==' | '!=' | '>=' | '>' | 'array-contains' | 'in' | 'not-in' | 'array-contains-any';

const OPS: Record<string, FirestoreOp> = { '=': '==', '==': '==', '!=': '!=', '<>': '!=', '<': '<', '<=': '<=', '>': '>', '>=': '>=' };

/**
 * The filter field's text: conditions `field op value` joined with `and` / `or` and parentheses.
 * Fields are bare (`address.city`) or quoted (`"first name"`), values relaxed JSON with the console's
 * constructors. Besides the comparisons: `is [not] null`, `[not] in [a, b]`, `contains x`, `contains any [a, b]`.
 */
export function parseFilter(source: string, construct: Construct): FilterNode | null {
	const tokens = tokenize(source);
	if (!tokens.length) return null;
	const p = new Parser(tokens, construct);
	const word = (w: string): boolean => {
		const t = p.peek();
		return !!t && t.t === 'id' && t.v.toLowerCase() === w;
	};
	const list = (): unknown[] => {
		if (p.is('(')) return p.args();
		const v = p.value();
		if (!Array.isArray(v)) throw new ShellSyntaxError('Expected a list, e.g. [1, 2, 3]');
		return v;
	};
	const field = (): string => {
		const t = p.next();
		if (t.t === 'str') return t.v;
		if (t.t !== 'id') throw new ShellSyntaxError(`Expected a field name at ${t.pos}`);
		let name = t.v;
		while (p.is('.')) {
			p.next();
			name += `.${p.ident().v}`;
		}
		return name;
	};
	const atom = (): FilterNode => {
		if (p.is('(')) {
			p.next();
			const inner = or();
			p.expect(')');
			return inner;
		}
		const name = field();
		if (word('is')) {
			p.next();
			const not = word('not');
			if (not) p.next();
			const t = p.next();
			if (t.t !== 'id' || t.v.toLowerCase() !== 'null') throw new ShellSyntaxError(`Expected null at ${t.pos}`);
			return { kind: 'cond', field: name, op: not ? '!=' : '==', value: null };
		}
		if (word('not')) {
			p.next();
			if (!word('in')) throw new ShellSyntaxError('Expected in after not');
			p.next();
			return { kind: 'cond', field: name, op: 'not-in', value: list() };
		}
		if (word('in')) {
			p.next();
			return { kind: 'cond', field: name, op: 'in', value: list() };
		}
		if (word('contains')) {
			p.next();
			if (word('any')) {
				p.next();
				return { kind: 'cond', field: name, op: 'array-contains-any', value: list() };
			}
			return { kind: 'cond', field: name, op: 'array-contains', value: p.value() };
		}
		const t = p.next();
		const op = t.t === 'punct' ? OPS[t.v] : undefined;
		if (!op) throw new ShellSyntaxError(`Expected a comparison (=, !=, <, <=, >, >=, in, contains) at ${t.pos}`);
		return { kind: 'cond', field: name, op, value: p.value() };
	};
	const join = (kind: 'and' | 'or', part: () => FilterNode, symbol: string): FilterNode => {
		const parts = [part()];
		while (word(kind) || p.is(symbol)) {
			p.next();
			parts.push(part());
		}
		return parts.length === 1 ? parts[0] : { kind, parts };
	};
	const and = (): FilterNode => join('and', atom, '&&');
	const or = (): FilterNode => join('or', and, '||');
	const node = or();
	if (!p.done()) throw new ShellSyntaxError(`Unexpected "${p.peek()?.v}" at ${p.peek()?.pos}`);
	return node;
}

/** The sort field's text: `total desc, "first name"` as fields and directions. */
export function parseSort(source: string): { field: string; dir: 'asc' | 'desc' }[] {
	const out: { field: string; dir: 'asc' | 'desc' }[] = [];
	for (const part of source.split(',')) {
		const m = /^\s*(?:"((?:[^"\\]|\\.)*)"|`([^`]*)`|([A-Za-z_$][\w$.]*))\s*(asc|desc|1|-1)?\s*$/i.exec(part);
		if (!part.trim()) continue;
		if (!m) throw new ShellSyntaxError(`Sort by fields, e.g. total desc, name (not "${part.trim()}")`);
		const dir = (m[4] ?? 'asc').toLowerCase();
		out.push({ field: m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : (m[2] ?? m[3]), dir: dir === 'desc' || dir === '-1' ? 'desc' : 'asc' });
	}
	return out;
}
