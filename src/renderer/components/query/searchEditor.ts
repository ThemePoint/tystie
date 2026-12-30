import { StreamLanguage, type StringStream } from '@codemirror/language';
import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import type { Extension } from '@codemirror/state';

/**
 * The OpenSearch / Elasticsearch console: Dev Tools requests (`GET orders/_search` and a JSON body)
 * and SQL. Highlights methods, paths, JSON keys, strings and numbers, SQL keywords and comments.
 * Completes methods and endpoints at the start of a line, indices in a path and after FROM.
 */

const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'HEAD'];
const ENDPOINTS = [
	'_search',
	'_count',
	'_mapping',
	'_settings',
	'_alias',
	'_stats',
	'_doc/',
	'_update/',
	'_bulk',
	'_msearch',
	'_mget',
	'_delete_by_query',
	'_update_by_query',
	'_field_caps',
	'_validate/query',
	'_cat/indices',
	'_cat/aliases',
	'_cat/shards',
	'_cat/nodes',
	'_cat/health',
	'_cat/count',
	'_cat/allocation',
	'_cat/templates',
	'_cluster/health',
	'_cluster/settings',
	'_cluster/stats',
	'_cluster/allocation/explain',
	'_nodes/stats',
	'_tasks',
	'_data_stream',
	'_index_template',
	'_plugins/_sql',
	'_plugins/_ppl',
	'_sql?format=json',
];
const DSL_KEYS = [
	'query',
	'size',
	'from',
	'sort',
	'_source',
	'aggs',
	'track_total_hits',
	'search_after',
	'match',
	'match_all',
	'match_phrase',
	'multi_match',
	'term',
	'terms',
	'range',
	'exists',
	'bool',
	'must',
	'filter',
	'should',
	'must_not',
	'nested',
	'path',
	'query_string',
	'wildcard',
	'prefix',
	'ids',
	'geo_distance',
	'date_histogram',
	'histogram',
	'avg',
	'sum',
	'min',
	'max',
	'cardinality',
	'value_count',
	'stats',
	'top_hits',
	'field',
	'calendar_interval',
	'order',
	'gte',
	'lte',
	'gt',
	'lt',
	'highlight',
	'fields',
];
const SQL_WORDS = 'select from where and or not in is null like between group by order asc desc limit offset having as count sum avg min max distinct show tables describe match match_phrase query nested true false case when then else end'.split(' ');

interface State {
	/** At the start of a statement line (method or SQL keyword expected). */
	lineStart: boolean;
	/** On a request line, after the method: the path follows. */
	path: boolean;
	/** Inside `"""…"""`. */
	triple: boolean;
}

/**
 * `own`: another platform's requests in the same form (the vector databases): whole paths to complete,
 * `{c}` standing for each collection, and the keys of its bodies.
 */
export function searchLanguage(indices: () => string[], own?: { paths: string[]; keys: string[] }): Extension[] {
	const language = StreamLanguage.define<State>({
		startState: () => ({ lineStart: true, path: false, triple: false }),
		token(stream: StringStream, state: State) {
			if (stream.sol()) {
				state.lineStart = true;
				state.path = false;
			}
			if (state.triple) {
				if (stream.skipTo('"""')) {
					stream.match('"""');
					state.triple = false;
				} else stream.skipToEnd();
				return 'string';
			}
			if (stream.eatSpace()) return null;
			if (state.lineStart && (stream.match('#') || stream.match('//'))) {
				stream.skipToEnd();
				return 'comment';
			}
			if (stream.match('--')) {
				stream.skipToEnd();
				return 'comment';
			}
			if (state.lineStart && stream.match(/^(GET|POST|PUT|DELETE|HEAD|PATCH)(?=\s)/i)) {
				state.lineStart = false;
				state.path = true;
				return 'keyword';
			}
			state.lineStart = false;
			if (state.path) {
				stream.match(/^\S+/);
				state.path = false;
				return 'url';
			}
			if (stream.match('"""')) {
				state.triple = true;
				return 'string';
			}
			const quote = stream.peek();
			if (quote === '"' || quote === "'") {
				stream.next();
				let escaped = false;
				for (let ch = stream.next(); ch !== undefined; ch = stream.next()) {
					if (ch === quote && !escaped) break;
					escaped = !escaped && ch === '\\';
				}
				// A JSON key: a string followed by a colon.
				return quote === '"' && /^\s*:/.test(stream.string.slice(stream.pos)) ? 'propertyName' : 'string';
			}
			if (stream.match('`')) {
				stream.skipTo('`');
				stream.next();
				return 'variableName';
			}
			if (stream.match(/^-?\d+(\.\d+)?([eE][-+]?\d+)?/)) return 'number';
			if (stream.match(/^(true|false|null)\b/)) return 'atom';
			if (stream.match(/^[A-Za-z_][\w.]*/)) return SQL_WORDS.includes(stream.current().toLowerCase()) ? 'keyword' : null;
			stream.next();
			return null;
		},
	});
	const complete = (context: CompletionContext): CompletionResult | null => {
		const line = context.state.doc.lineAt(context.pos);
		const before = line.text.slice(0, context.pos - line.from);
		// The method at the start of a line.
		const method = /^\s*([A-Za-z]*)$/.exec(before);
		if (method && (method[1] || context.explicit)) return { from: context.pos - method[1].length, options: METHODS.map(label => ({ label, type: 'keyword', apply: `${label} ` })), validFor: /^[A-Za-z]*$/ };
		// The path: indices, then endpoints.
		const path = /^\s*(GET|POST|PUT|DELETE|HEAD|PATCH)\s+(\S*)$/i.exec(before);
		if (path && own) {
			const names = indices();
			const options = own.paths.flatMap(p => (p.includes('{c}') ? names.map(n => p.replace('{c}', n)) : [p])).map(label => ({ label, type: label.includes('/') ? 'function' : 'class' }));
			return { from: context.pos - path[2].length, options, validFor: /^[\w./{}?=&$-]*$/ };
		}
		if (path) {
			const segment = /[^/]*$/.exec(path[2])?.[0] ?? '';
			const options = [...(path[2].includes('/') ? [] : indices().map(label => ({ label, type: 'class' }))), ...ENDPOINTS.map(label => ({ label, type: 'function' }))];
			return { from: context.pos - segment.length, options, validFor: /^[\w.*,?=-]*$/ };
		}
		// SQL: indices after FROM.
		const from = /\bfrom\s+`?([\w.*-]*)$/i.exec(before);
		if (from) return { from: context.pos - from[1].length, options: indices().map(label => ({ label, type: 'class' })), validFor: /^[\w.*-]*$/ };
		// Query DSL keys inside a string.
		const key = /"([\w.]*)$/.exec(before);
		if (key) return { from: context.pos - key[1].length, options: (own?.keys ?? DSL_KEYS).map(label => ({ label, type: 'property' })), validFor: /^[\w.$]*$/ };
		const word = context.matchBefore(/[A-Za-z_]\w*/);
		if (!word) return null;
		return { from: word.from, options: SQL_WORDS.map(w => ({ label: w.toUpperCase(), type: 'keyword' })), validFor: /^\w*$/ };
	};
	return [language, language.data.of({ autocomplete: complete })];
}
