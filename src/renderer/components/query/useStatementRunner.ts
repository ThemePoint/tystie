import { computed, onScopeDispose, ref, shallowRef } from 'vue';
import { isProtected } from '../../composables/useEnvironments';
import { useI18n } from 'vue-i18n';
import type { Connection, QueryResult } from '../../../shared/ipc';
import { isReadStatement, splitStatements, statementAt, statementLimit } from '../../../shared/sqlStatements';
import { MAX_ROWS, rowLimit } from '../data/rowLimit';
import { useConfirm } from '../../composables/useConfirm';
import { explainSql, parsePlan, type PlanNode } from './plan';
import { useOutputLog } from './outputLog';
import { guessType, paramNames, pickParams, type QueryParams } from '../../../shared/sqlParams';
import { fitsSpec, initialValue, placeIdentifiers, specsFor, type ParamSpec } from '../../../shared/paramSpecs';
import { guardRun } from './writeGuard';
import { loadWriteSafety, useWriteSafety } from '../../composables/useWriteSafety';
import { refreshHeld, useHeldTransactions } from '../../composables/useHeldTransactions';
import { CURSOR_ALL_STEP, CURSOR_CHUNK_ROWS, CURSOR_MAX_FETCH, type CursorPage } from '../../../shared/cursors';

/** The outcome of one statement of a run. */
export interface StatementOutcome {
	sql: string;
	result?: QueryResult;
	error?: string;
	/** Set when this outcome is an execution plan (EXPLAIN). */
	plan?: PlanNode;
	/** The values its parameters were bound to (for "load more"). */
	params?: QueryParams;
	/** Run with several sets of values: which one (0-based); unset for a single run. */
	run?: number;
	/** The result was read through a cursor that is still open in main (see shared/cursors): "load more" fetches from it. */
	cursor?: string;
}

/** A run waiting for its parameters' values (the form under the editor). */
export interface PendingRun {
	kind: 'run' | 'explain';
	names: string[];
	/** The values the form starts with: the last ones of this console, else empty with a guessed type. */
	values: QueryParams;
	/** Typed parameters by name (a console opened from a snippet); the others are asked for as before. */
	specs: Record<string, ParamSpec>;
	resume: (params: QueryParams) => Promise<void>;
	/** Runs once per set of values (more than one set), each with result tabs of its own; only for `run`. */
	resumeMany?: (sets: QueryParams[]) => Promise<void>;
}

/** Last parameter values per console or file; kept in the (encrypted) vault, loaded once per window. */
const lastParams = new Map<string, QueryParams>();
let paramsLoaded: Promise<void> | null = null;
const loadParams = (): Promise<void> =>
	(paramsLoaded ??= window.api.consoles
		.params()
		.then(all => Object.entries(all).forEach(([key, params]) => !lastParams.has(key) && lastParams.set(key, params)))
		.catch(() => undefined));
// Locking forgets them (the next unlock may be another vault).
window.addEventListener('tystie:locked', () => {
	lastParams.clear();
	paramsLoaded = null;
});

/** What to run: the statement at the cursor, the selection's statements, or every statement of the text. */
export type RunScope = 'cursor' | 'selection' | 'all';

/** `activeIndex` of the Output tab (the log), in front of the statements' result tabs. */
export const OUTPUT_TAB = -1;
/** `activeIndex` of the Compare tab, shown after the result tabs when a run gave two or more results. */
export const COMPARE_TAB = -2;

/** Rows "load more" adds each time. */
export const PAGE_ROWS = 1000;

export const cleanError = (err: unknown): string => (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/**
 * Runs SQL from an editor like DataGrip. Each statement runs on its own, in order, and keeps its own
 * result (shown as result tabs); a failing or cancelled statement stops the ones after it. On
 * production connections, statements that write need a confirmation first.
 */
/**
 * `schema`: the schema statements run in; `outputTab`: the page shows the Output tab (OUTPUT_TAB);
 * `paramsKey`: statements with `:name` parameters ask for their values first (`pending`), remembered under this key.
 */
/** `transactionKey`: the console's key; with it, writes on protected environments can run in a held transaction (see writeGuard). */
/** `specs`: typed parameters of the console (copied from a snippet); names without one are asked for as before. */
export function useStatementRunner(
	connection: () => Connection,
	options: {
		schema?: () => string | undefined;
		outputTab?: boolean;
		paramsKey?: () => string | undefined;
		transactionKey?: () => string | undefined;
		specs?: () => ParamSpec[] | undefined;
		/** Runs a statement another way than connections.query (InfluxDB and Prometheus: with the console's time range). */
		run?: (sql: string, maxRows?: number) => Promise<QueryResult>;
	} = {},
) {
	const schema = options.schema ?? ((): undefined => undefined);
	const { t } = useI18n();
	const { confirm } = useConfirm();
	/** Everything run here this session, for the Output tab. */
	const output = useOutputLog();
	const { held } = useHeldTransactions();
	const { settings: safety } = useWriteSafety();
	/** The run goes into the console's held transaction (decided by guardRun); once one is open, everything does. */
	let intoTransaction = false;
	const transactionKey = (): string | undefined => options.transactionKey?.();
	const routed = (): boolean => {
		const key = transactionKey();
		return !!key && (intoTransaction || held.has(key));
	};
	const query = (sql: string, maxRows?: number, params?: QueryParams): Promise<QueryResult> => {
		if (options.run) return options.run(sql, maxRows);
		const plain = params ? JSON.parse(JSON.stringify(params)) : undefined;
		const key = transactionKey();
		return key && routed() ? window.api.transactions.query(key, connection().id, sql, maxRows, schema(), plain) : window.api.connections.query(connection().id, sql, maxRows, schema(), plain);
	};
	const pending = shallowRef<PendingRun | null>(null);
	/** The parameters of these statements; none when the console does not ask for them. */
	function namesOf(statements: string[]): string[] {
		if (!options.paramsKey) return [];
		return [...new Set(statements.flatMap(s => paramNames(s, connection().engine)))];
	}
	/** Shows the form for `names`; `resume` runs with the values entered. */
	async function ask(kind: PendingRun['kind'], names: string[], resume: (params: QueryParams) => Promise<void>, given?: QueryParams, resumeMany?: (sets: QueryParams[]) => Promise<void>): Promise<void> {
		const key = options.paramsKey?.() ?? '';
		await loadParams();
		// Values typed into a form that is still open win over the remembered ones.
		const known: QueryParams = { ...(lastParams.get(key) ?? {}), ...(pending.value?.values ?? {}), ...(given ?? {}) };
		const specs = specsFor(options.specs?.(), names);
		// A typed parameter keeps its last value only while it still fits (type, choices).
		const start = (n: string): QueryParams[string] => (specs[n] ? (fitsSpec(specs[n], known[n]) ? known[n] : initialValue(specs[n])) : (known[n] ?? { type: guessType(n), value: '' }));
		const values: QueryParams = Object.fromEntries(names.map(n => [n, start(n)]));
		pending.value = {
			kind,
			names,
			values,
			specs,
			resume: async params => {
				const merged = { ...(lastParams.get(key) ?? {}), ...params };
				lastParams.set(key, merged);
				// Kept for the next session too; a failed save (file console closed meanwhile) only loses the memory.
				if (key) void window.api.consoles.saveParams(key, JSON.parse(JSON.stringify(merged)) as QueryParams).catch(() => undefined);
				pending.value = null;
				await resume(params);
			},
			...(resumeMany
				? {
						resumeMany: async sets => {
							const merged = { ...(lastParams.get(key) ?? {}), ...sets[0] };
							lastParams.set(key, merged);
							if (key) void window.api.consoles.saveParams(key, JSON.parse(JSON.stringify(merged)) as QueryParams).catch(() => undefined);
							pending.value = null;
							await resumeMany(sets);
						},
					}
				: {}),
		};
	}
	const dismiss = (): void => void (pending.value = null);
	const outcomes = shallowRef<StatementOutcome[]>([]);
	const activeIndex = ref<number>(0);
	const loading = ref<boolean>(false);
	const cancelling = ref<boolean>(false);
	let latest = 0;
	let stopped = false;

	// ---- cursors: a single read keeps its cursor open in main, "load more" fetches the next rows from it ----
	/** The cursor of the run's first page while it is read (cancel closes it). */
	let opening: string | null = null;
	/** "All" from a cursor: rows come in chunks until done or stopped; the rows loaded so far. */
	const streaming = ref<number | null>(null);
	let streamTicket = 0;
	const stopStreaming = (): void => {
		streamTicket++;
		streaming.value = null;
	};
	/** Closes the cursors of the results shown (a new run, the console closing). */
	function releaseCursors(): void {
		stopStreaming();
		for (const o of outcomes.value) if (o.cursor) void window.api.cursors.close(o.cursor).catch(() => undefined);
	}
	onScopeDispose(releaseCursors);
	/** A single read with no LIMIT of its own, outside a transaction, on a connection whose driver keeps cursors. */
	async function cursorable(statements: string[], sets: number): Promise<boolean> {
		const c = connection();
		if (statements.length !== 1 || sets !== 1 || routed() || statementLimit(statements[0]) !== undefined || !isReadStatement(statements[0], c.engine)) return false;
		return window.api.cursors.supported(c.id).catch(() => false);
	}

	/** Production: asks before statements that write. */
	async function allowed(statements: string[]): Promise<boolean> {
		const c = connection();
		if (!isProtected(c) || statements.every(s => isReadStatement(s, c.engine))) return true;
		const writes = statements.filter(s => !isReadStatement(s, c.engine)).length;
		return confirm({
			title: t('production.confirm.title', { name: c.name }),
			message: t('production.confirm.message', { n: writes }, writes),
			confirmLabel: t('production.confirm.run'),
			cancelLabel: t('production.confirm.cancel'),
			destructive: true,
		});
	}

	/** Asks before writes where needed (see writeGuard); false: the run does not start. Counting shows as loading and can be cancelled. */
	let guarding = false;
	async function guarded(texts: string[], params?: QueryParams): Promise<boolean> {
		const c = connection();
		const key = transactionKey();
		guarding = true;
		stopped = false;
		try {
			await loadWriteSafety();
			const outcome = await guardRun({
				connection: c,
				statements: texts,
				settings: safety.value,
				heldOpen: !!key && held.has(key),
				canHold: async () => !!key && (await window.api.transactions.supported(c.id).catch(() => false)),
				read: async (sql, maxRows) => {
					const own = params ? pickParams(params, paramNames(sql, c.engine)) : undefined;
					loading.value = true;
					try {
						return await query(sql, maxRows, own && Object.keys(own).length ? own : undefined);
					} catch {
						return undefined;
					} finally {
						loading.value = false;
						cancelling.value = false;
					}
				},
				stopped: () => stopped,
				readOnlyMessage: t('writeSafety.readOnly'),
			});
			if (!outcome.ok && outcome.error) {
				outcomes.value = [{ sql: texts.find(s => !isReadStatement(s, c.engine)) ?? texts[0], error: outcome.error }];
				activeIndex.value = 0;
			}
			if (outcome.ok) intoTransaction = outcome.transaction;
			return outcome.ok;
		} finally {
			guarding = false;
		}
	}

	/**
	 * `params`: the values of the statements' parameters; without them, statements that have some ask first.
	 * `more`: further sets of values; the statements then run once per set (reads only), each with its own result tabs.
	 */
	async function execute(source: string, scope: RunScope, cursor: number, params?: QueryParams, more?: QueryParams[]): Promise<void> {
		if (loading.value || guarding) return;
		const { id, engine } = connection();
		const statements = scope === 'cursor' ? [statementAt(source, engine, cursor)].filter(s => !!s) : splitStatements(source, engine);
		if (statements.length === 0) return;
		const names = namesOf(statements.map(s => s.text));
		if (names.length && (!params || names.some(n => !params[n])))
			return ask(
				'run',
				names,
				values => execute(source, scope, cursor, values),
				params,
				sets => execute(source, scope, cursor, sets[0], sets.slice(1)),
			);
		pending.value = null;
		const texts = statements.map(s => s.text);
		// Names (schema, table, column) learn where they are from the parameters they depend on.
		const specs = specsFor(options.specs?.(), names);
		const place = (values: QueryParams | undefined): QueryParams | undefined => (values && Object.keys(specs).length ? placeIdentifiers(values, specs) : values);
		// Several values: only for statements with exactly one parameter.
		const sets: (QueryParams | undefined)[] = (names.length === 1 && more?.length ? [params, ...more] : [params]).map(place);
		// Several runs only read: a write would be done once per set of values.
		if (sets.length > 1 && texts.some(s => !isReadStatement(s, engine))) {
			outcomes.value = [{ sql: texts.find(s => !isReadStatement(s, engine)) ?? texts[0], error: t('params.sets.readOnly') }];
			activeIndex.value = 0;
			return;
		}
		if (!(await guarded(texts, sets[0]))) return;
		const ticket = ++latest;
		loading.value = true;
		stopped = false;
		releaseCursors();
		const viaCursor = await cursorable(texts, sets.length);
		output.begin(connection(), schema());
		const collected: StatementOutcome[] = [];
		try {
			runs: for (const [run, values] of sets.entries()) {
				for (const statement of statements) {
					if (stopped) break runs;
					const started = Date.now();
					// Only the statement's own parameters are sent; the history and the log keep the SQL as written.
					const own = values && names.length ? pickParams(values, paramNames(statement.text, engine)) : undefined;
					const bound = own && Object.keys(own).length ? own : undefined;
					try {
						// A statement with its own LIMIT reads exactly that many rows; others the row limit.
						const limited = statementLimit(statement.text);
						let cursor: string | undefined;
						let result: QueryResult;
						if (viaCursor) {
							// "All" reads in chunks from the cursor, the rest follows once the first one is shown.
							const handle = crypto.randomUUID();
							opening = handle;
							const page = await window.api.cursors
								.open({
									handle,
									connectionId: id,
									sql: statement.text,
									rows: Math.min(rowLimit.value >= MAX_ROWS ? CURSOR_CHUNK_ROWS : rowLimit.value, CURSOR_MAX_FETCH),
									schema: schema(),
									params: bound ? (JSON.parse(JSON.stringify(bound)) as QueryParams) : undefined,
								})
								.finally(() => (opening = null));
							result = page.result;
							if (page.open) cursor = handle;
						} else result = await query(statement.text, limited !== undefined ? Math.max(1, Math.min(limited, MAX_ROWS)) : rowLimit.value, bound);
						// A run that was overtaken (or a stop) leaves no cursor open.
						if (cursor && (ticket !== latest || stopped)) {
							void window.api.cursors.close(cursor).catch(() => undefined);
							cursor = undefined;
						}
						collected.push({ sql: statement.text, result, ...(bound ? { params: bound } : {}), ...(sets.length > 1 ? { run } : {}), ...(cursor ? { cursor } : {}) });
						output.success(statement.text, result);
						remember(id, statement.text, result.durationMs, result.columns.length ? result.rows.length : result.affected);
					} catch (err) {
						collected.push({ sql: statement.text, error: cleanError(err) });
						output.failure(statement.text, cleanError(err));
						remember(id, statement.text, Date.now() - started, undefined, true);
						break runs;
					}
					if (ticket === latest) outcomes.value = [...collected];
				}
			}
		} finally {
			// The banner above the result shows what the transaction holds now.
			if (intoTransaction) await refreshHeld();
			intoTransaction = false;
			if (ticket === latest) {
				outcomes.value = collected;
				// The failed statement, else the last one, is shown first; a failure without any grid shows the output.
				const failed = !!collected[collected.length - 1]?.error;
				// Several values: the first result is shown, the comparison is a tab away.
				const first = sets.length > 1 && !failed;
				activeIndex.value = first ? 0 : options.outputTab && failed && !collected.some(o => o.result?.columns.length) ? OUTPUT_TAB : Math.max(0, collected.length - 1);
				loading.value = false;
				cancelling.value = false;
				if (rowLimit.value >= MAX_ROWS && collected.length === 1 && collected[0].cursor) void streamAll(0);
			}
		}
	}

	/** Bumped after each run, so an open history panel reloads. */
	const historyVersion = ref<number>(0);
	function remember(connectionId: string, sql: string, durationMs: number, rows?: number, failed?: boolean): void {
		void window.api.history
			.add({ connectionId, sql, durationMs, ...(rows !== undefined ? { rows } : {}), ...(failed ? { failed } : {}) })
			.then(() => historyVersion.value++)
			.catch(() => undefined);
	}

	/** Shows the plan of one statement (the selection's first, else the one at the cursor). */
	async function explain(source: string, selection: boolean, cursor: number, analyze: boolean, params?: QueryParams): Promise<void> {
		if (loading.value) return;
		const { engine } = connection();
		const statement = selection ? splitStatements(source, engine)[0] : statementAt(source, engine, cursor);
		if (!statement) return;
		const names = namesOf([statement.text]);
		if (names.length && (!params || names.some(n => !params[n]))) return ask('explain', names, values => explain(source, selection, cursor, analyze, values), params);
		pending.value = null;
		const specs = specsFor(options.specs?.(), names);
		const bound = params && names.length ? pickParams(Object.keys(specs).length ? placeIdentifiers(params, specs) : params, names) : undefined;
		// ANALYZE runs the statement; for anything that writes, that needs the same care as running it.
		if (analyze && !isReadStatement(statement.text)) {
			const ok = await confirm({ title: t('plan.writesTitle'), message: t('plan.writesMessage'), confirmLabel: t('plan.writesRun'), cancelLabel: t('production.confirm.cancel'), destructive: true });
			if (!ok || !(await allowed([statement.text]))) return;
		}
		const sql = explainSql(engine, statement.text, analyze);
		if (!sql) {
			outcomes.value = [{ sql: statement.text, error: t('plan.unsupported') }];
			activeIndex.value = 0;
			return;
		}
		loading.value = true;
		releaseCursors();
		output.begin(connection(), schema());
		try {
			const result = await query(sql, undefined, bound);
			const plan = parsePlan(engine, result);
			outcomes.value = [plan ? { sql, result, plan } : { sql, result }];
			output.success(sql, result, plan ?? undefined);
		} catch (err) {
			outcomes.value = [{ sql, error: cleanError(err) }];
			output.failure(sql, cleanError(err));
		} finally {
			activeIndex.value = 0;
			loading.value = false;
		}
	}

	/** Stops the running statement and skips the ones after it. */
	async function cancel(): Promise<void> {
		if (streaming.value !== null) return stopStreaming();
		if (!loading.value || cancelling.value) return;
		stopped = true;
		cancelling.value = true;
		try {
			// The first page of a cursor is read on a connection of its own: closing it stops the read.
			if (opening) return await window.api.cursors.close(opening);
			const key = transactionKey();
			if (key && routed()) await window.api.transactions.cancel(key);
			else await window.api.connections.cancel(connection().id);
		} catch {
			// Not supported by this route: the statement finishes, the rest is skipped.
		}
	}

	const active = computed<StatementOutcome | undefined>(() => outcomes.value[activeIndex.value]);
	const result = computed(() => active.value?.result ?? null);
	const error = computed(() => active.value?.error ?? '');
	/** Only reads are run again for more rows; running a write twice would write twice. */
	const canLoadMore = computed(() => !!result.value?.truncated && !!active.value && isReadStatement(active.value.sql, connection().engine) && statementLimit(active.value.sql) === undefined);

	/** Adds a page from the outcome's cursor; the cursor is kept while it is open (`handle`: a new one after reopening). */
	function appendPage(index: number, page: CursorPage, handle?: string): void {
		outcomes.value = outcomes.value.map((o, i) => {
			if (i !== index || !o.result) return o;
			const next: StatementOutcome = { ...o, result: { ...o.result, rows: o.result.rows.concat(page.result.rows), truncated: page.result.truncated, durationMs: o.result.durationMs + page.result.durationMs } };
			if (page.open) next.cursor = handle ?? o.cursor;
			else delete next.cursor;
			return next;
		});
	}

	/**
	 * The next `rows` rows of a cursor result. A cursor that is gone (idle timeout, reconnect) is opened
	 * again further down: the statement runs again and passes over the rows already shown.
	 */
	async function nextPage(index: number, rows: number): Promise<{ page: CursorPage; handle?: string }> {
		const outcome = outcomes.value[index];
		if (!outcome?.cursor || !outcome.result) throw new Error('No cursor');
		const page = await window.api.cursors.fetch(outcome.cursor, rows);
		if (page) return { page };
		const handle = crypto.randomUUID();
		const params = outcome.params ? (JSON.parse(JSON.stringify(outcome.params)) as QueryParams) : undefined;
		const reopened = await window.api.cursors.open({ handle, connectionId: connection().id, sql: outcome.sql, rows, schema: schema(), params, skip: outcome.result.rows.length });
		return { page: reopened, handle };
	}

	/** "All" from a cursor: chunks until the end, a stop or CURSOR_ALL_STEP rows more. */
	async function streamAll(index: number): Promise<void> {
		const mine = ++streamTicket;
		const start = outcomes.value[index]?.result?.rows.length ?? 0;
		streaming.value = start;
		try {
			while (mine === streamTicket) {
				const cursor = outcomes.value[index]?.cursor;
				if (!cursor) break;
				const { page, handle } = await nextPage(index, CURSOR_CHUNK_ROWS);
				// Stopped or run again meanwhile: a cursor opened again for this is not needed.
				if (mine !== streamTicket || outcomes.value[index]?.cursor !== cursor) {
					if (handle && page.open) void window.api.cursors.close(handle).catch(() => undefined);
					break;
				}
				appendPage(index, page, handle);
				const loaded = outcomes.value[index]?.result?.rows.length ?? 0;
				streaming.value = loaded;
				if (!page.open || loaded - start >= CURSOR_ALL_STEP) break;
			}
		} catch (err) {
			if (mine === streamTicket) outcomes.value = outcomes.value.map((o, i) => (i === index ? { ...o, error: cleanError(err) } : o));
		} finally {
			if (mine === streamTicket) streaming.value = null;
		}
	}

	/** The shown result's next `rows` rows (default: the row limit): from its cursor, else by running the statement again. */
	async function loadMore(rows: number = rowLimit.value): Promise<void> {
		const index = activeIndex.value;
		const outcome = outcomes.value[index];
		if (!canLoadMore.value || !outcome?.result || loading.value || streaming.value !== null) return;
		if (outcome.cursor) {
			if (rowLimit.value >= MAX_ROWS || rows >= MAX_ROWS) return streamAll(index);
			loading.value = true;
			try {
				const { page, handle } = await nextPage(index, Math.max(1, Math.min(rows, CURSOR_MAX_FETCH)));
				appendPage(index, page, handle);
			} catch (err) {
				outcomes.value = outcomes.value.map((o, i) => (i === index ? { ...o, error: cleanError(err) } : o));
			} finally {
				loading.value = false;
			}
			return;
		}
		loading.value = true;
		try {
			const more = await query(outcome.sql, outcome.result.rows.length + rows, outcome.params);
			outcomes.value = outcomes.value.map((o, i) => (i === index ? { ...o, result: more } : o));
		} catch (err) {
			outcomes.value = outcomes.value.map((o, i) => (i === index ? { ...o, error: cleanError(err) } : o));
		} finally {
			loading.value = false;
		}
	}

	/** A Redis scan that is not complete yet: its next page, added below the rows shown. */
	const canContinueScan = computed(() => !!result.value?.cursor && result.value.cursor !== '0' && !!active.value && withCursor(active.value.sql, result.value.cursor) !== null);
	async function continueScan(): Promise<void> {
		const index = activeIndex.value;
		const outcome = outcomes.value[index];
		const next = outcome?.result?.cursor && withCursor(outcome.sql, outcome.result.cursor);
		if (!canContinueScan.value || !outcome?.result || !next || loading.value) return;
		loading.value = true;
		try {
			const page = await query(next, PAGE_ROWS);
			const merged = { ...page, rows: [...outcome.result.rows, ...page.rows], durationMs: outcome.result.durationMs + page.durationMs };
			outcomes.value = outcomes.value.map((o, i) => (i === index ? { ...o, result: merged } : o));
		} catch (err) {
			outcomes.value = outcomes.value.map((o, i) => (i === index ? { ...o, error: cleanError(err) } : o));
		} finally {
			loading.value = false;
		}
	}

	/** The shown result comes from an open cursor: "load more" is not capped at MAX_ROWS. */
	const fromCursor = computed(() => !!active.value?.cursor);

	return { outcomes, activeIndex, active, result, error, loading, cancelling, canLoadMore, canContinueScan, fromCursor, streaming, historyVersion, output, pending, dismiss, execute, explain, cancel, loadMore, continueScan };
}

/** The scan command with its cursor replaced (`SCAN 0 MATCH x` → `SCAN 1234 MATCH x`); null when it is no scan. */
export function withCursor(command: string, cursor: string): string | null {
	const arg = `("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\\S+)`;
	const scan = new RegExp(`^(\\s*scan\\s+)\\S+`, 'i');
	const keyed = new RegExp(`^(\\s*[hsz]scan\\s+${arg}\\s+)\\S+`, 'i');
	if (keyed.test(command)) return command.replace(keyed, (_m, head: string) => head + cursor);
	if (scan.test(command)) return command.replace(scan, (_m, head: string) => head + cursor);
	return null;
}
