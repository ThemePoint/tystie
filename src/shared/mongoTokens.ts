/** Tokens of mongosh source (values, documents, filter expressions); shared by the driver and the data view. */

export class ShellSyntaxError extends Error {}

/** `pos`…`end`: where the token stands in the source. */
export type Token = { t: 'id' | 'str' | 'num' | 'punct' | 'regex'; v: string; flags?: string; pos: number; end: number };

const PUNCT = '{}[]():,.;';

export function tokenize(src: string): Token[] {
	const out: Token[] = [];
	let i = 0;
	// A slash starts a regex where a value is expected, not after a value.
	const valueEnded = (): boolean => {
		const last = out[out.length - 1];
		return !!last && (last.t !== 'punct' || last.v === ')' || last.v === ']' || last.v === '}');
	};
	while (i < src.length) {
		const ch = src[i];
		if (/\s/.test(ch)) {
			i++;
		} else if (src.startsWith('//', i)) {
			while (i < src.length && src[i] !== '\n') i++;
		} else if (src.startsWith('/*', i)) {
			const end = src.indexOf('*/', i + 2);
			i = end < 0 ? src.length : end + 2;
		} else if (ch === '"' || ch === "'" || ch === '`') {
			const start = i++;
			let v = '';
			while (i < src.length && src[i] !== ch) {
				if (src[i] === '\\') {
					const n = src[++i];
					const esc: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', 0: '\0' };
					if (n === 'u') {
						v += String.fromCharCode(parseInt(src.slice(i + 1, i + 5), 16));
						i += 4;
					} else v += esc[n] ?? n;
					i++;
				} else v += src[i++];
			}
			if (i >= src.length) throw new ShellSyntaxError(`Unterminated string at ${start}`);
			i++;
			out.push({ t: 'str', v, pos: start, end: i });
		} else if (ch === '/' && !valueEnded()) {
			const start = i++;
			let v = '';
			let inClass = false;
			while (i < src.length && (src[i] !== '/' || inClass)) {
				if (src[i] === '\\') v += src[i++];
				else if (src[i] === '[') inClass = true;
				else if (src[i] === ']') inClass = false;
				v += src[i++];
			}
			if (i >= src.length) throw new ShellSyntaxError(`Unterminated regex at ${start}`);
			i++;
			let flags = '';
			while (/[a-z]/i.test(src[i] ?? '')) flags += src[i++];
			out.push({ t: 'regex', v, flags, pos: start, end: i });
		} else if (/[0-9]/.test(ch) || ((ch === '-' || ch === '+' || ch === '.') && /[0-9.]/.test(src[i + 1] ?? '') && !valueEnded())) {
			const m = /^[-+]?(0x[0-9a-f]+|(\d+\.?\d*|\.\d+)(e[-+]?\d+)?)/i.exec(src.slice(i));
			if (!m) throw new ShellSyntaxError(`Bad number at ${i}`);
			out.push({ t: 'num', v: m[0], pos: i, end: i + m[0].length });
			i += m[0].length;
		} else if (/[A-Za-z_$]/.test(ch)) {
			const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i));
			out.push({ t: 'id', v: m?.[0] ?? ch, pos: i, end: i + (m?.[0].length ?? 1) });
			i += m?.[0].length ?? 1;
		} else if (PUNCT.includes(ch)) {
			out.push({ t: 'punct', v: ch, pos: i, end: ++i });
		} else if (/[=!<>&|~]/.test(ch)) {
			// Comparison and logic operators, for filter expressions (`country = "DE" and total > 100`).
			const m = /^(==|!=|<>|<=|>=|&&|\|\||=|<|>|!|~)/.exec(src.slice(i));
			if (!m) throw new ShellSyntaxError(`Unexpected "${ch}" at ${i}`);
			out.push({ t: 'punct', v: m[0], pos: i, end: i + m[0].length });
			i += m[0].length;
		} else throw new ShellSyntaxError(`Unexpected "${ch}" at ${i}`);
	}
	return out;
}
