/**
 * Text helpers for JSON and PostgreSQL array values. Both work on the text itself, never through
 * JSON.parse + stringify, so big integers (ids above 2^53), number spellings (1.0) and key order stay
 * exactly as they were.
 */

/** Re-indents JSON (two spaces) or puts it on one line; strings are copied as they are. */
function reflow(text: string, pretty: boolean): string {
	let out = '';
	let depth = 0;
	let inString = false;
	const newline = (): string => (pretty ? '\n' + '  '.repeat(depth) : '');
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			out += ch;
			if (ch === '\\') out += text[++i] ?? '';
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
		} else if (ch === '{' || ch === '[') {
			// Empty objects and arrays stay on one line.
			let j = i + 1;
			while (/\s/.test(text[j] ?? '')) j++;
			if (text[j] === (ch === '{' ? '}' : ']')) {
				out += ch + text[j];
				i = j;
				continue;
			}
			depth++;
			out += ch + newline();
		} else if (ch === '}' || ch === ']') {
			depth--;
			out += newline() + ch;
		} else if (ch === ',') out += ch + newline();
		else if (ch === ':') out += pretty ? ': ' : ':';
		else if (!/\s/.test(ch)) out += ch;
	}
	return out;
}
export const formatJson = (text: string): string => reflow(text, true);
export const compactJson = (text: string): string => reflow(text, false);

/** Why a text is not valid JSON (with line and column), or null when it is (or is empty). */
export function jsonProblem(text: string): string | null {
	if (text.trim() === '') return null;
	try {
		JSON.parse(text);
		return null;
	} catch (err) {
		const message = (err as Error).message;
		const at = /position (\d+)/.exec(message);
		if (!at || /line \d+/.test(message)) return message;
		const before = text.slice(0, Number(at[1])).split('\n');
		return `${message.replace(/\s*in JSON at position \d+.*$/, '')} (Zeile ${before.length}, Spalte ${before[before.length - 1].length + 1})`;
	}
}

/** Elements of a one-dimensional PostgreSQL array literal (`{1,"a b",NULL}`); null when it is not one. */
export function parsePgArray(text: string): (string | null)[] | null {
	const s = text.trim();
	if (s === '') return [];
	if (!s.startsWith('{') || !s.endsWith('}')) return null;
	const end = s.length - 1;
	if (s.slice(1, end).trim() === '') return [];
	const out: (string | null)[] = [];
	let i = 1;
	const skip = (): void => {
		while (i < end && /\s/.test(s[i])) i++;
	};
	for (;;) {
		skip();
		if (s[i] === '{') return null; // nested: more than one dimension
		if (s[i] === '"') {
			i++;
			let value = '';
			while (i < end && s[i] !== '"') {
				if (s[i] === '\\') i++;
				value += s[i++];
			}
			if (s[i] !== '"') return null;
			i++;
			out.push(value);
		} else {
			let value = '';
			while (i < end && s[i] !== ',') {
				if (s[i] === '"' || s[i] === '{' || s[i] === '}') return null;
				if (s[i] === '\\') i++;
				value += s[i++];
			}
			value = value.trim();
			out.push(/^null$/i.test(value) ? null : value);
		}
		skip();
		if (i >= end) return out;
		if (s[i] !== ',') return null;
		i++;
	}
}

const needsQuotes = (v: string): boolean => v === '' || /^null$/i.test(v) || /[{}",\\\s]/.test(v);
/** A PostgreSQL array literal; elements are quoted only where they have to be. */
export const formatPgArray = (items: (string | null)[]): string => `{${items.map(v => (v === null ? 'NULL' : needsQuotes(v) ? `"${v.replace(/[\\"]/g, m => '\\' + m)}"` : v)).join(',')}}`;
