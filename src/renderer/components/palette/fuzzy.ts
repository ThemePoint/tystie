/**
 * Fuzzy matching for the command palette. Cheap enough to run over tens of thousands of names per
 * keystroke: plain string scans, no allocations per candidate beyond the query tokens.
 */

/** A searchable text in lower case, with where its words start (computed once, when the index is built). */
export interface Haystack {
	lower: string;
	/** 1 where a word starts: the text's start, after a separator (`_`, `.`, space, …) or at a camelCase hump. */
	starts: Uint8Array;
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** ASCII by char code (the common case), the rest by Unicode class. */
function isAlnum(ch: string): boolean {
	const code = ch.charCodeAt(0);
	if (code < 128) return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
	return LETTER_OR_DIGIT.test(ch);
}
const isUpper = (ch: string): boolean => ch !== ch.toLowerCase();
const isLowerAscii = (code: number): boolean => code >= 97 && code <= 122;

export function haystack(text: string): Haystack {
	let lower = text.toLowerCase();
	// A few letters change length when lower-cased (İ): then per character, so indexes stay aligned.
	if (lower.length !== text.length) lower = Array.from(text, ch => (ch.toLowerCase().length === ch.length ? ch.toLowerCase() : ch)).join('');
	const starts = new Uint8Array(lower.length);
	if (!text) return { lower, starts };
	starts[0] = 1;
	for (let i = 1; i < text.length; i++) {
		const prev = text.charCodeAt(i - 1);
		const code = text.charCodeAt(i);
		if (prev < 128 && code < 128) {
			// ASCII: after a separator, or an upper-case letter after a lower-case one or a digit.
			const prevAlnum = (prev >= 48 && prev <= 57) || (prev >= 65 && prev <= 90) || isLowerAscii(prev);
			starts[i] = !prevAlnum || (code >= 65 && code <= 90 && (isLowerAscii(prev) || (prev >= 48 && prev <= 57))) ? 1 : 0;
		} else {
			const ch = text[i];
			const before = text[i - 1];
			starts[i] = !isAlnum(before) || (isUpper(ch) && !isUpper(before) && isAlnum(before)) ? 1 : 0;
		}
	}
	return { lower, starts };
}

const wordStart = (hay: Haystack, i: number): boolean => hay.starts[i] === 1;

/**
 * How well one query token (lower case, no spaces) matches `hay`; 0 is no match. Exact beats prefix,
 * prefix beats a word start inside, that beats any substring, and that beats letters in order
 * (`ordit` for `order_items`), where hits on word starts and runs of letters count more.
 */
export function scoreToken(hay: Haystack, token: string): number {
	const text = hay.lower;
	if (!token) return 1;
	if (text === token) return 1000;
	if (text.startsWith(token)) return 900 - Math.min(80, text.length - token.length);
	let at = text.indexOf(token);
	if (at >= 0) {
		const first = at;
		// Prefer a hit at a word start anywhere over the first plain one.
		for (; at >= 0; at = text.indexOf(token, at + 1)) if (wordStart(hay, at)) return 700 - Math.min(80, at);
		return 450 - Math.min(80, first);
	}
	// Letters in order. The first one must start a word, or "a" would match nearly everything.
	let score = 0;
	let prev = -2;
	let start = -1;
	for (let i = 0, j = 0; j < token.length; j++) {
		const ch = token[j];
		let found = -1;
		// Take the next word start holding the letter when there is one close by, else the next hit.
		for (let k = i; k < text.length; k++) {
			if (found >= 0 && k - found > 8) break;
			if (text[k] !== ch) continue;
			if (found < 0) found = k;
			if (k === prev + 1 || wordStart(hay, k)) {
				found = k;
				break;
			}
		}
		if (found < 0) return 0;
		if (start < 0) {
			if (!wordStart(hay, found)) return 0;
			start = found;
		}
		score += found === prev + 1 ? 12 : wordStart(hay, found) ? 10 : 1;
		prev = found;
		i = found + 1;
	}
	const span = prev - start + 1;
	if (span > token.length * 4 + 4) return 0;
	return 100 + score - Math.min(60, span - token.length) - Math.min(30, start);
}

/** Query split into lower-case tokens; every token has to match. */
export const tokenize = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * Scores a candidate by its label and its context (connection, schema, keywords): each token must hit
 * one of them; hits in the label count fully, in the context half. 0: not every token matched.
 */
export function scoreItem(label: Haystack, context: Haystack | null, tokens: string[]): number {
	let total = 0;
	for (const token of tokens) {
		const own = scoreToken(label, token);
		// The context counts half, so it cannot beat a label hit of 500 or more: not scanned then.
		const around = context && own < 500 ? scoreToken(context, token) * 0.5 : 0;
		const best = Math.max(own, around);
		if (!best) return 0;
		total += best;
	}
	return total;
}
