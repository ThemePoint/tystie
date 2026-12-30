import { StreamLanguage, type StringStream } from '@codemirror/language';
import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import type { Extension } from '@codemirror/state';

/**
 * LogQL in the editor (Grafana Loki): stream selectors, line filters (`|=`, `!~`), parsers and
 * formatters after `|`, range aggregations, durations, strings and `#` comments. Completes label
 * names inside `{…}` and their values after `label=`, asked through connections.timeseries (`api`),
 * so auth headers stay in main, and functions and pipeline stages elsewhere.
 */

const RANGE_FUNCTIONS = 'rate count_over_time bytes_rate bytes_over_time absent_over_time sum_over_time avg_over_time max_over_time min_over_time first_over_time last_over_time stdvar_over_time stddev_over_time quantile_over_time rate_counter'.split(
	' ',
);
const AGGREGATIONS = 'sum avg min max stddev stdvar count topk bottomk sort sort_desc approx_topk label_replace vector'.split(' ');
const STAGES = 'json logfmt regexp pattern unpack line_format label_format keep drop decolorize unwrap'.split(' ');
const KEYWORDS = 'by without on ignoring group_left group_right bool and or unless offset ip duration duration_seconds bytes'.split(' ');

interface State {
	/** Inside `{…}`: label matchers. */
	selector: boolean;
	/** Inside a back-quoted raw string that spans lines. */
	raw: boolean;
}

/** Label names and values are looked up over the last 12 hours (the driver picks the span). */
function lookups(connectionId: () => string | undefined): { labels: () => Promise<string[]>; values: (label: string) => Promise<string[]> } {
	const cache = new Map<string, { at: number; data: Promise<string[]> }>();
	const ask = (path: string): Promise<string[]> => {
		const id = connectionId();
		if (!id) return Promise.resolve([]);
		const key = `${id}\u0000${path}`;
		const hit = cache.get(key);
		if (hit && Date.now() - hit.at < 60_000) return hit.data;
		const data = window.api.connections
			.timeseries(id, { op: 'api', path })
			.then(reply => (reply.op === 'api' && Array.isArray(reply.data) ? reply.data.filter((x): x is string => typeof x === 'string') : []))
			// Not connected, or the server leaves the endpoint out: nothing to complete.
			.catch(() => []);
		if (cache.size > 200) cache.clear();
		cache.set(key, { at: Date.now(), data });
		return data;
	};
	return { labels: () => ask('labels'), values: label => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(label) ? ask(`label/${label}/values`) : Promise.resolve([])) };
}

export function logqlLanguage(connectionId: () => string | undefined): Extension[] {
	const language = StreamLanguage.define<State>({
		startState: () => ({ selector: false, raw: false }),
		copyState: s => ({ ...s }),
		token(stream: StringStream, state: State) {
			if (state.raw) {
				if (stream.skipTo('`')) {
					stream.next();
					state.raw = false;
				} else stream.skipToEnd();
				return 'string';
			}
			if (stream.eatSpace()) return null;
			if (stream.match('#')) {
				stream.skipToEnd();
				return 'comment';
			}
			const ch = stream.peek();
			if (ch === '"') {
				stream.next();
				let escaped = false;
				for (let c = stream.next(); c !== undefined; c = stream.next()) {
					if (c === '"' && !escaped) break;
					escaped = !escaped && c === '\\';
				}
				return 'string';
			}
			if (ch === '`') {
				stream.next();
				if (stream.skipTo('`')) stream.next();
				else {
					stream.skipToEnd();
					state.raw = true;
				}
				return 'string';
			}
			if (ch === '{') {
				state.selector = true;
				stream.next();
				return 'brace';
			}
			if (ch === '}') {
				state.selector = false;
				stream.next();
				return 'brace';
			}
			// Line filters and the pipe between stages.
			if (stream.match(/^(\|=|\|~|!=|!~|\|>|!>)/)) return 'operator';
			if (stream.match('|')) return 'operator';
			if (stream.match(/^\[\s*\d+(\.\d+)?(ms|s|m|h|d|w|y)(\d+(ms|s|m|h|d|w|y))*\s*\]/)) return 'number';
			if (stream.match(/^\d+(\.\d+)?(ms|s|m|h|d|w|y|[kKMGT]i?B|B)\b/)) return 'number';
			if (stream.match(/^-?\d+(\.\d+)?([eE][-+]?\d+)?/)) return 'number';
			if (stream.match(/^[A-Za-z_][\w.]*/)) {
				const word = stream.current();
				if (state.selector) return 'labelName';
				if (RANGE_FUNCTIONS.includes(word) || AGGREGATIONS.includes(word)) return 'function';
				if (STAGES.includes(word)) return 'keyword';
				if (KEYWORDS.includes(word)) return 'keyword';
				return 'labelName';
			}
			if (stream.match(/^(=~|==|!=|>=|<=|[=<>+\-*/%^,()])/)) return 'operator';
			stream.next();
			return null;
		},
		languageData: { commentTokens: { line: '#' } },
	});

	const { labels, values } = lookups(connectionId);
	const complete = async (context: CompletionContext): Promise<CompletionResult | null> => {
		const before = context.state.sliceDoc(Math.max(0, context.pos - 300), context.pos);
		const open = before.lastIndexOf('{');
		const inSelector = open >= 0 && before.lastIndexOf('}') < open;
		if (inSelector) {
			// `{app="ap|`: the label's values.
			const value = /([A-Za-z_]\w*)\s*(?:=~|!~|!=|=)\s*"([^"]*)$/.exec(before);
			if (value) return { from: context.pos - value[2].length, options: (await values(value[1])).map(v => ({ label: v, type: 'text' })), validFor: /^[^"]*$/ };
			// `{ap|` or `{app="x", en|`: label names.
			const name = /(?:^|[{,]\s*)([A-Za-z_]\w*)?$/.exec(before.slice(open));
			if (name) return { from: context.pos - (name[1]?.length ?? 0), options: (await labels()).filter(l => !l.startsWith('__')).map(l => ({ label: l, type: 'property' })), validFor: /^\w*$/ };
			return null;
		}
		const word = context.matchBefore(/[A-Za-z_]\w*/);
		if (!word || (word.from === word.to && !context.explicit)) return null;
		const afterPipe = /\|\s*\w*$/.test(before);
		const options = afterPipe
			? STAGES.map(s => ({ label: s, type: 'keyword' }))
			: [...RANGE_FUNCTIONS.map(f => ({ label: f, apply: `${f}(`, type: 'function' })), ...AGGREGATIONS.map(f => ({ label: f, type: 'function' })), ...KEYWORDS.map(k => ({ label: k, type: 'keyword' }))];
		return { from: word.from, options, validFor: /^\w*$/ };
	};
	return [language, language.data.of({ autocomplete: complete })];
}
