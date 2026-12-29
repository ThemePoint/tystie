import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { EditorState, type Extension } from '@codemirror/state';
import { entryFits, type QueryBookEntry } from '../../../shared/queryBook';
import type { PlatformId } from '../../../shared/platforms';
import i18n from '../../i18n';

/**
 * Query Book entries in the editor's completion, by name or shortcut: choosing one puts its text in
 * place of the typed word. Only entries for the editor's platform (or for any). Applies in every
 * console language (SQL, mongosh, Redis).
 */
export function queryBookCompletion(engine: () => PlatformId, entries: () => QueryBookEntry[], skip?: () => string | undefined): Extension {
	const source = (context: CompletionContext): CompletionResult | null => {
		const word = context.matchBefore(/[\w-]+/);
		if (!word || (word.from === word.to && !context.explicit) || (word.to - word.from < 2 && !context.explicit)) return null;
		const own = skip?.();
		const detail = i18n.global.t('queryBook.completion');
		const options: Completion[] = [];
		for (const entry of entries()) {
			if (entry.id === own || !entry.sql.trim() || !entryFits(entry, engine())) continue;
			const info = entry.description ? `${entry.description}\n\n${entry.sql}` : entry.sql;
			const base = { type: 'snippet', apply: entry.sql, info: info.length > 2000 ? `${info.slice(0, 2000)}…` : info, boost: -5 } satisfies Partial<Completion>;
			options.push({ ...base, label: entry.name, detail });
			if (entry.prefix && entry.prefix !== entry.name) options.push({ ...base, label: entry.prefix, detail: `${detail} · ${entry.name}` });
		}
		return options.length ? { from: word.from, options, validFor: /^[\w-]*$/ } : null;
	};
	return EditorState.languageData.of(() => [{ autocomplete: source }]);
}
