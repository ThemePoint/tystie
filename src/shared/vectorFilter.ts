import { ShellSyntaxError, tokenize, type Token } from './mongoTokens';

/**
 * The data view's filter for the vector databases: SQL-like conditions (`category = 'books' and price < 20`,
 * `tags contains 'new'`, `id in [1, 2]`, `name like 'Lamp%'`, `color is null`), turned into each platform's
 * own filter (Qdrant's filter object, Weaviate's where, Chroma's where / where_document / ids, Milvus'
 * boolean expression). A filter that starts with `{` is taken as the platform's own JSON as it is
 * (Milvus: an expression that does not parse here goes to the server as written).
 */

export type FilterOp = '=' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'not in' | 'contains' | 'like' | 'is null' | 'is not null';

export type FilterNode = { kind: 'and' | 'or'; parts: FilterNode[] } | { kind: 'cond'; field: string; op: FilterOp; value: unknown };

const OPS: Record<string, FilterOp> = { '=': '=', '==': '=', '!=': '!=', '<>': '!=', '<': '<', '<=': '<=', '>': '>', '>=': '>=' };

/** Parses the filter text; null when it is empty. Throws ShellSyntaxError with a position. */
export function parseVectorFilter(source: string): FilterNode | null {
	const tokens = tokenize(source);
	if (!tokens.length) return null;
	let i = 0;
	const peek = (): Token | undefined => tokens[i];
	const next = (): Token => {
		const t = tokens[i++];
		if (!t) throw new ShellSyntaxError('The filter ends too early');
		return t;
	};
	const is = (v: string): boolean => peek()?.t === 'punct' && peek()?.v === v;
	const word = (w: string): boolean => peek()?.t === 'id' && peek()!.v.toLowerCase() === w;
	const expect = (v: string): void => {
		const t = next();
		if (t.t !== 'punct' || t.v !== v) throw new ShellSyntaxError(`Expected "${v}" at ${t.pos}`);
	};
	const value = (): unknown => {
		const t = next();
		if (t.t === 'str') return t.v;
		if (t.t === 'num') return Number(t.v);
		if (t.t === 'id') {
			const w = t.v.toLowerCase();
			if (w === 'true') return true;
			if (w === 'false') return false;
			if (w === 'null') return null;
		}
		if (t.t === 'punct' && (t.v === '[' || t.v === '(')) {
			const close = t.v === '[' ? ']' : ')';
			const out: unknown[] = [];
			while (!is(close)) {
				out.push(value());
				if (!is(close)) expect(',');
			}
			expect(close);
			return out;
		}
		throw new ShellSyntaxError(`Expected a value at ${t.pos} (a number, 'text', true, false or a list)`);
	};
	const list = (): unknown[] => {
		const v = value();
		if (!Array.isArray(v)) throw new ShellSyntaxError('Expected a list, e.g. [1, 2, 3]');
		return v;
	};
	const field = (): string => {
		const t = next();
		if (t.t === 'str') return t.v;
		if (t.t !== 'id') throw new ShellSyntaxError(`Expected a field name at ${t.pos}`);
		let name = t.v;
		while (is('.')) {
			next();
			const part = next();
			if (part.t !== 'id' && part.t !== 'num') throw new ShellSyntaxError(`Expected a field name at ${part.pos}`);
			name += `.${part.v}`;
		}
		return name;
	};
	const atom = (): FilterNode => {
		if (is('(')) {
			next();
			const inner = or();
			expect(')');
			return inner;
		}
		const name = field();
		if (word('is')) {
			next();
			const not = word('not');
			if (not) next();
			const t = next();
			if (t.t !== 'id' || t.v.toLowerCase() !== 'null') throw new ShellSyntaxError(`Expected null at ${t.pos}`);
			return { kind: 'cond', field: name, op: not ? 'is not null' : 'is null', value: null };
		}
		if (word('not')) {
			next();
			if (!word('in')) throw new ShellSyntaxError('Expected in after not');
			next();
			return { kind: 'cond', field: name, op: 'not in', value: list() };
		}
		for (const w of ['in', 'contains', 'like'] as const) {
			if (word(w)) {
				next();
				return { kind: 'cond', field: name, op: w, value: w === 'in' ? list() : value() };
			}
		}
		const t = next();
		const op = t.t === 'punct' ? OPS[t.v] : undefined;
		if (!op) throw new ShellSyntaxError(`Expected a comparison (=, !=, <, <=, >, >=, in, contains, like, is null) at ${t.pos}`);
		const v = value();
		// `x = null` reads as `x is null`.
		if (v === null && (op === '=' || op === '!=')) return { kind: 'cond', field: name, op: op === '=' ? 'is null' : 'is not null', value: null };
		return { kind: 'cond', field: name, op, value: v };
	};
	const join = (kind: 'and' | 'or', part: () => FilterNode, symbol: string): FilterNode => {
		const parts = [part()];
		while (word(kind) || is(symbol)) {
			next();
			parts.push(part());
		}
		return parts.length === 1 ? parts[0] : { kind, parts };
	};
	const and = (): FilterNode => join('and', atom, '&&');
	const or = (): FilterNode => join('or', and, '||');
	const node = or();
	while (is(';')) next();
	if (i < tokens.length) throw new ShellSyntaxError(`Unexpected "${peek()?.v}" at ${peek()?.pos}`);
	return node;
}

/** The sort field's text (`price desc, name`) as fields and directions. */
export function parseVectorSort(source: string | undefined): { field: string; dir: 'asc' | 'desc' }[] {
	const out: { field: string; dir: 'asc' | 'desc' }[] = [];
	for (const part of (source ?? '').split(',')) {
		if (!part.trim()) continue;
		const m = /^\s*(?:"((?:[^"]|"")*)"|`([^`]*)`|([A-Za-z_$][\w$.]*))\s*(asc|desc)?\s*$/i.exec(part);
		if (!m) throw new Error(`Sort by fields, e.g. price desc, name (not "${part.trim()}")`);
		out.push({ field: m[1] !== undefined ? m[1].replace(/""/g, '"') : (m[2] ?? m[3]), dir: (m[4] ?? 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc' });
	}
	return out;
}

/** The filter as JSON when it is the platform's own (`{ … }`), else undefined. */
function nativeJson(source: string): Record<string, unknown> | undefined {
	const s = source.trim();
	if (!s.startsWith('{')) return undefined;
	try {
		const parsed = JSON.parse(s) as unknown;
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
	} catch (err) {
		throw new Error(`The filter is not valid JSON: ${(err as Error).message}`);
	}
	throw new Error('The filter must be a JSON object');
}

const likeText = (v: unknown): string => String(v ?? '').replace(/^%+|%+$/g, '');

// ---------------------------------------------------------------- Qdrant

/** Qdrant: `{ must, should, must_not }`. `idField` (the point id) becomes has_id. */
export function qdrantFilter(source: string | undefined, idField: string = 'id'): Record<string, unknown> | undefined {
	if (!source?.trim()) return undefined;
	const own = nativeJson(source);
	if (own) return own;
	const node = parseVectorFilter(source);
	if (!node) return undefined;
	const cond = (n: Extract<FilterNode, { kind: 'cond' }>): Record<string, unknown> => {
		const key = n.field;
		const v = n.value;
		if (key === idField) {
			if (n.op === '=') return { must: [{ has_id: [v] }] };
			if (n.op === 'in') return { must: [{ has_id: v }] };
			if (n.op === '!=') return { must_not: [{ has_id: [v] }] };
			if (n.op === 'not in') return { must_not: [{ has_id: v }] };
			throw new Error('Point ids can be filtered with =, !=, in and not in only');
		}
		switch (n.op) {
			case '=':
			case 'contains':
				return { must: [{ key, match: { value: v } }] };
			case '!=':
				return { must_not: [{ key, match: { value: v } }] };
			case 'in':
				return { must: [{ key, match: { any: v } }] };
			case 'not in':
				return { must: [{ key, match: { except: v } }] };
			case 'like':
				return { must: [{ key, match: { text: likeText(v) } }] };
			case 'is null':
				return { must: [{ is_null: { key } }] };
			case 'is not null':
				return { must_not: [{ is_null: { key } }] };
			default: {
				const range = { '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' }[n.op];
				return { must: [{ key, range: { [range]: v } }] };
			}
		}
	};
	const walk = (n: FilterNode): Record<string, unknown> => {
		if (n.kind === 'cond') return cond(n);
		const parts = n.parts.map(walk);
		if (n.kind === 'and') {
			// Conditions side by side: their must and must_not lists together.
			const must = parts.flatMap(p => (p.should ? [p] : ((p.must as unknown[]) ?? [])));
			const mustNot = parts.flatMap(p => (p.should ? [] : ((p.must_not as unknown[]) ?? [])));
			return { ...(must.length ? { must } : {}), ...(mustNot.length ? { must_not: mustNot } : {}) };
		}
		return { should: parts };
	};
	return walk(node);
}

// ---------------------------------------------------------------- Weaviate

/** A property's value kind in Weaviate's where filter (from its dataType). */
export type WeaviateKind = 'text' | 'int' | 'number' | 'boolean' | 'date' | 'uuid';

export function weaviateKind(dataType: string | undefined): WeaviateKind {
	const t = (dataType ?? '').replace(/\[\]$/, '');
	if (t === 'int') return 'int';
	if (t === 'number') return 'number';
	if (t === 'boolean') return 'boolean';
	if (t === 'date') return 'date';
	if (t === 'uuid') return 'uuid';
	return 'text';
}

const WEAVIATE_OPS: Record<string, string> = { '=': 'Equal', '!=': 'NotEqual', '<': 'LessThan', '<=': 'LessThanEqual', '>': 'GreaterThan', '>=': 'GreaterThanEqual', like: 'Like' };

/** Weaviate's where filter (`{ operator, path, valueText }`, lists as GraphQL takes them); `kinds` per property. The object id is `id`. */
export function weaviateWhere(source: string | undefined, kinds: Record<string, WeaviateKind>): Record<string, unknown> | undefined {
	if (!source?.trim()) return undefined;
	const own = nativeJson(source);
	if (own) return own;
	const node = parseVectorFilter(source);
	if (!node) return undefined;
	const valueKey = (field: string, v: unknown): string => {
		let kind = field === 'id' ? 'text' : kinds[field.split('.')[0]];
		if (!kind) kind = typeof v === 'number' ? (Number.isInteger(v) ? 'int' : 'number') : typeof v === 'boolean' ? 'boolean' : 'text';
		const name = { text: 'Text', uuid: 'Text', int: 'Int', number: 'Number', boolean: 'Boolean', date: 'Date' }[kind];
		// GraphQL takes a list in the scalar's key (`valueText: ["a", "b"]`), REST and gRPC have `valueTextArray`.
		return `value${name}`;
	};
	const cond = (n: Extract<FilterNode, { kind: 'cond' }>): Record<string, unknown> => {
		const path = n.field === 'id' ? ['id'] : n.field.split('.');
		if (n.op === 'is null' || n.op === 'is not null') return { operator: 'IsNull', path, valueBoolean: n.op === 'is null' };
		if (n.op === 'in' || n.op === 'contains') {
			const values = Array.isArray(n.value) ? n.value : [n.value];
			return { operator: 'ContainsAny', path, [valueKey(n.field, values[0])]: values };
		}
		if (n.op === 'not in') {
			const values = n.value as unknown[];
			return { operator: 'And', operands: values.map(v => ({ operator: 'NotEqual', path, [valueKey(n.field, v)]: v })) };
		}
		const v = n.op === 'like' ? String(n.value ?? '').replace(/%/g, '*') : n.value;
		return { operator: WEAVIATE_OPS[n.op], path, [valueKey(n.field, v)]: v };
	};
	const walk = (n: FilterNode): Record<string, unknown> => (n.kind === 'cond' ? cond(n) : { operator: n.kind === 'and' ? 'And' : 'Or', operands: n.parts.map(walk) });
	return walk(node);
}

/** A REST where filter in GraphQL's syntax (the operator is an enum, keys are bare). */
export function graphqlArg(value: unknown, key?: string): string {
	if (Array.isArray(value)) return `[${value.map(v => graphqlArg(v)).join(', ')}]`;
	if (value && typeof value === 'object')
		return `{ ${Object.entries(value as Record<string, unknown>)
			.map(([k, v]) => `${k}: ${graphqlArg(v, k)}`)
			.join(', ')} }`;
	if (typeof value === 'string' && (key === 'operator' || key === 'order')) return value;
	return JSON.stringify(value);
}

// ---------------------------------------------------------------- Chroma

/** Chroma's `get` / `delete` arguments: metadata `where`, `where_document` for the document and `ids`. */
export interface ChromaFilter {
	where?: Record<string, unknown>;
	where_document?: Record<string, unknown>;
	ids?: string[];
}

const CHROMA_OPS: Record<string, string> = { '=': '$eq', '!=': '$ne', '<': '$lt', '<=': '$lte', '>': '$gt', '>=': '$gte', in: '$in', 'not in': '$nin' };

export function chromaFilter(source: string | undefined): ChromaFilter {
	if (!source?.trim()) return {};
	const own = nativeJson(source);
	if (own) return 'where' in own || 'where_document' in own || 'ids' in own ? (own as ChromaFilter) : { where: own };
	const node = parseVectorFilter(source);
	if (!node) return {};
	const out: ChromaFilter = {};
	const where: Record<string, unknown>[] = [];
	const docs: Record<string, unknown>[] = [];
	const cond = (n: Extract<FilterNode, { kind: 'cond' }>): Record<string, unknown> => {
		if (n.op === 'is null' || n.op === 'is not null') throw new Error('Chroma can not filter for missing metadata (is null)');
		if (n.op === 'like' || n.op === 'contains') return { [n.field]: { $contains: likeText(n.value) } };
		return { [n.field]: { [CHROMA_OPS[n.op]]: n.value } };
	};
	// The top level's and: ids, the document and the metadata go to their own arguments.
	const top = node.kind === 'and' ? node.parts : [node];
	for (const part of top) {
		if (part.kind === 'cond' && part.field === 'id') {
			if (part.op === '=') out.ids = [String(part.value)];
			else if (part.op === 'in') out.ids = (part.value as unknown[]).map(String);
			else throw new Error('Record ids can be filtered with = and in only');
		} else if (part.kind === 'cond' && part.field === 'document') {
			if (part.op === 'like' || part.op === 'contains' || part.op === '=') docs.push({ $contains: likeText(part.value) });
			else if (part.op === '!=') docs.push({ $not_contains: likeText(part.value) });
			else throw new Error('The document can be filtered with like, contains, = and != only');
		} else where.push(walkChroma(part, cond));
	}
	if (where.length) out.where = where.length === 1 ? where[0] : { $and: where };
	if (docs.length) out.where_document = docs.length === 1 ? docs[0] : { $and: docs };
	return out;
}

function walkChroma(n: FilterNode, cond: (n: Extract<FilterNode, { kind: 'cond' }>) => Record<string, unknown>): Record<string, unknown> {
	if (n.kind === 'cond') {
		if (n.field === 'id' || n.field === 'document') throw new Error('Filter ids and the document only at the top level, joined with and');
		return cond(n);
	}
	return { [n.kind === 'and' ? '$and' : '$or']: n.parts.map(p => walkChroma(p, cond)) };
}

// ---------------------------------------------------------------- Milvus

/** Milvus' boolean expression; `json` holds the JSON fields (`meta.color` is `meta["color"]` there). Text that does not parse is sent as written. */
export function milvusExpression(source: string | undefined, json: ReadonlySet<string> = new Set()): string {
	const text = source?.trim() ?? '';
	if (!text) return '';
	let node: FilterNode | null;
	try {
		node = parseVectorFilter(text);
	} catch {
		return text;
	}
	if (!node) return '';
	const name = (field: string): string => {
		const [head, ...rest] = field.split('.');
		if (!rest.length) return head;
		return json.has(head) || rest.length ? `${head}${rest.map(r => `[${JSON.stringify(r)}]`).join('')}` : field;
	};
	const lit = (v: unknown): string => (Array.isArray(v) ? `[${v.map(lit).join(', ')}]` : typeof v === 'string' ? JSON.stringify(v) : v === null ? 'null' : String(v));
	const walk = (n: FilterNode, nested: boolean): string => {
		if (n.kind !== 'cond') {
			const inner = n.parts.map(p => walk(p, true)).join(` ${n.kind} `);
			return nested ? `(${inner})` : inner;
		}
		const f = name(n.field);
		switch (n.op) {
			case '=':
				return `${f} == ${lit(n.value)}`;
			case 'in':
			case 'not in':
				return `${f} ${n.op} ${lit(n.value)}`;
			case 'contains':
				return `array_contains(${f}, ${lit(n.value)})`;
			case 'like':
				return `${f} like ${lit(String(n.value ?? ''))}`;
			case 'is null':
			case 'is not null':
				return `${f} ${n.op}`;
			default:
				return `${f} ${n.op} ${lit(n.value)}`;
		}
	};
	return walk(node, false);
}
