/**
 * The data view's WHERE and ORDER BY (typed as SQL, or written by tystie: `` `status` = 'open' ``) as
 * OpenSearch Query DSL, and the mapping as columns. A WHERE that is no SQL condition is taken as a
 * Lucene query string instead (`status:open AND total:>100`), the way Kibana's search bar reads it.
 */

export type Json = Record<string, unknown>;

/** A field of the mapping: its path (`customer.name`), type and, for text, a keyword sub-field to match exactly. */
export interface MappedField {
	path: string;
	type: string;
	keyword?: string;
}

/** Leaf fields (objects flattened to dotted paths, nested fields kept whole), in mapping order. */
export function mappedFields(properties: unknown, prefix: string = ''): MappedField[] {
	const out: MappedField[] = [];
	for (const [name, raw] of Object.entries((properties ?? {}) as Record<string, Json>)) {
		const path = prefix ? `${prefix}.${name}` : name;
		const type = typeof raw.type === 'string' ? raw.type : 'object';
		if (type === 'object' && raw.properties) {
			out.push(...mappedFields(raw.properties, path));
			continue;
		}
		const subs = Object.entries((raw.fields ?? {}) as Record<string, Json>);
		const keyword = subs.find(([, f]) => f.type === 'keyword')?.[0];
		out.push({ path, type, ...(type === 'text' && keyword ? { keyword: `${path}.${keyword}` } : {}) });
	}
	return out;
}

// ---------------------------------------------------------------- tokens

type Token = { kind: 'ident' | 'string' | 'number' | 'op' | 'word' | 'punct'; value: string };

function tokenize(text: string): Token[] | null {
	const tokens: Token[] = [];
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === '`' || ch === '"') {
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
			tokens.push({ kind: 'ident', value });
			i = j + 1;
			continue;
		}
		if (ch === "'") {
			let j = i + 1;
			let value = '';
			while (j < text.length) {
				if (text[j] === "'" && text[j + 1] === "'") {
					value += "'";
					j += 2;
				} else if (text[j] === "'") break;
				else value += text[j++];
			}
			if (j >= text.length) return null;
			tokens.push({ kind: 'string', value });
			i = j + 1;
			continue;
		}
		const num = /^-?\d+(\.\d+)?([eE][-+]?\d+)?/.exec(text.slice(i));
		if (num && !/[\w.]/.test(text[i + num[0].length] ?? '')) {
			tokens.push({ kind: 'number', value: num[0] });
			i += num[0].length;
			continue;
		}
		const op = /^(<>|!=|<=|>=|=|<|>)/.exec(text.slice(i));
		if (op) {
			tokens.push({ kind: 'op', value: op[0] === '!=' ? '<>' : op[0] });
			i += op[0].length;
			continue;
		}
		if (ch === '(' || ch === ')' || ch === ',') {
			tokens.push({ kind: 'punct', value: ch });
			i++;
			continue;
		}
		const word = /^[A-Za-z_@][\w.@-]*/.exec(text.slice(i));
		if (word) {
			tokens.push({ kind: 'word', value: word[0] });
			i += word[0].length;
			continue;
		}
		return null;
	}
	return tokens;
}

// ---------------------------------------------------------------- parser

const KEYWORDS = new Set(['and', 'or', 'not', 'is', 'null', 'like', 'ilike', 'in', 'between', 'true', 'false']);
type Literal = string | number | boolean | null;

class Parser {
	private at: number = 0;
	constructor(
		private readonly tokens: Token[],
		private readonly field: (name: string) => MappedField | undefined,
	) {}

	parse(): Json {
		const query = this.or();
		if (this.at < this.tokens.length) throw new Error('unexpected text');
		return query;
	}

	private peek(): Token | undefined {
		return this.tokens[this.at];
	}
	private isWord(word: string): boolean {
		const t = this.peek();
		return t?.kind === 'word' && t.value.toLowerCase() === word;
	}
	private take(): Token {
		const t = this.tokens[this.at++];
		if (!t) throw new Error('unexpected end');
		return t;
	}
	private expectPunct(p: string): void {
		const t = this.take();
		if (t.kind !== 'punct' || t.value !== p) throw new Error(`expected ${p}`);
	}

	private or(): Json {
		const parts = [this.and()];
		while (this.isWord('or')) {
			this.at++;
			parts.push(this.and());
		}
		return parts.length === 1 ? parts[0] : { bool: { should: parts, minimum_should_match: 1 } };
	}
	private and(): Json {
		const parts = [this.not()];
		while (this.isWord('and')) {
			this.at++;
			parts.push(this.not());
		}
		return parts.length === 1 ? parts[0] : { bool: { filter: parts } };
	}
	private not(): Json {
		if (this.isWord('not')) {
			this.at++;
			return { bool: { must_not: [this.not()] } };
		}
		return this.primary();
	}
	private primary(): Json {
		const t = this.peek();
		if (t?.kind === 'punct' && t.value === '(') {
			this.at++;
			const inner = this.or();
			this.expectPunct(')');
			return inner;
		}
		const name = this.take();
		if (name.kind !== 'ident' && !(name.kind === 'word' && !KEYWORDS.has(name.value.toLowerCase()))) throw new Error('expected a field');
		const field = this.field(name.value) ?? { path: name.value, type: 'unknown' };
		const next = this.take();
		if (next.kind === 'op') return this.compare(field, next.value, this.literal());
		const word = next.kind === 'word' ? next.value.toLowerCase() : '';
		let negate = false;
		let op = word;
		if (word === 'not') {
			negate = true;
			op = this.take().value.toLowerCase();
		}
		const wrap = (q: Json): Json => (negate ? { bool: { must_not: [q] } } : q);
		if (op === 'is') {
			let isNot = false;
			if (this.isWord('not')) {
				this.at++;
				isNot = true;
			}
			if (!this.isWord('null')) throw new Error('expected NULL');
			this.at++;
			const exists = { exists: { field: field.path } };
			return isNot ? exists : { bool: { must_not: [exists] } };
		}
		if (op === 'like' || op === 'ilike') {
			const pattern = this.literal();
			if (typeof pattern !== 'string') throw new Error('LIKE needs a string');
			const wildcard = pattern
				.replace(/[*?\\]/g, c => `\\${c}`)
				.replace(/%/g, '*')
				.replace(/_/g, '?');
			return wrap({ wildcard: { [exactField(field)]: { value: wildcard, case_insensitive: op === 'ilike' } } });
		}
		if (op === 'in') {
			this.expectPunct('(');
			const values: Literal[] = [this.literal()];
			while (this.peek()?.kind === 'punct' && this.peek()?.value === ',') {
				this.at++;
				values.push(this.literal());
			}
			this.expectPunct(')');
			return wrap(field.type === 'text' && !field.keyword ? { bool: { should: values.map(v => ({ match_phrase: { [field.path]: v } })), minimum_should_match: 1 } } : { terms: { [exactField(field)]: values } });
		}
		if (op === 'between') {
			const low = this.literal();
			if (!this.isWord('and')) throw new Error('expected AND');
			this.at++;
			const high = this.literal();
			return wrap({ range: { [exactField(field)]: { gte: low, lte: high } } });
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
	private compare(field: MappedField, op: string, value: Literal): Json {
		if (value === null) {
			const exists = { exists: { field: field.path } };
			return op === '<>' ? exists : { bool: { must_not: [exists] } };
		}
		if (op === '=' || op === '<>') {
			// Text is analysed: compared exactly through its keyword sub-field, else as a phrase.
			const match = field.type === 'text' && !field.keyword ? { match_phrase: { [field.path]: value } } : { term: { [exactField(field)]: value } };
			return op === '=' ? match : { bool: { must_not: [match] } };
		}
		const range = { '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' }[op] ?? 'gte';
		return { range: { [exactField(field)]: { [range]: value } } };
	}
}

const exactField = (field: MappedField): string => field.keyword ?? field.path;

/** The query for a data view filter: SQL conditions translated, anything else as a Lucene query string. */
export function whereToQuery(where: string | undefined, fields: MappedField[]): { query: Json; scored: boolean } {
	const text = where?.trim() ?? '';
	if (!text) return { query: { match_all: {} }, scored: false };
	const byPath = new Map(fields.map(f => [f.path, f]));
	const tokens = tokenize(text);
	// A bare word or phrase (`hamburg`) is a search, not a condition.
	if (tokens && tokens.length > 1) {
		try {
			return { query: new Parser(tokens, name => byPath.get(name)).parse(), scored: false };
		} catch {
			// Not SQL: Lucene syntax below.
		}
	}
	return { query: { query_string: { query: text, default_operator: 'AND', lenient: true } }, scored: true };
}

/** `` `total` desc, created_at `` as a sort; text fields sort on their keyword sub-field. */
export function orderByToSort(orderBy: string | undefined, fields: MappedField[]): Json[] | undefined {
	const text = orderBy?.trim();
	if (!text) return undefined;
	const byPath = new Map(fields.map(f => [f.path, f]));
	return text.split(',').map(part => {
		const m = /^\s*(?:`((?:[^`]|``)+)`|"((?:[^"]|"")+)"|([\w.@-]+))\s*(asc|desc)?\s*(nulls\s+(first|last))?\s*$/i.exec(part);
		if (!m) throw new Error(`Can't sort by "${part.trim()}". Write field names, each with asc or desc.`);
		const name = m[1]?.replace(/``/g, '`') ?? m[2]?.replace(/""/g, '"') ?? m[3];
		const field = byPath.get(name);
		if (field?.type === 'text' && !field.keyword) throw new Error(`"${name}" is a text field without a keyword sub-field and can't be sorted`);
		const path = name === '_id' ? '_id' : field ? exactField(field) : name;
		return { [path]: { order: (m[4] ?? 'asc').toLowerCase(), ...(m[6] ? { missing: m[6].toLowerCase() === 'first' ? '_first' : '_last' } : {}), ...(field ? {} : { unmapped_type: 'keyword' }) } };
	});
}

// ---------------------------------------------------------------- documents as rows

/** A value at a dotted path: through objects, collecting across arrays of objects; `undefined` if absent. */
export function valueAt(doc: unknown, path: string): unknown {
	if (doc === null || doc === undefined) return undefined;
	if (Array.isArray(doc)) {
		const values = doc.map(d => valueAt(d, path)).filter(v => v !== undefined);
		return values.length ? values : undefined;
	}
	if (typeof doc !== 'object') return undefined;
	const o = doc as Json;
	if (path in o) return o[path];
	// Dotted keys in the source (`{"customer.name": …}`) as well as nested objects.
	const parts = path.split('.');
	for (let i = parts.length - 1; i > 0; i--) {
		const head = parts.slice(0, i).join('.');
		if (head in o) return valueAt(o[head], parts.slice(i).join('.'));
	}
	return undefined;
}

/** Objects flattened to dotted paths (arrays and empty objects stay values), for results without a mapping. */
export function flatten(doc: unknown, prefix: string, out: Map<string, unknown>): void {
	if (doc && typeof doc === 'object' && !Array.isArray(doc) && Object.keys(doc).length) {
		for (const [k, v] of Object.entries(doc as Json)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
	} else out.set(prefix, doc);
}

/** Puts a value at a dotted path (`customer.name`) into a document being built. */
export function setPath(doc: Json, path: string, value: unknown): void {
	const parts = path.split('.');
	let at = doc;
	for (const part of parts.slice(0, -1)) {
		if (!at[part] || typeof at[part] !== 'object' || Array.isArray(at[part])) at[part] = {};
		at = at[part] as Json;
	}
	at[parts[parts.length - 1]] = value;
}

const NUMBER_TYPES = /^(long|integer|short|byte|double|float|half_float|scaled_float|unsigned_long|token_count)$/;

/** A grid cell's text as the JSON value to store, after the field's type. */
export function typedValue(text: string | null, type: string, column: string): unknown {
	if (text === null) return null;
	const t = text.trim();
	if (NUMBER_TYPES.test(type)) {
		if (!/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(t)) throw new Error(`${column}: "${text}" is not a number`);
		return Number(t);
	}
	if (type === 'boolean') {
		if (!/^(true|false)$/i.test(t)) throw new Error(`${column}: "${text}" is not true or false`);
		return t.toLowerCase() === 'true';
	}
	if (/^(keyword|text|match_only_text|wildcard|constant_keyword|ip|date|date_nanos|version|search_as_you_type)$/.test(type)) {
		// Arrays of values are written as JSON.
		if (t.startsWith('[') && t.endsWith(']')) {
			try {
				return JSON.parse(t);
			} catch {
				return text;
			}
		}
		return text;
	}
	// Objects, nested fields, geo points, ranges and unknown fields: JSON where it is JSON.
	if (/^[[{]/.test(t) || /^(-?\d+(\.\d+)?|true|false|null)$/.test(t)) {
		try {
			return JSON.parse(t);
		} catch {
			if (/^[[{]/.test(t)) throw new Error(`${column}: not valid JSON`);
		}
	}
	return text;
}
