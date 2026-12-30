import type { CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete';
import { PGVECTOR_FUNCTIONS, PGVECTOR_OPERATORS } from '../../../shared/vectors';

/** Functions only pgvector has (avg and sum are completed as SQL already). */
const FUNCTIONS = PGVECTOR_FUNCTIONS.filter(f => f !== 'avg' && f !== 'sum');

/**
 * pgvector in the SQL editor of Postgres connections: its distance operators after `<`
 * (`embedding <=> '[…]'`) and its functions by name, each with what it computes.
 */
export const pgvectorCompletion: CompletionSource = (context: CompletionContext): CompletionResult | null => {
	const operator = context.matchBefore(/<[-=#+~%]?$/);
	if (operator && /\s$|^$/.test(context.state.sliceDoc(Math.max(0, operator.from - 1), operator.from))) {
		return {
			from: operator.from,
			options: PGVECTOR_OPERATORS.map(o => ({ label: o.op, type: 'keyword', detail: o.detail, section: 'pgvector' })),
			validFor: /^<[-=#+~%]?>?$/,
		};
	}
	const word = context.matchBefore(/[a-z_]+/i);
	if (!word || (word.to - word.from < 2 && !context.explicit)) return null;
	if (/[.\w"]$/.test(context.state.sliceDoc(Math.max(0, word.from - 1), word.from))) return null;
	return {
		from: word.from,
		options: FUNCTIONS.map(f => ({ label: f, type: 'function', detail: 'pgvector', apply: `${f}(` })),
		validFor: /^[a-z_]*$/i,
	};
};
