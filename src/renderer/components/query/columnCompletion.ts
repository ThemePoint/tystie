import type { CompletionContext, CompletionResult, CompletionSource } from '@codemirror/autocomplete';
import { statementAt } from '../../../shared/sqlStatements';
import type { PlatformId } from '../../../shared/platforms';

/** schema → table → column names. */
export type ColumnNames = Record<string, Record<string, string[]>>;

const NAME = String.raw`(?:"[^"]+"|\x60[^\x60]+\x60|\[[^\]]+\]|[\w$]+)`;
/** Words after a table that are not its alias. */
const NOT_ALIAS = 'from where on using join inner left right full outer cross natural group order limit offset having union intersect except set values select returning window fetch for lateral and or'.split(' ');
/** A table after FROM, JOIN, UPDATE, INTO or a comma (FROM a, b), with an optional schema and alias. */
const TABLE_REF = new RegExp(String.raw`(?:\bfrom|\bjoin|\bupdate|\binto|,)\s+(${NAME}(?:\s*\.\s*${NAME})?)(?:\s+(?:as\s+)?(?!(?:${NOT_ALIAS.join('|')})\b)([\w$]+))?`, 'gi');
const unquote = (name: string): string => name.trim().replace(/^["`[]|["`\]]$/g, '');

/** Tables the statement reads or writes, with the alias it gives them. */
export function tablesIn(statement: string): { schema?: string; table: string; alias?: string }[] {
	// Comments and strings out, so a table name inside them is not taken.
	const code = statement.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, m => ' '.repeat(m.length));
	const found: { schema?: string; table: string; alias?: string }[] = [];
	for (const match of code.matchAll(TABLE_REF)) {
		const parts = match[1].split(/\s*\.\s*/).map(unquote);
		const alias = match[2];
		found.push(parts.length > 1 ? { schema: parts[0], table: parts[1], ...(alias ? { alias } : {}) } : { table: parts[0], ...(alias ? { alias } : {}) });
	}
	return found;
}

/** Columns of `table` (in `schema`, else the default schema, else any schema); undefined: not a known table. */
function columnsOf(names: ColumnNames, table: string, schema: string | undefined, fallback: string | undefined): string[] | undefined {
	const find = (tables: Record<string, string[]> | undefined): string[] | undefined => {
		if (!tables) return undefined;
		if (tables[table]) return tables[table];
		const key = Object.keys(tables).find(k => k.toLowerCase() === table.toLowerCase());
		return key ? tables[key] : undefined;
	};
	if (schema) return find(names[schema] ?? names[Object.keys(names).find(k => k.toLowerCase() === schema.toLowerCase()) ?? '']);
	return (
		find(fallback ? names[fallback] : undefined) ??
		Object.values(names)
			.map(find)
			.find(c => c?.length)
	);
}

/**
 * Column names without a table in front (`select na|`): the columns of the tables the statement names
 * in FROM, JOIN, UPDATE or INTO. `alias.` and `table.` are completed by the SQL language itself.
 */
export function columnCompletion(engine: PlatformId, names: () => ColumnNames, defaultSchema: () => string | undefined): CompletionSource {
	return (context: CompletionContext): CompletionResult | null => {
		const word = context.matchBefore(/[\w$]*/);
		if (!word || (word.from === word.to && !context.explicit)) return null;
		if (/[.\w"`\]]$/.test(context.state.sliceDoc(Math.max(0, word.from - 1), word.from))) return null;
		const source = context.state.doc.toString();
		const statement = statementAt(source, engine, context.pos);
		if (!statement) return null;
		const owners = new Map<string, string[]>();
		for (const ref of tablesIn(statement.text)) {
			const columns = columnsOf(names(), ref.table, ref.schema, defaultSchema());
			for (const column of columns ?? []) owners.set(column, [...(owners.get(column) ?? []), ref.alias ?? ref.table]);
		}
		if (!owners.size) return null;
		return {
			from: word.from,
			options: [...owners].map(([column, tables]) => ({ label: column, type: 'property', detail: [...new Set(tables)].join(', '), boost: 2 })),
			validFor: /^[\w$]*$/,
		};
	};
}
