import { StreamLanguage, type StringStream } from '@codemirror/language';
import type { CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import type { Extension } from '@codemirror/state';

/**
 * The Cypher console (Neo4j, Memgraph): keywords, functions, `:Label` and `[:TYPE]`, `$parameters`,
 * strings, numbers and comments. Completes labels after `:` in a node, relationship types after `:` in
 * brackets, property keys after `.`, and keywords and functions elsewhere.
 */

const KEYWORDS =
	'match optional where return with unwind order by skip limit asc ascending desc descending create merge on set delete detach nodetach remove foreach call yield union all distinct as and or xor not in is null starts ends contains case when then else end exists count use load csv from headers fieldterminator periodic commit transactions of rows show terminate transaction transactions databases database indexes index constraints constraint procedures functions users roles privileges for require unique key node relationship drop if explain profile filter extract reduce any none single collect finish insert'.split(
		' ',
	);
const FUNCTIONS =
	'abs acos asin atan atan2 avg ceil coalesce collect cos cot count date datetime degrees duration e elementId endNode exists exp floor haversin head id keys labels last left length localdatetime localtime log log10 lower ltrim max min nodes percentileCont percentileDisc pi point properties radians rand range relationships replace reverse right round rtrim sign sin size split sqrt startNode stDev stDevP substring sum tail tan time timestamp toBoolean toFloat toInteger toLower toString toUpper trim type upper valueType'.split(
		' ',
	);
const ATOMS = ['true', 'false', 'null'];

interface State {
	/** Inside `/* … *\/`. */
	comment: boolean;
	/** Brackets opened, innermost last: `(` node, `[` relationship or list, `{` map. */
	brackets: string[];
}

/** The completions' sources: names the explorer lists for the connection. */
export interface CypherNames {
	labels: () => string[];
	types: () => string[];
	properties: () => string[];
}

const name = (word: string): string => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(word) ? word : `\`${word.replace(/`/g, '``')}\``);

export function cypherLanguage(names: CypherNames): Extension[] {
	const language = StreamLanguage.define<State>({
		startState: () => ({ comment: false, brackets: [] }),
		copyState: s => ({ comment: s.comment, brackets: [...s.brackets] }),
		token(stream: StringStream, state: State) {
			if (state.comment) {
				if (stream.skipTo('*/')) {
					stream.match('*/');
					state.comment = false;
				} else stream.skipToEnd();
				return 'comment';
			}
			if (stream.eatSpace()) return null;
			if (stream.match('//')) {
				stream.skipToEnd();
				return 'comment';
			}
			if (stream.match('/*')) {
				state.comment = true;
				return 'comment';
			}
			const ch = stream.peek();
			if (ch === '"' || ch === "'") {
				stream.next();
				let escaped = false;
				for (let c = stream.next(); c !== undefined; c = stream.next()) {
					if (c === ch && !escaped) break;
					escaped = !escaped && c === '\\';
				}
				return 'string';
			}
			if (ch === '`') {
				stream.next();
				stream.skipTo('`');
				stream.next();
				return 'variableName';
			}
			if (stream.match(/^\$(?:[A-Za-z_]\w*|\d+)/)) return 'special';
			if (stream.match(/^:\s*(?:`[^`]*`|[A-Za-z_]\w*)/)) {
				// `:Label` in a node, `:TYPE` in a relationship; a map's `key: value` is no label.
				const inMap = state.brackets.at(-1) === '{';
				return inMap ? null : state.brackets.at(-1) === '[' ? 'typeName' : 'className';
			}
			if (stream.match(/^-?\d+(\.\d+)?([eE][-+]?\d+)?/)) return 'number';
			if (ch === '(' || ch === '[' || ch === '{') {
				state.brackets.push(ch);
				stream.next();
				return 'bracket';
			}
			if (ch === ')' || ch === ']' || ch === '}') {
				state.brackets.pop();
				stream.next();
				return 'bracket';
			}
			if (stream.match(/^[A-Za-z_][\w]*/)) {
				const word = stream.current().toLowerCase();
				// `n.name`: a property, never a keyword.
				if (stream.string[stream.start - 1] === '.') return 'propertyName';
				if (ATOMS.includes(word)) return 'atom';
				if (KEYWORDS.includes(word) && word !== 'count' && word !== 'exists') return 'keyword';
				if (/^\s*\(/.test(stream.string.slice(stream.pos))) return 'function';
				if (KEYWORDS.includes(word)) return 'keyword';
				return 'variableName';
			}
			if (stream.match(/^(<-|->|-|<>|<=|>=|=~|[=<>+*/%^|])/)) return 'operator';
			stream.next();
			return null;
		},
		languageData: { commentTokens: { line: '//', block: { open: '/*', close: '*/' } } },
	});

	const complete = (context: CompletionContext): CompletionResult | null => {
		const before = context.state.sliceDoc(Math.max(0, context.pos - 200), context.pos);
		// `(n:Per|` or `[:KNO|`: labels or relationship types.
		const label = /([([])\s*[A-Za-z_]?\w*\s*((?::\s*(?:`[^`]*`|\w+)\s*)*)(?:[:|]\s*)(\w*)$/.exec(before);
		if (label && /[:|]\s*\w*$/.test(before)) {
			const word = label[3];
			const isType = label[1] === '[';
			const options = (isType ? names.types() : names.labels()).map(l => ({ label: l, apply: name(l), type: isType ? 'type' : 'class' }));
			return { from: context.pos - word.length, options, validFor: /^\w*$/ };
		}
		// `n.na|`: property keys.
		const prop = /[A-Za-z_]\w*\.(\w*)$/.exec(before);
		if (prop) return { from: context.pos - prop[1].length, options: names.properties().map(p => ({ label: p, apply: name(p), type: 'property' })), validFor: /^\w*$/ };
		const word = context.matchBefore(/[A-Za-z_]\w*/);
		if (!word || (word.from === word.to && !context.explicit)) return null;
		return {
			from: word.from,
			options: [...KEYWORDS.map(k => ({ label: k.toUpperCase(), type: 'keyword' })), ...FUNCTIONS.map(f => ({ label: f, apply: `${f}(`, type: 'function' }))],
			validFor: /^\w*$/,
		};
	};
	return [language, language.data.of({ autocomplete: complete })];
}
