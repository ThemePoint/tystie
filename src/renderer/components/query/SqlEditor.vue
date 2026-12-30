<script setup lang="ts">
	import { appHighlighting } from './highlight';
	import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { dialectOf, isSqlPlatform } from '../../../shared/platforms';
	import { EditorView, keymap, placeholder as placeholderExt } from '@codemirror/view';
	import { Compartment, EditorState, Prec, type Extension } from '@codemirror/state';
	import { basicSetup } from 'codemirror';
	import { indentWithTab } from '@codemirror/commands';
	import { sql, type SQLNamespace } from '@codemirror/lang-sql';
	import { editorDialect, formatLanguage } from './dialects';
	import { mongoLanguage, redisLanguage } from './mongoEditor';
	import { MEMCACHED_COMMANDS } from '../../../shared/kvStore';
	import { searchLanguage } from './searchEditor';
	import { cypherLanguage } from './cypherEditor';
	import { promqlLanguage } from './promqlEditor';
	import { logqlLanguage } from './logqlEditor';
	import { javascript } from '@codemirror/lang-javascript';
	import type { TsLanguage } from '../../../shared/timeseries';
	import { formatSearchSource } from '../../../shared/searchRequests';
	import { VECTOR_BODY_KEYS, VECTOR_ENDPOINTS, isVectorEngine } from '../../../shared/vectorRequests';
	import { REST_BODY_KEYS, REST_ENDPOINTS, isRestEngine } from '../../../shared/restRequests';
	import type { PlatformId } from '../../../shared/platforms';
	import type { SchemaInfo } from '../../../shared/ipc';
	import type { RunScope } from './useStatementRunner';
	import { completionKinds, completionTheme } from './completionTheme';
	import { paramHighlight } from './paramHighlight';
	import { statementHighlight } from './statementHighlight';
	import { columnCompletion } from './columnCompletion';
	import { pgvectorCompletion } from './pgvectorCompletion';
	import { editorLint, editorLintEnabled } from './editorLint';
	import { queryBookCompletion } from './queryBookCompletion';
	import { useQueryBook } from '../../composables/useQueryBook';
	import type { LintCatalog } from '../../../shared/sqlLint';
	import { format } from 'sql-formatter';

	/**
	 * `columns`: schema → table → column names, for completing columns (also after an alias, `s.`).
	 * `bookEntryId`: the Query Book entry being edited, left out of the completion.
	 * `connectionId`: Prometheus completion asks this connection. `tsLanguage`: InfluxDB, the console's language (Flux or SQL-like).
	 */
	const props = defineProps<{
		modelValue: string;
		engine: PlatformId;
		schemas: SchemaInfo[];
		columns?: Record<string, Record<string, string[]>>;
		placeholder?: string;
		defaultSchema?: string;
		bookEntryId?: string;
		connectionId?: string;
		tsLanguage?: TsLanguage;
	}>();
	const emit = defineEmits<{ 'update:modelValue': [value: string]; run: [text: string, scope: RunScope, cursor: number]; save: []; explain: [text: string, cursor: number, selected: boolean]; bookmark: [text: string] }>();
	const queryBook = useQueryBook();
	/** The connection's tables (and other objects) for the warnings; none while nothing is listed. */
	function lintCatalog(): LintCatalog | undefined {
		const schemas = props.schemas.map(s => ({ name: s.name, tables: [...s.tables.map(t => t.name), ...(s.groups ?? []).flatMap(g => g.items.map(i => i.name))] }));
		return schemas.some(s => s.tables.length) ? { schemas } : undefined;
	}
	const lintExtension = (): Extension => (editorLintEnabled.value ? editorLint(props.engine, lintCatalog) : []);

	/** Tables (and their columns, once loaded) of every schema: `schema.table` and, in the default schema, `table`. */
	function namespace(): SQLNamespace {
		const result: Record<string, Record<string, string[]>> = {};
		for (const [schema, tables] of Object.entries(props.columns ?? {})) result[schema] = { ...tables };
		for (const schema of props.schemas) for (const table of schema.tables) (result[schema.name] ??= {})[table.name] ??= [];
		return result;
	}
	const defaultSchema = (): string | undefined => props.defaultSchema ?? (dialectOf(props.engine) === 'postgres' ? 'public' : dialectOf(props.engine) === 'sqlite' ? 'main' : dialectOf(props.engine) === 'sqlserver' ? 'dbo' : props.schemas[0]?.name);
	/** Cypher: labels, relationship types (listed as `[TYPE]`) and property keys of every database. */
	const cypherNames = {
		labels: (): string[] => [...new Set(props.schemas.flatMap(s => s.tables.filter(t => t.kind === 'table').map(t => t.name)))],
		types: (): string[] => [...new Set(props.schemas.flatMap(s => s.tables.filter(t => t.kind === 'view').map(t => t.name.replace(/^\[(.*)\]$/s, '$1'))))],
		properties: (): string[] =>
			[...new Set([...props.schemas.flatMap(s => (s.groups ?? []).filter(g => g.kind === 'propertyKey').flatMap(g => g.items.map(i => i.name))), ...Object.values(props.columns ?? {}).flatMap(tables => Object.values(tables).flat())])].sort(),
	};
	/** InfluxDB: Flux reads like JavaScript (pipes aside), InfluxQL and SQL as SQL with measurements as tables. */
	const influxLanguage = (): Extension => (props.tsLanguage === 'flux' || (!props.tsLanguage && /\|>/.test(props.modelValue)) ? javascript() : props.tsLanguage === 'lineProtocol' ? [] : sqlLanguage());
	const language = (): Extension =>
		dialectOf(props.engine) === 'prometheus'
			? promqlLanguage(() => props.connectionId)
			: dialectOf(props.engine) === 'loki'
				? logqlLanguage(() => props.connectionId)
				: dialectOf(props.engine) === 'influxdb'
					? influxLanguage()
					: dialectOf(props.engine) === 'cypher'
						? [cypherLanguage(cypherNames), paramHighlight(props.engine)]
						: isVectorEngine(props.engine)
							? searchLanguage(() => [...new Set(props.schemas.flatMap(s => s.tables.map(t => t.name)))], { paths: VECTOR_ENDPOINTS[props.engine], keys: VECTOR_BODY_KEYS[props.engine] })
							: isRestEngine(props.engine)
								? searchLanguage(() => [...new Set(props.schemas.flatMap(s => s.tables.map(t => t.name)))], { paths: REST_ENDPOINTS[props.engine], keys: REST_BODY_KEYS[props.engine] })
								: dialectOf(props.engine) === 'opensearch'
									? searchLanguage(() => [...new Set(props.schemas.flatMap(s => s.tables.map(t => t.name)))])
									: isSqlPlatform(props.engine)
										? sqlLanguage()
										: dialectOf(props.engine) === 'redis'
											? redisLanguage()
											: dialectOf(props.engine) === 'kvstore'
												? redisLanguage(MEMCACHED_COMMANDS)
												: mongoLanguage(
														() => [...new Set(props.schemas.flatMap(s => s.tables.map(t => t.name)))],
														collection => [...new Set(Object.values(props.columns ?? {}).flatMap(tables => tables[collection] ?? []))],
													);
	const sqlLanguage = (): Extension => {
		const support = sql({ dialect: editorDialect(props.engine), schema: namespace(), defaultSchema: defaultSchema(), upperCaseKeywords: true });
		// Plain column names (`select na|`) from the tables the statement names; `alias.` is done by lang-sql.
		// Postgres: pgvector's distance operators and functions as well.
		const pgvector = dialectOf(props.engine) === 'postgres' ? [support.language.data.of({ autocomplete: pgvectorCompletion })] : [];
		return [support, support.language.data.of({ autocomplete: columnCompletion(props.engine, () => props.columns ?? {}, defaultSchema) }), ...pgvector, paramHighlight(props.engine)];
	};

	const host = ref<HTMLElement | null>(null);
	let view: EditorView | null = null;
	const languageSlot = new Compartment();
	const lintSlot = new Compartment();

	const theme = EditorView.theme({
		'&': { height: '100%', fontSize: '12.5px', backgroundColor: 'transparent' },
		'&.cm-focused': { outline: 'none' },
		'.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '20px' },
		'.cm-content': { padding: '8px 0', caretColor: 'var(--color-zinc-900)' },
		'.cm-gutters': { backgroundColor: 'var(--color-zinc-50)', borderRight: '1px solid var(--color-zinc-200)', color: 'var(--color-zinc-400)' },
		'.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 12px', minWidth: '40px' },
		'.cm-activeLine': { backgroundColor: 'color-mix(in oklab, var(--color-zinc-100) 50%, transparent)' },
		'.cm-activeLineGutter': { backgroundColor: 'var(--color-zinc-100)', color: 'var(--color-zinc-600)' },
		'.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': { backgroundColor: 'var(--cm-selection) !important' },
		'.cm-tooltip:not(.cm-tooltip-autocomplete)': { border: '1px solid var(--color-zinc-200)', borderRadius: '8px', backgroundColor: 'var(--color-white)', boxShadow: '0 4px 16px rgb(0 0 0 / 0.08)', overflow: 'hidden' },
		'.cm-placeholder': { color: 'var(--color-zinc-400)' },
		'.cm-foldGutter .cm-gutterElement': { padding: '0 4px' },
		'.cm-panels': { backgroundColor: 'var(--color-zinc-50)', borderColor: 'var(--color-zinc-200)' },
	});

	function runFromEditor(target: EditorView): boolean {
		const range = target.state.selection.main;
		const text = target.state.doc.toString();
		if (!range.empty) emit('run', text.slice(range.from, range.to), 'selection', range.from);
		else emit('run', text, 'cursor', range.head);
		return true;
	}
	/** Re-indents SQL with uppercase keywords: the selection, else everything. */
	function formatSql(target: EditorView): boolean {
		const range = target.state.selection.main;
		const from = range.empty ? 0 : range.from;
		const to = range.empty ? target.state.doc.length : range.to;
		const source = target.state.sliceDoc(from, to);
		if (!source.trim() || (!isSqlPlatform(props.engine) && !isVectorEngine(props.engine))) return true;
		try {
			// OpenSearch: the requests' JSON bodies pretty-printed, SQL as it is.
			const formatted =
				dialectOf(props.engine) === 'opensearch' || isVectorEngine(props.engine) || isRestEngine(props.engine)
					? formatSearchSource(source)
					: format(source, { language: formatLanguage(props.engine), keywordCase: 'upper', tabWidth: 2, linesBetweenQueries: 1 });
			target.dispatch({ changes: { from, to, insert: formatted }, selection: range.empty ? undefined : { anchor: from, head: from + formatted.length } });
		} catch {
			// SQL the formatter does not understand stays as written.
		}
		return true;
	}
	/** ⇧⌘J: the selection, else the statement at the cursor, for the copilot to explain. */
	function explainFromEditor(target: EditorView): boolean {
		const range = target.state.selection.main;
		const text = target.state.doc.toString();
		if (!range.empty) emit('explain', text.slice(range.from, range.to), range.from, true);
		else emit('explain', text, range.head, false);
		return true;
	}
	/** ⇧⌘B: the selection, else the whole text, for the Query Book. */
	function bookmarkFromEditor(target: EditorView): boolean {
		const range = target.state.selection.main;
		const text = range.empty ? target.state.doc.toString() : target.state.sliceDoc(range.from, range.to);
		if (text.trim()) emit('bookmark', text);
		return true;
	}
	function runAll(target: EditorView): boolean {
		emit('run', target.state.doc.toString(), 'all', 0);
		return true;
	}

	onMounted(() => {
		view = new EditorView({
			parent: host.value!,
			state: EditorState.create({
				doc: props.modelValue,
				extensions: [
					appHighlighting,
					Prec.highest(
						keymap.of([
							{ key: 'Mod-Enter', run: runFromEditor },
							{ key: 'Shift-Mod-Enter', run: runAll },
							{ key: 'Shift-Alt-f', run: formatSql },
							{ key: 'Mod-Alt-l', run: formatSql },
							{ key: 'Mod-s', run: () => (emit('save'), true) },
							{ key: 'Shift-Mod-j', run: explainFromEditor },
							{ key: 'Shift-Mod-b', run: bookmarkFromEditor },
						]),
					),
					basicSetup,
					completionKinds,
					completionTheme,
					keymap.of([indentWithTab]),
					languageSlot.of(language()),
					lintSlot.of(lintExtension()),
					statementHighlight(() => props.engine),
					queryBookCompletion(
						() => props.engine,
						() => queryBook.entries.value,
						() => props.bookEntryId,
					),
					placeholderExt(props.placeholder ?? ''),
					theme,
					EditorView.updateListener.of(update => {
						if (update.docChanged) emit('update:modelValue', update.state.doc.toString());
					}),
				],
			}),
		});
		view.focus();
	});

	// Outside changes (another document opened in the same editor) replace the text.
	watch(
		() => props.modelValue,
		value => {
			if (view && value !== view.state.doc.toString()) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
		},
	);
	watch(
		() => [props.engine, props.schemas, props.columns, props.defaultSchema, props.tsLanguage, props.connectionId],
		() => view?.dispatch({ effects: languageSlot.reconfigure(language()) }),
	);
	watch([() => props.engine, editorLintEnabled], () => view?.dispatch({ effects: lintSlot.reconfigure(lintExtension()) }));
	onBeforeUnmount(() => view?.destroy());

	defineExpose({
		/** Marks `from…to` (e.g. the statement that ran) and keeps it in view. */
		select: (from: number, to: number): void => {
			view?.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
		},
		focus: (): void => view?.focus(),
		format: (): void => void (view && formatSql(view)),
		selection: (): { from: number; to: number; head: number } | undefined => {
			const range = view?.state.selection.main;
			return range ? { from: range.from, to: range.to, head: range.head } : undefined;
		},
		/** Puts text in at the cursor, on a line of its own. */
		insert: (text: string): void => {
			if (!view) return;
			const at = view.state.selection.main.head;
			const line = view.state.doc.lineAt(at);
			const before = line.text.trim() ? '\n\n' : '';
			const insert = `${before}${text}`;
			view.dispatch({ changes: { from: line.to, insert }, selection: { anchor: line.to + insert.length }, scrollIntoView: true });
			view.focus();
		},
	});
</script>

<template>
	<div ref="host" class="h-full min-h-0" />
</template>
