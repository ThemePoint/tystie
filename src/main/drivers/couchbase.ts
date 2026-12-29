import { connect, SamplingScan, type Cluster, type QueryOptions, type QueryResult as CbQueryResult } from 'couchbase';
import { randomUUID } from 'node:crypto';
import type { ActivitySession, CellValue, ColumnInfo, Connection, ObjectGroup, QueryResult, SchemaInfo, TableChanges, TableDetails, TableShape } from '../../shared/ipc';
import { qualifiedName, quoteIdent, selectAll, type TableFilter } from '../../shared/sqlNames';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, type Driver, type DriverSession, type Endpoint, type NativeTables } from './types';
import { tlsOf } from './tls';
import type { BoundStatement } from '../../shared/sqlParams';

/**
 * Couchbase through its SDK. `bucket.scope` is a schema, collections are tables, documents rows with
 * their key as `_id`. Reads, the console and saving use SQL++; saving runs one statement per row
 * (UPDATE … USE KEYS, INSERT, DELETE), in order and checked, but not all-or-nothing.
 */

const ENGINE = 'couchbase' as const;
const q = (name: string): string => quoteIdent(ENGINE, name);
/** Documents read to guess a collection's fields. */
const SAMPLE = 100;
/** The document key as a column. */
const ID = '_id';

/** A JSON value as a grid cell. */
function cell(value: unknown): CellValue {
	if (value === null || value === undefined) return null;
	if (typeof value === 'string') return value;
	if (typeof value === 'object') return JSON.stringify(value);
	return String(value);
}

function typeOf(value: unknown): string {
	if (value === null) return 'null';
	if (Array.isArray(value)) return 'array';
	return typeof value === 'object' ? 'object' : typeof value;
}

/** A cell's text as the JSON value to write, typed after the field. */
function typed(text: CellValue, type: string, field: string): unknown {
	if (text === null) return null;
	const fail = (): never => {
		throw new Error(`${field}: "${text}" is not a valid ${type}`);
	};
	const json = (): unknown => {
		try {
			return JSON.parse(text);
		} catch {
			return fail();
		}
	};
	switch (type) {
		case 'string':
			return text;
		case 'number': {
			const n = Number(text);
			return text.trim() !== '' && Number.isFinite(n) ? n : fail();
		}
		case 'boolean':
			return /^(true|false)$/i.test(text.trim()) ? text.trim().toLowerCase() === 'true' : fail();
		case 'object': {
			const v = json();
			return v && typeof v === 'object' && !Array.isArray(v) ? v : fail();
		}
		case 'array': {
			const v = json();
			return Array.isArray(v) ? v : fail();
		}
		default: {
			// Mixed or unknown fields: JSON where the text is JSON (42, true, {…}), else a string.
			const t = text.trim();
			if (/^(-?\d+(\.\d+)?([eE][-+]?\d+)?|true|false|null)$/.test(t) || /^[[{]/.test(t)) {
				try {
					return JSON.parse(t);
				} catch {
					return text;
				}
			}
			return text;
		}
	}
}

/** `bucket.scope` (scope names have no dots, bucket names may). */
function splitSchema(schema: string): { bucket: string; scope: string } {
	const dot = schema.lastIndexOf('.');
	return { bucket: schema.slice(0, dot), scope: schema.slice(dot + 1) };
}

/** Queries without an index fail; say how to make one. */
function explain(err: unknown, keyspace: string): Error {
	const message = (err as { cause?: { first_error_message?: string }; message?: string })?.cause?.first_error_message ?? (err as Error)?.message ?? String(err);
	if (/no index available/i.test(message)) return new Error(`No index can serve this query. Create one first, e.g.: CREATE PRIMARY INDEX ON ${keyspace}`);
	return new Error(message);
}

export const couchbaseDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = endpoint.host ?? connection.host ?? 'localhost';
		const port = endpoint.port ?? connection.port ?? 11210;
		const own = tlsOf(endpoint);
		const tls = own ? own.mode !== 'disable' : /^(1|true|yes)$/i.test(param(connection, 'ssl') ?? param(connection, 'tls') ?? '');
		const hostPart = `${host.includes(':') ? `[${host}]` : host}${port === 11210 || port === 11207 ? '' : `:${port}`}`;
		// The SDK only knows a trust store and a switch that skips the check.
		const cluster: Cluster = await connect(`${tls ? 'couchbases' : 'couchbase'}://${hostPart}${own?.mode === 'require' ? '?tls_verify=none' : ''}`, {
			...(tls && own?.caFile ? { security: { trustStorePath: own.caFile } } : {}),
			username: connection.user ?? '',
			password: endpoint.password ?? '',
			timeouts: { connectTimeout: CONNECT_TIMEOUT_MS, bootstrapTimeout: CONNECT_TIMEOUT_MS, queryTimeout: 120_000, managementTimeout: 30_000 },
		});
		const readOnly = !!connection.readOnly;
		const onlyBucket = connection.database?.trim() || undefined;
		let running: string | undefined;

		const run = async <T = Record<string, unknown>>(statement: string, options: QueryOptions = {}): Promise<CbQueryResult<T>> => cluster.query<T>(statement, { readOnly, metrics: true, ...options });
		const version = await run<{ version: string }>('select raw ds_version()')
			.then(r => String(r.rows[0] ?? ''))
			.catch(() => '');

		/** Collections by `bucket.scope`, system scopes left out. */
		async function keyspaces(): Promise<Map<string, string[]>> {
			const rows = (await run<{ b: string; s: string; c: string }>('select k.`bucket` as b, k.`scope` as s, k.name as c from system:keyspaces as k where k.`bucket` is not missing')).rows;
			const out = new Map<string, string[]>();
			for (const r of rows) {
				if (r.s.startsWith('_system') || (onlyBucket && r.b !== onlyBucket)) continue;
				const key = `${r.b}.${r.s}`;
				(out.get(key) ?? out.set(key, []).get(key)!).push(r.c);
			}
			for (const list of out.values()) list.sort((a, b) => a.localeCompare(b));
			return new Map([...out].sort(([a], [b]) => a.localeCompare(b)));
		}

		const cache = new Map<string, { at: number; columns: ColumnInfo[] }>();
		/** `_id`, then the fields a sample of documents holds (with their JSON type). */
		async function fieldsOf(schema: string, collection: string): Promise<ColumnInfo[]> {
			const cacheKey = `${schema}.${collection}`;
			const hit = cache.get(cacheKey);
			if (hit && Date.now() - hit.at < 30_000) return hit.columns;
			const { bucket, scope } = splitSchema(schema);
			let docs: unknown[] = await run(`select raw d from ${qualifiedName(ENGINE, schema, collection)} as d limit ${SAMPLE}`)
				.then(r => r.rows)
				.catch(() => []);
			// Without an index SQL++ can't read; a sampling scan over the key-value service still can.
			if (!docs.length)
				docs = await cluster
					.bucket(bucket)
					.scope(scope)
					.collection(collection)
					.scan(new SamplingScan(SAMPLE), { timeout: 10_000 })
					.then(results => results.map(r => r.content))
					.catch(() => []);
			const types = new Map<string, Set<string>>();
			for (const doc of docs) if (doc && typeof doc === 'object' && !Array.isArray(doc)) for (const [field, value] of Object.entries(doc)) if (value !== null) (types.get(field) ?? types.set(field, new Set()).get(field)!).add(typeOf(value));
			const typeName = (field: string): string => {
				const seen = [...(types.get(field) ?? [])];
				return seen.length === 1 ? seen[0] : seen.length ? 'mixed' : 'unknown';
			};
			const columns: ColumnInfo[] = [
				{ name: ID, type: 'key', nullable: false, hasDefault: false, generated: false },
				...[...types.keys()]
					.filter(f => f !== ID)
					.sort((a, b) => a.localeCompare(b))
					.map(f => ({ name: f, type: typeName(f), nullable: true, hasDefault: false, generated: false })),
			];
			cache.set(cacheKey, { at: Date.now(), columns });
			return columns;
		}

		/** Rows as a grid: the given columns first, fields no column has after them. */
		function grid(rows: unknown[], known: string[]): { columns: string[]; rows: CellValue[][] } {
			// `select raw …` and scalar results: one column.
			if (rows.some(r => !r || typeof r !== 'object' || Array.isArray(r))) return { columns: ['$1'], rows: rows.map(r => [cell(r)]) };
			const objects = rows as Record<string, unknown>[];
			const columns = known.filter(k => objects.some(o => k in o));
			const seen = new Set(columns);
			for (const o of objects)
				for (const k of Object.keys(o))
					if (!seen.has(k)) {
						seen.add(k);
						columns.push(k);
					}
			return { columns, rows: objects.map(o => columns.map(c => cell(o[c]))) };
		}

		/** The edits as SQL++ with positional parameters ($1, $2, …). */
		async function statementsFor(schema: string, collection: string, changes: TableChanges): Promise<{ sql: string; params: unknown[]; check: boolean }[]> {
			const columns = await fieldsOf(schema, collection);
			const types = new Map(columns.map(c => [c.name, c.type]));
			const name = qualifiedName(ENGINE, schema, collection);
			const value = (field: string, text: CellValue): unknown => typed(text, types.get(field) ?? 'unknown', field);
			const idOf = (key: Record<string, CellValue>): string => {
				const id = key?.[ID];
				if (id === undefined || id === null) throw new Error('A document is not identified by its key');
				return id;
			};
			const out: { sql: string; params: unknown[]; check: boolean }[] = [];
			for (const d of changes.deletes ?? []) out.push({ sql: `delete from ${name} use keys $1`, params: [idOf(d.key)], check: true });
			for (const u of changes.updates ?? []) {
				const entries = Object.entries(u.values ?? {});
				if (!entries.length) continue;
				if (entries.some(([f]) => f === ID)) throw new Error("A document's key can't be changed; add a new document instead");
				const params: unknown[] = [idOf(u.key)];
				const set = entries.map(([f, v]) => (params.push(value(f, v)), `d.${q(f)} = $${params.length}`));
				out.push({ sql: `update ${name} as d use keys $1 set ${set.join(', ')}`, params, check: true });
			}
			for (const i of changes.inserts ?? []) {
				const entries = Object.entries(i.values ?? {}).filter(([, v]) => v !== undefined);
				const id = i.values?.[ID];
				if (id === undefined || id === null || id === '') throw new Error(`A new document needs a key (${ID})`);
				const doc = Object.fromEntries(entries.filter(([f, v]) => f !== ID && v !== null).map(([f, v]) => [f, value(f, v)]));
				out.push({ sql: `insert into ${name} (key, value) values ($1, $2)`, params: [id, doc], check: true });
			}
			return out;
		}

		const native: NativeTables = {
			async rows(schema: string, collection: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
				const started = Date.now();
				const known = (await fieldsOf(schema, collection)).map(c => c.name);
				const name = qualifiedName(ENGINE, schema, collection);
				const result = await run(selectAll(ENGINE, schema, collection, limit + 1, filter, offset)).catch((err: unknown) => {
					throw explain(err, name);
				});
				const { columns, rows } = grid(result.rows.slice(0, limit), known);
				return { columns: columns.length ? columns : known, rows, truncated: result.rows.length > limit, durationMs: Date.now() - started };
			},
			async count(schema: string, collection: string, filter: TableFilter): Promise<number> {
				const where = filter.where?.trim();
				const name = qualifiedName(ENGINE, schema, collection);
				const result = await run<number>(`select raw count(*) from ${name} as d${where ? ` where ${where}` : ''}`).catch((err: unknown) => {
					throw explain(err, name);
				});
				return Number(result.rows[0] ?? 0);
			},
			async preview(schema: string, collection: string, _shape: TableShape, changes: TableChanges): Promise<string[]> {
				// JSON literals are SQL++ literals.
				return (await statementsFor(schema, collection, changes)).map(s => `${s.sql.replace(/\$(\d+)/g, (_m, n: string) => JSON.stringify(s.params[Number(n) - 1]))};`);
			},
			...(readOnly
				? {}
				: {
						async apply(schema: string, collection: string, _shape: TableShape, changes: TableChanges): Promise<void> {
							const statements = await statementsFor(schema, collection, changes);
							let done = 0;
							for (const s of statements) {
								const result = await run(s.sql, { parameters: s.params }).catch((err: unknown) => {
									const message = explain(err, '').message;
									throw new Error(`${done ? `${done} of ${statements.length} changes were saved; then ` : ''}${/duplicate key/i.test(message) ? 'a document with this key exists already' : message}`);
								});
								if (s.check && (result.meta.metrics?.mutationCount ?? 0) === 0) throw new Error(`${done ? `${done} of ${statements.length} changes were saved; then ` : ''}a document does not exist (any more): ${String(s.params[0])}`);
								done++;
							}
							cache.delete(`${schema}.${collection}`);
						},
					}),
		};

		const session: DriverSession = {
			serverVersion: `Couchbase ${version}`.trim(),
			native,

			async ping() {
				await cluster.ping();
			},

			async listSchemas(): Promise<SchemaInfo[]> {
				const spaces = await keyspaces();
				return [...spaces].map(([name, collections]) => ({ name, tables: collections.map(c => ({ name: c, kind: 'table' as const, rowEstimate: 0, sizeBytes: 0 })) }));
			},

			async listObjects(): Promise<ObjectGroup[]> {
				// Needs admin rights; others see nothing here.
				const users = await run<{ id: string; domain: string }>('select u.id, u.domain from system:user_info as u')
					.then(r => r.rows)
					.catch(() => []);
				return users.length ? [{ kind: 'user', items: users.map(u => ({ name: u.id, detail: u.domain })) }] : [];
			},

			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement): Promise<QueryResult> {
				const started = Date.now();
				running = randomUUID();
				try {
					// $1, $2 … as positional parameters of the query service.
					const result = await run(sql.trim().replace(/;\s*$/, ''), { clientContextId: running, ...(bound ? { parameters: bound.values } : {}) }).catch((err: unknown) => {
						throw explain(err, 'the keyspace');
					});
					const affected = result.meta.metrics?.mutationCount;
					if (!result.rows.length && affected !== undefined && affected > 0) return { columns: [], rows: [], truncated: false, affected, durationMs: Date.now() - started };
					const { columns, rows } = grid(result.rows.slice(0, maxRows), [ID]);
					return { columns, rows, truncated: result.rows.length > maxRows, affected: affected || undefined, durationMs: Date.now() - started };
				} finally {
					running = undefined;
				}
			},

			async cancel() {
				if (running) await run('delete from system:active_requests where clientContextID = $1', { parameters: [running], readOnly: false }).catch(() => undefined);
			},

			async tableInfo(schema: string, collection: string) {
				return { kind: 'table' as const, columns: await fieldsOf(schema, collection), primaryKey: [ID] };
			},

			async diagram(schema: string) {
				const collections = (await keyspaces()).get(schema) ?? [];
				const tables = await Promise.all(collections.map(async name => ({ name, kind: 'table' as const, columns: (await fieldsOf(schema, name)).map(c => ({ name: c.name, type: c.type, nullable: c.nullable, pk: c.name === ID })) })));
				return { tables, relations: [] };
			},

			async tableDetails(schema: string, collection: string): Promise<TableDetails> {
				const { bucket, scope } = splitSchema(schema);
				const name = qualifiedName(ENGINE, schema, collection);
				const rows = (
					await run<{ name: string; index_key?: string[]; condition?: string; is_primary?: boolean; state?: string }>(
						'select i.name, i.index_key, i.`condition`, i.is_primary, i.state from system:indexes as i where i.bucket_id = $1 and i.scope_id = $2 and i.keyspace_id = $3',
						{ parameters: [bucket, scope, collection] },
					).catch(() => ({ rows: [] }))
				).rows.sort((a, b) => Number(!!b.is_primary) - Number(!!a.is_primary) || a.name.localeCompare(b.name));
				const definition = (i: (typeof rows)[number]): string =>
					i.is_primary ? `create primary index ${q(i.name)} on ${name}` : `create index ${q(i.name)} on ${name}(${(i.index_key ?? []).join(', ')})${i.condition ? ` where ${i.condition}` : ''}`;
				return {
					foreignKeys: [],
					referencedBy: [],
					indexes: [
						{ name: 'document key', columns: [ID], unique: true, primary: true, definition: 'meta().id' },
						...rows.map(i => ({
							name: i.name,
							columns: i.is_primary ? [ID] : (i.index_key ?? []).map(k => k.replace(/`/g, '')),
							unique: false,
							primary: false,
							definition: `${definition(i)}${i.state && i.state !== 'online' ? ` -- ${i.state}` : ''}`,
						})),
					],
					constraints: [],
					triggers: [],
					ddl: [`create collection ${name};`, ...rows.map(i => `${definition(i)};`)].join('\n'),
				};
			},

			async columnCatalog() {
				const catalog: Record<string, Record<string, [string, string, 0 | 1][]>> = {};
				let budget = 100;
				for (const [schema, collections] of await keyspaces())
					for (const c of collections) {
						if (budget-- <= 0) return catalog;
						(catalog[schema] ??= {})[c] = (await fieldsOf(schema, c).catch(() => [])).map(f => [f.name, f.type, f.nullable ? 1 : 0]);
					}
				return catalog;
			},

			activity: {
				async sessions(): Promise<ActivitySession[]> {
					const rows = (
						await run<{ requestId: string; clientContextID?: string; elapsedTime?: string; requestTime?: string; state?: string; statement?: string; users?: string; remoteAddr?: string }>(
							'select r.requestId, r.clientContextID, r.elapsedTime, r.requestTime, r.state, r.statement, r.users, r.remoteAddr from system:active_requests as r',
						)
					).rows;
					const ms = (text?: string): number | null => {
						const m = /^([\d.]+)(ns|µs|us|ms|s|m)$/.exec(text ?? '');
						if (!m) return null;
						return Number(m[1]) * ({ ns: 1e-6, µs: 1e-3, us: 1e-3, ms: 1, s: 1000, m: 60_000 } as Record<string, number>)[m[2]];
					};
					return (
						rows
							// Not the lookup itself.
							.filter(r => r.clientContextID !== running && !/system:active_requests/i.test(r.statement ?? ''))
							.map(r => ({
								id: r.requestId,
								user: r.users ?? '',
								client: r.remoteAddr ?? '',
								database: '',
								application: r.clientContextID ?? '',
								state: r.state ?? '',
								wait: '',
								startedAt: r.requestTime ?? null,
								durationMs: ms(r.elapsedTime),
								query: r.statement ?? '',
								blockedBy: [],
							}))
					);
				},
				async stop(id: string) {
					await run('delete from system:active_requests where requestId = $1', { parameters: [id], readOnly: false });
				},
			},

			async close() {
				await cluster.close();
			},
		};
		return session;
	},
};
