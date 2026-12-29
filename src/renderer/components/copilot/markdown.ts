/**
 * The Markdown models write, as data for a Vue template (never HTML strings): headings, paragraphs,
 * lists, quotes, tables, rules and fenced code (possibly still open while it streams in), with code,
 * bold, italic, strikethrough and links inline.
 */
export type Inline = { type: 'text'; text: string } | { type: 'code'; text: string } | { type: 'strong' | 'em' | 'del'; children: Inline[] } | { type: 'link'; href: string; children: Inline[] };

export interface ListItem {
	content: Inline[];
	/** Nesting, 0 for top-level items. */
	depth: number;
}

export type Block =
	| { type: 'heading'; level: number; content: Inline[] }
	| { type: 'p'; content: Inline[] }
	| { type: 'list'; ordered: boolean; start: number; items: ListItem[] }
	| { type: 'quote'; content: Inline[] }
	| { type: 'table'; head: Inline[][]; align: ('left' | 'center' | 'right' | null)[]; rows: Inline[][][] }
	| { type: 'hr' }
	| { type: 'code'; language: string; code: string; complete: boolean };

const SAFE_LINK = /^(https?:\/\/|mailto:)/i;

export function parseInline(source: string): Inline[] {
	const out: Inline[] = [];
	let text = '';
	const flush = (): void => {
		if (text) out.push({ type: 'text', text });
		text = '';
	};
	let i = 0;
	while (i < source.length) {
		const ch = source[i];
		const rest = source.slice(i);
		if (ch === '\\' && i + 1 < source.length && /[\\`*_~[\]()#+\-.!|]/.test(source[i + 1])) {
			text += source[i + 1];
			i += 2;
			continue;
		}
		if (ch === '`') {
			const ticks = /^`+/.exec(rest)![0];
			const end = source.indexOf(ticks, i + ticks.length);
			if (end > 0) {
				flush();
				out.push({ type: 'code', text: source.slice(i + ticks.length, end).replace(/^ (.+) $/, '$1') });
				i = end + ticks.length;
				continue;
			}
		}
		const pair = /^(\*\*|__|~~)/.exec(rest)?.[1];
		if (pair) {
			const end = source.indexOf(pair, i + 2);
			if (end > i + 2) {
				flush();
				out.push({ type: pair === '~~' ? 'del' : 'strong', children: parseInline(source.slice(i + 2, end)) });
				i = end + 2;
				continue;
			}
		}
		if ((ch === '*' || ch === '_') && source[i + 1] && source[i + 1] !== ' ' && source[i + 1] !== ch) {
			// `_` only at word boundaries, so snake_case names stay as they are.
			const before = source[i - 1];
			if (ch === '*' || !before || !/\w/.test(before)) {
				let end = i + 1;
				while ((end = source.indexOf(ch, end)) > 0 && (source[end - 1] === ' ' || (ch === '_' && /\w/.test(source[end + 1] ?? '')))) end++;
				if (end > i + 1) {
					flush();
					out.push({ type: 'em', children: parseInline(source.slice(i + 1, end)) });
					i = end + 1;
					continue;
				}
			}
		}
		if (ch === '[') {
			const link = /^\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
			if (link) {
				flush();
				const children = parseInline(link[1]);
				if (SAFE_LINK.test(link[2])) out.push({ type: 'link', href: link[2], children });
				else out.push(...children);
				i += link[0].length;
				continue;
			}
		}
		text += ch;
		i++;
	}
	flush();
	return out;
}

const cells = (line: string): string[] =>
	line
		.trim()
		.replace(/^\|/, '')
		.replace(/\|$/, '')
		.split(/(?<!\\)\|/)
		.map(c => c.trim().replace(/\\\|/g, '|'));

const isTableRule = (line: string): boolean => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes('-');
const LIST_ITEM = /^(\s*)([-*+]|(\d{1,9})[.)])\s+(.*)$/;

/** Text outside code fences, as blocks. */
function parseText(source: string, out: Block[]): void {
	const lines = source.split('\n');
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		if (!line.trim()) {
			i++;
			continue;
		}
		const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
		if (heading) {
			out.push({ type: 'heading', level: heading[1].length, content: parseInline(heading[2]) });
			i++;
			continue;
		}
		if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
			out.push({ type: 'hr' });
			i++;
			continue;
		}
		if (line.includes('|') && i + 1 < lines.length && isTableRule(lines[i + 1])) {
			const head = cells(line);
			const align = cells(lines[i + 1]).map(c => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null));
			const rows: Inline[][][] = [];
			i += 2;
			while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
				const row = cells(lines[i]);
				rows.push(head.map((_, n) => parseInline(row[n] ?? '')));
				i++;
			}
			out.push({ type: 'table', head: head.map(parseInline), align, rows });
			continue;
		}
		if (/^\s*>/.test(line)) {
			const quoted: string[] = [];
			while (i < lines.length && /^\s*>/.test(lines[i])) quoted.push(lines[i++].replace(/^\s*>\s?/, ''));
			out.push({ type: 'quote', content: parseInline(quoted.join(' ')) });
			continue;
		}
		const first = LIST_ITEM.exec(line);
		if (first) {
			const ordered = !!first[3];
			const items: ListItem[] = [];
			const base = first[1].length;
			while (i < lines.length) {
				const item = LIST_ITEM.exec(lines[i]);
				if (item) {
					items.push({ depth: Math.min(3, Math.floor(Math.max(0, item[1].length - base) / 2)), content: parseInline(item[4]) });
					i++;
				} else if (lines[i].trim() && /^\s+/.test(lines[i]) && items.length) {
					// A continuation line of the item above.
					const last = items.at(-1)!;
					last.content = [...last.content, { type: 'text', text: ' ' }, ...parseInline(lines[i].trim())];
					i++;
				} else break;
			}
			out.push({ type: 'list', ordered, start: ordered ? Number(first[3]) : 1, items });
			continue;
		}
		const paragraph: string[] = [];
		while (i < lines.length && lines[i].trim() && !/^(#{1,6})\s/.test(lines[i]) && !LIST_ITEM.exec(lines[i]) && !/^\s*>/.test(lines[i]) && !(lines[i].includes('|') && i + 1 < lines.length && isTableRule(lines[i + 1])))
			paragraph.push(lines[i++].trim());
		if (!paragraph.length) paragraph.push(lines[i++].trim());
		out.push({ type: 'p', content: parseInline(paragraph.join(' ')) });
	}
}

export function parseMarkdown(source: string): Block[] {
	const out: Block[] = [];
	const lines = source.split('\n');
	let text: string[] = [];
	let i = 0;
	while (i < lines.length) {
		const fence = /^\s*(```+|~~~+)\s*([\w+#.-]*)/.exec(lines[i]);
		if (!fence) {
			text.push(lines[i++]);
			continue;
		}
		parseText(text.join('\n'), out);
		text = [];
		const marker = fence[1];
		const body: string[] = [];
		i++;
		let complete = false;
		while (i < lines.length) {
			if (lines[i].trim().startsWith(marker) && lines[i].trim().replace(/[`~]/g, '') === '') {
				complete = true;
				i++;
				break;
			}
			body.push(lines[i++]);
		}
		out.push({ type: 'code', language: fence[2].toLowerCase() || 'text', code: body.join('\n'), complete });
	}
	parseText(text.join('\n'), out);
	return out;
}
