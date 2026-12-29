import { ShellSyntaxError, tokenize, type Token } from '../../shared/mongoTokens';
import { filterDocument } from '../../shared/mongoFilterExpression';
import { Binary, Decimal128, Double, Int32, Long, MaxKey, MinKey, ObjectId, Timestamp, UUID, BSONRegExp } from 'mongodb';

/**
 * The part of the mongosh language a console needs, parsed without running any JavaScript:
 * `db.orders.find({ total: { $gt: 100 } }).sort({ _id: -1 }).limit(10)`, `db.getCollection('x')…`,
 * `db.runCommand({…})`, `show collections`, `use shop`. Values are relaxed JSON plus the shell's
 * constructors (ObjectId, ISODate, NumberLong, …) and /regex/ literals.
 */
export type ShellCommand =
	| { kind: 'show'; what: string }
	| { kind: 'use'; database: string }
	| { kind: 'db'; method: string; args: unknown[]; database?: string }
	| { kind: 'collection'; database?: string; collection: string; method: string; args: unknown[]; chain: { method: string; args: unknown[] }[] };

export { ShellSyntaxError };

class Parser {
	private i: number = 0;
	constructor(private readonly tokens: Token[]) {}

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
	ident(): string {
		const t = this.next();
		if (t.t !== 'id') throw new ShellSyntaxError(`Expected a name at ${t.pos}`);
		return t.v;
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
		if (t.t === 'regex') return new BSONRegExp(t.v, t.flags);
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
			const name = t.v === 'new' ? this.ident() : t.v;
			return construct(name, this.is('(') ? this.args() : [], t.pos);
		}
		throw new ShellSyntaxError(`Unexpected "${t.v}" at ${t.pos}`);
	}
}

const str = (v: unknown, name: string): string => {
	if (typeof v !== 'string') throw new ShellSyntaxError(`${name}() expects a string`);
	return v;
};

/** The shell's value constructors. */
function construct(name: string, args: unknown[], pos: number): unknown {
	const [a, b] = args;
	switch (name) {
		case 'ObjectId':
			return a === undefined ? new ObjectId() : new ObjectId(str(a, name));
		case 'ISODate':
		case 'Date': {
			const d = a === undefined ? new Date() : new Date(a as string | number);
			if (Number.isNaN(d.getTime())) throw new ShellSyntaxError(`Invalid date at ${pos}`);
			return d;
		}
		case 'NumberLong':
		case 'Long':
			return Long.fromString(String(a ?? 0));
		case 'NumberInt':
		case 'Int32':
			return new Int32(Number(a ?? 0));
		case 'Double':
			return new Double(Number(a ?? 0));
		case 'NumberDecimal':
		case 'Decimal128':
			return Decimal128.fromString(String(a ?? 0));
		case 'UUID':
			return a === undefined ? new UUID() : new UUID(str(a, name));
		case 'BinData':
			return new Binary(Buffer.from(str(b, name), 'base64'), Number(a));
		case 'Timestamp':
			return new Timestamp({ t: Number(a ?? 0), i: Number(b ?? 0) });
		case 'RegExp':
			return new BSONRegExp(str(a, name), typeof b === 'string' ? b : '');
		case 'MinKey':
			return new MinKey();
		case 'MaxKey':
			return new MaxKey();
		default:
			throw new ShellSyntaxError(`Unknown function ${name}() at ${pos}`);
	}
}

/** One shell statement; throws ShellSyntaxError with a position otherwise. */
export function parseShell(source: string): ShellCommand {
	const p = new Parser(tokenize(source));
	const first = p.peek();
	if (!first) throw new ShellSyntaxError('Empty statement');
	let command: ShellCommand;
	if (first.t === 'id' && first.v === 'show') {
		p.next();
		command = { kind: 'show', what: p.ident().toLowerCase() };
	} else if (first.t === 'id' && first.v === 'use') {
		p.next();
		const t = p.next();
		command = { kind: 'use', database: t.v };
	} else {
		if (p.ident() !== 'db') throw new ShellSyntaxError('Statements start with db., show or use');
		// db.getSiblingDB('shop').… runs in another database than the console's current one.
		let database: string | undefined;
		if (p.is('.') && p.peek(1)?.v === 'getSiblingDB') {
			p.next();
			p.next();
			database = str(p.args()[0], 'getSiblingDB');
		}
		let collection: string;
		if (p.is('[')) {
			p.next();
			collection = str(p.value(), 'db[]');
			p.expect(']');
		} else {
			p.expect('.');
			const name = p.ident();
			if (p.is('(')) {
				const args = p.args();
				if (name !== 'getCollection' && name !== 'getSiblingDB') {
					if (!p.done()) throw new ShellSyntaxError(`Unexpected "${p.peek()?.v}" after db.${name}()`);
					return { kind: 'db', method: name, args, database };
				}
				if (name === 'getSiblingDB') throw new ShellSyntaxError('getSiblingDB() can only come first');
				collection = str(args[0], 'getCollection');
			} else collection = name;
		}
		// Collection names may contain dots (db.system.profile): names are joined until a call follows.
		while (p.is('.') && p.peek(1)?.t === 'id' && !(p.peek(2)?.t === 'punct' && p.peek(2)?.v === '(')) {
			p.next();
			collection += `.${p.ident()}`;
		}
		p.expect('.');
		const method = p.ident();
		const args = p.args();
		const chain: { method: string; args: unknown[] }[] = [];
		while (p.is('.')) {
			p.next();
			chain.push({ method: p.ident(), args: p.args() });
		}
		command = { kind: 'collection', database, collection, method, args, chain };
	}
	if (!p.done()) throw new ShellSyntaxError(`Unexpected "${p.peek()?.v}" at ${p.peek()?.pos}`);
	return command;
}

/** A relaxed JSON document as typed in a filter field (`{ status: 'paid' }`); `{}` when empty. */
export function parseDocument(source: string, what: string): Record<string, unknown> {
	if (!source.trim()) return {};
	const p = new Parser(tokenize(source));
	const v = p.value();
	if (!p.done()) throw new ShellSyntaxError(`${what}: unexpected "${p.peek()?.v}"`);
	if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ShellSyntaxError(`${what} must be a document like { field: value }`);
	return v as Record<string, unknown>;
}

/** The filter field: a document, or an expression (`country = "DE"`, see shared/mongoFilterExpression). */
export function parseFilter(source: string): Record<string, unknown> {
	return parseDocument(filterDocument(source), 'Filter');
}

/** A shell value (cell edits: `42`, `"text"`, `{ a: 1 }`, `ObjectId('…')`). */
export function parseValue(source: string): unknown {
	const p = new Parser(tokenize(source));
	const v = p.value();
	if (!p.done()) throw new ShellSyntaxError(`Unexpected "${p.peek()?.v}"`);
	return v;
}
