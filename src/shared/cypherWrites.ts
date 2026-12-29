import { codeOf, isCypherRead } from './cypher';
import type { WriteCheck } from './sqlWrites';

/**
 * What a Cypher statement changes, for the console's safety net (see sqlWrites and writeGuard):
 * DELETE / DETACH DELETE / SET / REMOVE after a MATCH without WHERE or inline filter, any DROP, and a
 * read-only `RETURN count(*)` with the statement's own MATCH and WHERE. Works on the code without
 * strings, quoted names and comments (cypher.codeOf), so keywords inside them never count. Only the
 * simple form is judged: one MATCH, an optional WHERE, the write clause. Anything else (WITH, UNWIND,
 * OPTIONAL MATCH, several MATCH clauses) is left to the protected-environment question.
 */

interface Tok {
	/** Words lowercased, symbols as written. */
	text: string;
	word: boolean;
	from: number;
	to: number;
	/** Brackets of any kind around the token. */
	depth: number;
	/** The innermost open bracket around it: `(` node, `[` relationship, `{` map. */
	inside?: string;
}

function tokenize(code: string): Tok[] {
	const tokens: Tok[] = [];
	const open: string[] = [];
	const words = /[A-Za-z_][A-Za-z0-9_]*|\S/g;
	let m: RegExpExecArray | null;
	while ((m = words.exec(code))) {
		const text = m[0];
		const word = /^[A-Za-z_]/.test(text);
		if (!word && ')]}'.includes(text)) open.pop();
		tokens.push({ text: word ? text.toLowerCase() : text, word, from: m.index, to: m.index + text.length, depth: open.length, inside: open[open.length - 1] });
		if (!word && '([{'.includes(text)) open.push(text);
	}
	return tokens;
}

/** Words that start a clause (at the top level, not a property, label, parameter or map key). */
const CLAUSES = new Set(['match', 'optional', 'where', 'with', 'unwind', 'call', 'union', 'merge', 'create', 'foreach', 'load', 'return', 'order', 'skip', 'limit', 'delete', 'detach', 'nodetach', 'set', 'remove', 'use', 'yield', 'finish', 'drop']);
const WRITE_CLAUSES = new Set(['delete', 'detach', 'nodetach', 'set', 'remove']);

const NOTHING: WriteCheck = { kind: 'other', unfiltered: false, dml: false, lang: 'cypher' };

/** What a Cypher statement changes; `other` for reads and the forms not judged. */
export function analyzeCypherWrite(sql: string): WriteCheck {
	const code = codeOf(sql);
	const all = tokenize(code);
	/** A clause word: a keyword at the top level, not `n.set`, `:Delete`, `$remove` or `{set: 1}`. */
	const isClause = (t: Tok, i: number): boolean => {
		if (!t.word || t.depth !== 0 || !CLAUSES.has(t.text)) return false;
		const before = all[i - 1]?.text;
		const after = all[i + 1]?.text;
		return before !== '.' && before !== ':' && before !== '$' && after !== ':';
	};
	const text = (from: number, to: number): string => sql.slice(from, to).trim().replace(/;\s*$/, '').trim();
	const first = all.findIndex(t => t.word);
	if (first < 0) return NOTHING;
	const verb = all[first].text;
	if (verb === 'drop') return { kind: 'drop', unfiltered: false, dml: false, lang: 'cypher', op: 'DROP', target: text(all[first].to, sql.length) };
	if (verb !== 'match') return NOTHING;

	const clauses = all.map((t, i) => (isClause(t, i) ? i : -1)).filter(i => i >= 0);
	// The write clause: right after MATCH (and WHERE), or inside `CALL { WITH n DELETE n } IN TRANSACTIONS`.
	const writeAt = clauses.find(i => WRITE_CLAUSES.has(all[i].text));
	const callAt = clauses.find(i => all[i].text === 'call');
	let write: { at: number; end: number } | undefined;
	if (callAt !== undefined && (writeAt === undefined || callAt < writeAt)) {
		const body = inTransactions(all, callAt, code);
		if (!body) return { ...NOTHING, dml: true, kind: kindOf(code) };
		write = body;
	} else if (writeAt !== undefined) write = { at: writeAt, end: clauses.find(i => i > writeAt && !WRITE_CLAUSES.has(all[i].text)) ?? all.length };
	if (!write) return NOTHING;
	/** Where the write starts at the top level: its clause, or the CALL around it. */
	const writeStart = callAt !== undefined && write.at > callAt ? callAt : write.at;
	const words = clauses.filter(i => i < writeStart).map(i => all[i].text);
	const writeTok = all[write.at];
	const detach = writeTok.text === 'detach' || writeTok.text === 'nodetach';
	const opWord = detach ? `${writeTok.text.toUpperCase()} DELETE` : writeTok.text.toUpperCase();
	const kind: WriteCheck['kind'] = opWord.endsWith('DELETE') ? 'delete' : 'update';
	const base = { lang: 'cypher' as const, op: opWord, kind, dml: true };
	// One MATCH and at most one WHERE before the write: the simple form.
	if (words[0] !== 'match' || words.filter(w => w === 'match').length !== 1 || words.some(w => w !== 'match' && w !== 'where')) return { ...base, unfiltered: false };
	const whereAt = clauses.find(i => i < writeStart && all[i].text === 'where');
	const pattern = all.slice(first + 1, whereAt ?? writeStart);
	if (!pattern.length) return { ...base, unfiltered: false };
	const patternText = text(pattern[0].from, pattern[pattern.length - 1].to);
	const condition = whereAt !== undefined ? text(all[whereAt].to, all[writeStart].from) : '';
	// A property map or a WHERE inside the pattern filters as well.
	const inlineFilter = pattern.some(t => t.text === '{' || (t.word && t.text === 'where'));
	const unfiltered = whereAt === undefined && !inlineFilter;
	// A new line before RETURN: a `//` comment at the end of the condition would hide it otherwise.
	const where = condition ? ` WHERE ${condition}` : '';
	const counted = (read: string): { countSql?: string } => (isCypherRead(read) ? { countSql: read } : {});

	// One node pattern `(n)`, `(n:Person)`, `(n:A:B {…})`: what is deleted or changed are exactly those nodes.
	const single = pattern[0].text === '(' && pattern[pattern.length - 1].text === ')' && pattern.slice(1, -1).every(t => t.depth > 0);
	if (single) {
		const colon = pattern.findIndex(t => t.text === ':' && t.depth === 1);
		const labelEnd = pattern.findIndex((t, i) => i > colon && ((t.depth === 1 && (t.text === '{' || (t.word && t.text === 'where'))) || i === pattern.length - 1));
		// From the source: a quoted label (`My Label`) is blank in the code.
		const label = colon > 0 && labelEnd > colon ? text(pattern[colon].to, pattern[labelEnd].from) : '';
		return {
			...base,
			unfiltered,
			scope: label ? 'label' : 'all',
			...(label ? { target: label } : {}),
			unit: 'node',
			...counted(`MATCH ${patternText}${where}\nRETURN count(*)`),
		};
	}
	// A path: counted only when one variable is deleted (its distinct nodes or relationships).
	const deleted = all.slice(write.at + (detach ? 2 : 1), write.end).filter(t => t.text !== ';');
	const variable = deleted.length === 1 && deleted[0].word ? code.slice(deleted[0].from, deleted[0].to) : undefined;
	const bound = variable ? pattern.find(t => t.word && code.slice(t.from, t.to) === variable && (t.inside === '(' || t.inside === '[') && pattern[pattern.indexOf(t) - 1]?.text !== ':') : undefined;
	const unit = bound?.inside === '[' ? 'relationship' : 'node';
	return {
		...base,
		unfiltered,
		scope: 'pattern',
		target: patternText,
		...(kind === 'delete' && bound && !unfiltered ? { unit, ...counted(`MATCH ${patternText}${where}\nRETURN count(DISTINCT ${variable})`) } : {}),
	};
}

/** `CALL { WITH n DETACH DELETE n } IN TRANSACTIONS …`: the body's write clause, when the body is nothing more. */
function inTransactions(all: Tok[], callAt: number, code: string): { at: number; end: number } | undefined {
	if (all[callAt + 1]?.text !== '{') return undefined;
	const close = all.findIndex((t, i) => i > callAt + 1 && t.text === '}' && t.depth === 0);
	if (close < 0 || all[close + 1]?.text !== 'in' || all[close + 2]?.text !== 'transactions') return undefined;
	const body = code.slice(all[callAt + 1].to, all[close].from);
	if (!/^\s*with\s+[A-Za-z_]\w*\s+((detach|nodetach)\s+)?delete\s+[A-Za-z_]\w*\s*$/i.test(body)) return undefined;
	const at = all.findIndex((t, i) => i > callAt + 3 && i < close && t.depth === 1 && (t.text === 'detach' || t.text === 'nodetach' || t.text === 'delete'));
	return at < 0 ? undefined : { at, end: close };
}

/** Delete or update, for a statement that is not judged further. */
const kindOf = (code: string): WriteCheck['kind'] => (/\bdelete\b/i.test(code) ? 'delete' : 'update');
