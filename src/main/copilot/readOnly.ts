import { dialectOf, isSqlPlatform, type PlatformId } from '../../shared/platforms';
import { parseSearchStatement } from '../../shared/searchRequests';
import { isReadStatement, splitStatements } from '../../shared/sqlStatements';
import type { QueryResult } from '../../shared/ipc';

/** Statements the copilot may run: one query that reads. */
const FIRST_WORDS = new Set(['select', 'with', 'values', 'table', 'show', 'describe', 'desc', 'explain']);

/**
 * Functions that change something or reach outside the database although called from a SELECT
 * (sessions, sequences, settings, files, sleeping). Not complete — no client can know what a
 * user-defined function does — but it keeps the obvious ones out.
 */
const SIDE_EFFECTS =
	/\b(pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|pg_switch_wal|pg_create_restore_point|pg_promote|pg_sleep\w*|set_config|setval|nextval|lo_import|lo_export|lo_unlink|lo_create|lo_put|lo_from_bytea|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_file_write|pg_advisory_\w*lock\w*|dblink\w*|pg_notify|txid_current|sleep|benchmark|get_lock|load_file|load_extension|sys_exec|sys_eval|xp_\w+|sp_\w+|openrowset|opendatasource|dbms_\w+|utl_\w+)\s*\(/i;

/** Text without comments and string literals, so names inside them don't count. */
const code = (sql: string): string =>
	sql
		.replace(/--[^\n]*/g, ' ')
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/'(?:[^']|'')*'/g, "''")
		.replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, "''");

/** Why the copilot may not run `sql` on this platform; null when it may. */
export function refuseQuery(sql: string, engine: PlatformId): string | null {
	if (!isSqlPlatform(engine)) return 'Queries are only supported on SQL connections in this version.';
	const statements = splitStatements(sql, engine);
	if (statements.length === 0) return 'The statement is empty.';
	if (statements.length > 1) return 'Run exactly one statement at a time.';
	const text = statements[0].text;
	// OpenSearch / Elasticsearch: besides SQL, a Dev Tools request that only reads (GET, POST to _search, _count, _sql, …).
	if (dialectOf(engine) === 'opensearch' && parseSearchStatement(text).kind === 'rest')
		return isReadStatement(text, engine) ? null : 'Only requests that read are allowed (GET, or POST to _search, _count, _msearch, _sql). Nothing that indexes, updates, deletes or changes settings.';
	// Meilisearch, Typesense, Solr, CouchDB: reading requests, or the select of their small SQL.
	if (dialectOf(engine) === 'rest') {
		if (!isReadStatement(text, engine)) return 'Only requests that read are allowed (GET, searches, Mango _find, view queries) or SELECT. Nothing that writes, deletes or changes settings.';
		return null;
	}
	const plain = code(text)
		.trim()
		.replace(/^\(+\s*/, '');
	const first = (/^[A-Za-z]+/.exec(plain)?.[0] ?? '').toLowerCase();
	if (!FIRST_WORDS.has(first) || !isReadStatement(text, engine)) return 'Only statements that read (SELECT, WITH … SELECT, SHOW, EXPLAIN) are allowed. Nothing that writes, locks or changes settings.';
	if (first === 'explain' && /\banaly[sz]e\b/i.test(plain)) return 'EXPLAIN ANALYZE runs the statement. Use plain EXPLAIN.';
	if (/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b/i.test(plain)) return 'Locking reads (FOR UPDATE / FOR SHARE) are not allowed.';
	if (SIDE_EFFECTS.test(plain)) return 'The statement calls a function that changes something or reaches outside the database. That is not allowed.';
	return null;
}

export const ROWS_DEFAULT = 50;
export const ROWS_MAX = 200;
const CELL_MAX = 300;
const PAYLOAD_MAX = 24_000;

/**
 * A result as the model gets it: columns, then one JSON array per row; long values are cut and rows
 * stop when the text gets too long, with a note saying so.
 */
export function formatResult(result: QueryResult, maxRows: number): { text: string; rows: number } {
	const cell = (v: string | null): string | null => (v === null ? null : v.length > CELL_MAX ? `${v.slice(0, CELL_MAX)}…` : v);
	const lines = [`columns: ${JSON.stringify(result.columns)}`];
	let size = lines[0].length;
	let shown = 0;
	let cut = false;
	for (const row of result.rows.slice(0, maxRows)) {
		const line = JSON.stringify(row.map(cell));
		if (size + line.length > PAYLOAD_MAX) {
			cut = true;
			break;
		}
		lines.push(line);
		size += line.length + 1;
		shown++;
	}
	const more = cut || result.rows.length > maxRows || result.truncated;
	lines.push(more ? `(${shown} rows shown, there are more. Add a narrower WHERE, aggregate, or a LIMIT.)` : `(${shown} rows)`);
	return { text: lines.join('\n'), rows: shown };
}
