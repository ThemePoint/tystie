import { tokenize, type Token } from './mongoTokens';
import type { WriteCheck } from './sqlWrites';

/**
 * What a mongosh statement changes, for the console's safety net (see sqlWrites and writeGuard):
 * deleteMany / updateMany / remove with an empty filter, drop(), dropDatabase(), bulkWrite with an
 * unfiltered deleteMany / updateMany, and a `countDocuments` with the statement's own filter. Works on
 * the shell's tokens (mongoTokens), so comments, strings and regex literals never count. A filter that
 * is not a literal (a variable, a function call) blocks nothing: what it matches is not known here.
 */

/** A parsed shell value: only its shape matters here, and where it stands in the source. */
type Node = { from: number; to: number } & (
	| { t: 'object'; entries: { key: string; value: Node }[] }
	| { t: 'array'; items: Node[] }
	| { t: 'literal'; raw: string; nullish?: boolean }
	/** A variable, a function call or anything else that is only known when it runs. */
	| { t: 'dynamic' }
);

/** The shell's value constructors (see main/drivers/mongoShell): their result is a literal. */
const CONSTRUCTORS = new Set(['ObjectId', 'ISODate', 'Date', 'NumberLong', 'Long', 'NumberInt', 'Int32', 'Double', 'NumberDecimal', 'Decimal128', 'UUID', 'BinData', 'Timestamp', 'RegExp', 'MinKey', 'MaxKey']);

class Bad extends Error {}

class Reader {
	i: number = 0;
	constructor(readonly tokens: Token[]) {}
	peek(offset: number = 0): Token | undefined {
		return this.tokens[this.i + offset];
	}
	next(): Token {
		const t = this.tokens[this.i++];
		if (!t) throw new Bad();
		return t;
	}
	is(v: string, offset: number = 0): boolean {
		const t = this.peek(offset);
		return !!t && t.t === 'punct' && t.v === v;
	}
	expect(v: string): Token {
		const t = this.next();
		if (t.t !== 'punct' || t.v !== v) throw new Bad();
		return t;
	}
	ident(): Token {
		const t = this.next();
		if (t.t !== 'id') throw new Bad();
		return t;
	}
	/** `( value, … )`; the parentheses' tokens too. */
	args(): { open: Token; close: Token; values: Node[] } {
		const open = this.expect('(');
		const values: Node[] = [];
		while (!this.is(')')) {
			values.push(this.value());
			if (!this.is(')')) this.expect(',');
		}
		return { open, close: this.expect(')'), values };
	}
	value(): Node {
		const t = this.next();
		if (t.t === 'str' || t.t === 'num' || t.t === 'regex') return { t: 'literal', raw: t.v, from: t.pos, to: t.end };
		if (t.t === 'punct' && t.v === '{') {
			const entries: { key: string; value: Node }[] = [];
			while (!this.is('}')) {
				const k = this.next();
				if (k.t !== 'id' && k.t !== 'str' && k.t !== 'num') throw new Bad();
				this.expect(':');
				entries.push({ key: k.v, value: this.value() });
				if (!this.is('}')) this.expect(',');
			}
			return { t: 'object', entries, from: t.pos, to: this.expect('}').end };
		}
		if (t.t === 'punct' && t.v === '[') {
			const items: Node[] = [];
			while (!this.is(']')) {
				items.push(this.value());
				if (!this.is(']')) this.expect(',');
			}
			return { t: 'array', items, from: t.pos, to: this.expect(']').end };
		}
		if (t.t === 'id') {
			if (['true', 'false', 'Infinity', 'NaN'].includes(t.v)) return { t: 'literal', raw: t.v, from: t.pos, to: t.end };
			if (t.v === 'null' || t.v === 'undefined') return { t: 'literal', raw: t.v, nullish: true, from: t.pos, to: t.end };
			const name = t.v === 'new' ? this.ident().v : t.v;
			if (CONSTRUCTORS.has(name)) {
				const to = this.is('(') ? this.args().close.end : this.tokens[this.i - 1].end;
				return { t: 'literal', raw: name, from: t.pos, to };
			}
			// A variable or a call (`filter`, `makeFilter()`, `a.b.c`): skipped, its value is not known.
			let to = t.end;
			for (;;) {
				if (this.is('(')) to = this.args().close.end;
				else if (this.is('.') && this.peek(1)?.t === 'id') {
					this.next();
					to = this.next().end;
				} else if (this.is('[')) {
					this.next();
					this.value();
					to = this.expect(']').end;
				} else break;
			}
			return { t: 'dynamic', from: t.pos, to };
		}
		throw new Bad();
	}
	/** Only `;` left. */
	done(): boolean {
		while (this.is(';')) this.i++;
		return this.i >= this.tokens.length;
	}
}

const hasDynamic = (node: Node): boolean => (node.t === 'dynamic' ? true : node.t === 'object' ? node.entries.some(e => hasDynamic(e.value)) : node.t === 'array' ? node.items.some(hasDynamic) : false);
/** No filter at all, `{}`, null or undefined: every document (the driver passes `filter ?? {}`). */
const isEmpty = (node: Node | undefined): boolean => !node || (node.t === 'object' && node.entries.length === 0) || (node.t === 'literal' && !!node.nullish);
const entry = (node: Node | undefined, key: string): Node | undefined => (node?.t === 'object' ? node.entries.find(e => e.key === key)?.value : undefined);
const isTrue = (node: Node | undefined): boolean => node?.t === 'literal' && (node.raw === 'true' || node.raw === '1');

const NOTHING: WriteCheck = { kind: 'other', unfiltered: false, dml: false, lang: 'mongo' };
const DELETES = new Set(['deleteOne', 'deleteMany', 'remove', 'findOneAndDelete']);
const UPDATES = new Set(['updateOne', 'updateMany', 'replaceOne', 'findOneAndUpdate', 'findOneAndReplace']);
const INSERTS = new Set(['insertOne', 'insertMany', 'insert']);

/** What a mongosh statement (one `db.…` line) changes; `other` for reads, unknown forms and what does not parse. */
export function analyzeMongoWrite(source: string): WriteCheck {
	let tokens: Token[];
	try {
		tokens = tokenize(source);
	} catch {
		return NOTHING;
	}
	const p = new Reader(tokens);
	try {
		const first = p.peek();
		if (!first || first.t !== 'id' || first.v !== 'db') return NOTHING;
		p.next();
		// db.getSiblingDB('shop').…: another database than the console's current one.
		let database: string | undefined;
		if (p.is('.') && p.peek(1)?.v === 'getSiblingDB') {
			p.next();
			p.next();
			const arg = p.args().values[0];
			if (arg?.t !== 'literal') return NOTHING;
			database = arg.raw;
		}
		let collection: string;
		if (p.is('[')) {
			p.next();
			const name = p.value();
			if (name.t !== 'literal') return NOTHING;
			collection = name.raw;
			p.expect(']');
		} else {
			p.expect('.');
			const name = p.ident().v;
			if (p.is('(')) {
				const { values } = p.args();
				if (name === 'dropDatabase') {
					if (!p.done()) return NOTHING;
					return { kind: 'drop', unfiltered: false, dml: false, lang: 'mongo', op: 'dropDatabase', ...(database !== undefined ? { target: database } : { targetSql: 'db.getName()' }) };
				}
				if (name !== 'getCollection') return NOTHING;
				if (values[0]?.t !== 'literal') return NOTHING;
				collection = values[0].raw;
			} else collection = name;
		}
		// Collection names may contain dots (db.system.profile): names are joined until a call follows.
		while (p.is('.') && p.peek(1)?.t === 'id' && !p.is('(', 2)) {
			p.next();
			collection += `.${p.ident().v}`;
		}
		p.expect('.');
		const dotAt = p.i - 1;
		const method = p.ident().v;
		const { values: args } = p.args();
		const target = database !== undefined ? `${database}.${collection}` : collection;
		/** The statement up to its method (`db.getSiblingDB('x').orders`), for the count; rebuilt from its tokens, so comments between them go. */
		const prefix = tokens
			.slice(0, dotAt)
			.map(t => source.slice(t.pos, t.end))
			.join('');
		const base = { lang: 'mongo' as const, op: method, target, unit: 'document' as const };
		const [filter, second] = args;

		if (method === 'drop') return { ...base, kind: 'drop', unfiltered: false, dml: false };
		if (INSERTS.has(method)) return { ...base, kind: 'insert', unfiltered: false, dml: true };
		if (method === 'bulkWrite') return bulkWrite(args[0], base);
		if (!DELETES.has(method) && !UPDATES.has(method)) return NOTHING;
		const kind = DELETES.has(method) ? 'delete' : 'update';
		// One document at most (deleteOne, updateOne, replaceOne, findOneAnd…, remove with justOne): not asked, not counted.
		const many = method === 'deleteMany' || method === 'updateMany' || (method === 'remove' && !isTrue(second) && !isTrue(entry(second, 'justOne')));
		if (!many) return { ...base, kind, unfiltered: false, dml: true };
		if (filter && hasDynamic(filter)) return { ...base, kind, unfiltered: false, dml: true };
		const unfiltered = isEmpty(filter);
		const filterText = unfiltered ? '{}' : source.slice(filter!.from, filter!.to);
		return { ...base, kind, unfiltered, dml: true, countSql: `${prefix}.countDocuments(${filterText})` };
	} catch (err) {
		if (err instanceof Bad) return NOTHING;
		throw err;
	}
}

/** bulkWrite([{ deleteMany: { filter: {} } }, …]): asked for when one of its deleteMany / updateMany has no filter. */
function bulkWrite(ops: Node | undefined, base: Pick<WriteCheck, 'lang' | 'op' | 'target' | 'unit'>): WriteCheck {
	if (ops?.t !== 'array') return { ...base, kind: 'other', unfiltered: false, dml: true };
	const unfiltered = (name: string): boolean =>
		ops.items.some(item => {
			const op = entry(item, name);
			return !!op && op.t === 'object' && !hasDynamic(op) && isEmpty(entry(op, 'filter'));
		});
	if (unfiltered('deleteMany')) return { ...base, op: 'deleteMany in bulkWrite', kind: 'delete', unfiltered: true, dml: true };
	if (unfiltered('updateMany')) return { ...base, op: 'updateMany in bulkWrite', kind: 'update', unfiltered: true, dml: true };
	return { ...base, kind: 'other', unfiltered: false, dml: true };
}
