import { CosmosClient, type Container, type ContainerDefinition, type FeedOptions, type PartitionKey, type QueryIterator, type SqlParameter } from '@azure/cosmos';
import { DefaultAzureCredential } from '@azure/identity';
import { randomUUID } from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import type { CellValue, ColumnInfo, Connection, QueryResult, SchemaInfo, TableChanges, TableConstraint, TableDetails, TableIndex, TableShape } from '../../shared/ipc';
import type { TableFilter } from '../../shared/sqlNames';
import type { BindValue, BoundStatement } from '../../shared/sqlParams';
import { cosmosFrom, cosmosNulls, COSMOS_ALIAS } from '../../shared/cosmosQuery';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, type Driver, type DriverCursor, type DriverSession, type Endpoint, type NativeTables } from './types';
import { tlsOf, verifies } from './tls';
import type { DocField, DocItem, DocNode, DocumentsRequest, DocumentsResponse } from '../../shared/documents';
import { parseValue, ShellSyntaxError, type Construct } from './firestoreShell';

/**
 * Azure Cosmos DB for NoSQL (and its emulator) through @azure/cosmos. Databases are schemas,
 * containers tables, items rows identified by `id` plus their partition key. The console runs Cosmos
 * SQL against the container its FROM names (see shared/cosmosQuery), binds `@name` parameters and
 * reads page by page with continuation tokens. Every read reports its request charge (RU).
 * Saving runs one call per row (delete, replace with the item's ETag, create), in order and checked,
 * not all-or-nothing: Cosmos only batches within one partition key.
 */

/** Items read to guess a container's fields. */
const SAMPLE = 100;
/** Properties the service adds to every item; the grid leaves them out (only `_ts` is shown). */
const SYSTEM = new Set(['_rid', '_self', '_etag', '_attachments', '_lsn']);
/** The partition key as a column when it is not a top-level field (nested paths, hierarchical keys). */
const PK_COLUMN = '_pk';
/** Item ids look like this when the grid adds an item without one. */
const newId = (): string => randomUUID();

/** Hosts the emulator runs on: only there may the certificate go unchecked. */
export function isLocalHost(host: string): boolean {
	const h = host.toLowerCase().replace(/^\[|\]$/g, '');
	if (h === 'localhost' || h.endsWith('.localhost') || h === 'host.docker.internal' || h === '::1') return true;
	return net.isIPv4(h) && h.startsWith('127.');
}

/** `AccountEndpoint=https://…;AccountKey=…;` as endpoint and key; null when the text is just a key. */
export function parseConnectionString(text: string): { endpoint: string; key: string } | null {
	if (!/AccountEndpoint\s*=/i.test(text)) return null;
	const parts = new Map<string, string>();
	for (const part of text.split(';')) {
		const eq = part.indexOf('=');
		if (eq > 0) parts.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
	}
	const endpoint = parts.get('accountendpoint') ?? '';
	const key = parts.get('accountkey') ?? '';
	if (!endpoint || !key) throw new Error('The connection string needs AccountEndpoint and AccountKey');
	return { endpoint, key };
}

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

/** `/address/city` as its property names. */
const segmentsOf = (path: string): string[] =>
	path
		.replace(/^\//, '')
		.split('/')
		.map(s => s.replace(/^\["?|"?\]$/g, '').replace(/^"|"$/g, ''));

function valueAt(doc: Record<string, unknown>, segments: string[]): unknown {
	let at: unknown = doc;
	for (const s of segments) {
		if (!at || typeof at !== 'object') return undefined;
		at = (at as Record<string, unknown>)[s];
	}
	return at;
}

/** A bound value as JSON for the query (lists as arrays, everything else as entered). */
const bindJson = (value: BindValue): unknown => value;

/** What the service says, without the request's headers and diagnostics it appends. */
function explain(err: unknown): Error {
	const e = err as { code?: number | string; message?: string; body?: { message?: string } };
	let message = e.body?.message ?? e.message ?? String(err);
	// Service messages repeat themselves as JSON with ActivityIds; the first sentence says it.
	const m = /"Message":\s*"((?:[^"\\]|\\.)*)"/.exec(message) ?? /Message:\s*\{"Errors":\["((?:[^"\\]|\\.)*)"/.exec(message);
	if (m) message = m[1].replace(/\\"/g, '"');
	message = message.replace(/\r?\nActivityId:[\s\S]*$/, '').replace(/,?\s*RequestStartTime:[\s\S]*$/, '');
	if (e.code === 401) return new Error('The key was not accepted (401). Check the account key or the Entra ID role');
	if (e.code === 403) return new Error(`Access denied (403): ${message}`);
	return new Error(message);
}

interface Meta {
	definition: ContainerDefinition;
	paths: string[];
	multi: boolean;
	/** Top-level partition key fields that are columns of their own (not `id`). */
	pkFields: string[];
	/** Whether the key needs the `_pk` column (a nested or hierarchical path). */
	pkColumn: boolean;
}

export const cosmosDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const secret = endpoint.password ?? '';
		const fromString = connection.auth === 'password' ? parseConnectionString(secret) : null;
		const rawHost = (endpoint.host ?? connection.host ?? '')
			.trim()
			.replace(/^https?:\/\//i, '')
			.replace(/[/:].*$/, '');
		const own = tlsOf(endpoint);
		const plain = own?.mode === 'disable';
		const port = endpoint.port ?? connection.port ?? (plain ? 8081 : 443);
		let url = fromString?.endpoint ?? `${plain ? 'http' : 'https'}://${rawHost.includes(':') ? `[${rawHost}]` : rawHost}${port === 443 && !plain ? '' : `:${port}`}/`;
		if (fromString && plain) url = url.replace(/^https:/i, 'http:');
		const host = new URL(url).hostname;
		if (!host) throw new Error('Enter the account endpoint, e.g. myaccount.documents.azure.com');
		const local = isLocalHost(host);
		// Without a check only the emulator on this machine: its certificate is self-signed.
		if (own && !plain && !verifies(own) && !local) throw new Error('The certificate can only go unchecked for the emulator on this machine (localhost). Add the CA file instead');
		// No own settings on this machine: the emulator, whose certificate is self-signed.
		const trustLocal = !own && local;
		const agent = url.startsWith('https:') && (trustLocal || (own && (!verifies(own) || own.ca))) ? new https.Agent({ keepAlive: true, rejectUnauthorized: !trustLocal && !!own && verifies(own), ...(own?.ca ? { ca: own.ca } : {}) }) : undefined;
		const tenantId = param(connection, 'tenantId');
		const client = new CosmosClient({
			endpoint: url,
			...(connection.auth === 'entra-id' ? { aadCredentials: new DefaultAzureCredential(tenantId ? { tenantId } : {}) } : { key: fromString?.key ?? secret }),
			...(agent ? { agent } : {}),
			// The emulator names regional endpoints it can't be reached on from here.
			connectionPolicy: { requestTimeout: CONNECT_TIMEOUT_MS * 3, enableEndpointDiscovery: !local },
		});
		const readOnly = !!connection.readOnly;
		const onlyDatabase = connection.database?.trim() || undefined;
		let running: AbortController | undefined;
		/** The console's database (useSchema); the connection's own or the first one by default. */
		let current: string | undefined = onlyDatabase;

		const databases = async (): Promise<string[]> => {
			const { resources } = await client.databases
				.readAll()
				.fetchAll()
				.catch((err: unknown) => {
					throw explain(err);
				});
			return resources
				.map(d => d.id)
				.filter(id => !onlyDatabase || id === onlyDatabase)
				.sort((a, b) => a.localeCompare(b));
		};
		const containersOf = async (database: string): Promise<string[]> => {
			const { resources } = await client
				.database(database)
				.containers.readAll()
				.fetchAll()
				.catch((err: unknown) => {
					throw explain(err);
				});
			return resources.map(c => c.id).sort((a, b) => a.localeCompare(b));
		};
		// Proves the endpoint and the login.
		const first = await databases();
		if (onlyDatabase && !first.length) throw new Error(`The database ${onlyDatabase} does not exist`);
		const account = await client.getDatabaseAccount().catch(() => null);
		const container = (schema: string, name: string): Container => client.database(schema).container(name);

		const metas = new Map<string, { at: number; meta: Meta }>();
		async function metaOf(schema: string, name: string): Promise<Meta> {
			const cacheKey = `${schema}\u0000${name}`;
			const hit = metas.get(cacheKey);
			if (hit && Date.now() - hit.at < 30_000) return hit.meta;
			const { resource } = await container(schema, name)
				.read()
				.catch((err: unknown) => {
					throw explain(err);
				});
			if (!resource) throw new Error(`The container ${name} does not exist`);
			const paths = resource.partitionKey?.paths ?? [];
			const multi = resource.partitionKey?.kind === 'MultiHash' || paths.length > 1;
			const top = paths.map(segmentsOf).filter(s => s.length === 1 && s[0] !== 'id');
			const meta: Meta = { definition: resource, paths, multi, pkFields: multi ? [] : top.map(s => s[0]), pkColumn: multi || paths.some(p => segmentsOf(p).length > 1) };
			metas.set(cacheKey, { at: Date.now(), meta });
			return meta;
		}
		const pkOf = (meta: Meta, doc: Record<string, unknown>): PartitionKey => {
			const values = meta.paths.map(p => {
				const v = valueAt(doc, segmentsOf(p));
				// No value: the "none" partition key ({}), which is not the same as null.
				return v === undefined ? {} : (v as string | number | boolean | null);
			});
			return (meta.multi ? values : values[0]) as PartitionKey;
		};

		const fieldCache = new Map<string, { at: number; columns: ColumnInfo[] }>();
		/** `id`, the partition key, then the fields a sample of items holds (with their JSON type). */
		async function fieldsOf(schema: string, name: string): Promise<ColumnInfo[]> {
			const cacheKey = `${schema}\u0000${name}`;
			const hit = fieldCache.get(cacheKey);
			if (hit && Date.now() - hit.at < 30_000) return hit.columns;
			const meta = await metaOf(schema, name);
			const { resources } = await container(schema, name)
				.items.query<Record<string, unknown>>(`SELECT TOP ${SAMPLE} * FROM c`, { maxItemCount: SAMPLE })
				.fetchNext()
				.catch(() => ({ resources: [] as Record<string, unknown>[] }));
			const types = new Map<string, Set<string>>();
			for (const doc of resources) for (const [field, value] of Object.entries(doc)) if (value !== null && !SYSTEM.has(field)) (types.get(field) ?? types.set(field, new Set()).get(field)!).add(typeOf(value));
			const typeName = (field: string): string => {
				const seen = [...(types.get(field) ?? [])];
				return seen.length === 1 ? seen[0] : seen.length ? 'mixed' : 'unknown';
			};
			const keys = ['id', ...meta.pkFields];
			const columns: ColumnInfo[] = [
				{ name: 'id', type: 'string', nullable: false, hasDefault: true, generated: false },
				...meta.pkFields.map(f => ({ name: f, type: typeName(f) === 'unknown' ? 'string' : typeName(f), nullable: false, hasDefault: false, generated: false })),
				...(meta.pkColumn ? [{ name: PK_COLUMN, type: 'partition key', nullable: false, hasDefault: false, generated: true }] : []),
				...[...types.keys()]
					.filter(f => !keys.includes(f) && f !== '_ts' && f !== PK_COLUMN)
					.sort((a, b) => a.localeCompare(b))
					.map(f => ({ name: f, type: typeName(f), nullable: true, hasDefault: false, generated: false })),
				...(types.has('_ts') ? [{ name: '_ts', type: 'number', nullable: true, hasDefault: true, generated: true }] : []),
			];
			fieldCache.set(cacheKey, { at: Date.now(), columns });
			return columns;
		}

		/**
		 * Items as a grid: the given columns first, then what else they hold. `table`: the data view, which
		 * keeps every known column (the edits need them) and leaves the system properties out.
		 */
		function grid(rows: unknown[], known: string[], meta: Meta, table: boolean = false): { columns: string[]; rows: CellValue[][] } {
			// `SELECT VALUE …` and scalar results: one column.
			if (rows.some(r => !r || typeof r !== 'object' || Array.isArray(r))) return { columns: ['$1'], rows: rows.map(r => [cell(r)]) };
			const objects = rows as Record<string, unknown>[];
			const columns = table ? [...known] : known.filter(k => objects.some(o => k in o));
			const seen = new Set(columns);
			for (const o of objects)
				for (const k of Object.keys(o))
					if (!seen.has(k) && !(table && SYSTEM.has(k))) {
						seen.add(k);
						columns.push(k);
					}
			return { columns, rows: objects.map(o => columns.map(c => (c === PK_COLUMN ? JSON.stringify(pkOf(meta, o)) : cell(o[c])))) };
		}

		/** A query page by page; `maxItemCount` per page, the iterator keeps the continuation token. */
		const iterate = (schema: string, name: string, spec: { query: string; parameters?: SqlParameter[] }, options: FeedOptions = {}): QueryIterator<unknown> => container(schema, name).items.query<unknown>(spec, { maxItemCount: 100, ...options });

		/** The console's statement: which container, and the SQL as Cosmos takes it. */
		async function target(sql: string, schema: string | null): Promise<{ database: string; container: string; query: string }> {
			const database = schema || current || first[0];
			if (!database) throw new Error('There is no database on this account yet');
			const names = await containersOf(database);
			const resolved = cosmosFrom(sql.trim().replace(/;\s*$/, ''), names);
			return { database, container: resolved.container, query: cosmosNulls(resolved.sql) };
		}
		const parametersOf = (bound?: BoundStatement): SqlParameter[] | undefined => (bound ? bound.keys.map((k, i) => ({ name: `@${k}`, value: bindJson(bound.values[i]) as never })) : undefined);
		const charge = (ru: number): string => `Request charge: ${ru.toLocaleString('en', { maximumFractionDigits: 2 })} RU`;

		/** The grid's edits as calls, typed after the fields; shared by preview and save. */
		type Op = { kind: 'delete'; id: string; key: Record<string, CellValue> } | { kind: 'update'; id: string; key: Record<string, CellValue>; set: Record<string, unknown> } | { kind: 'insert'; doc: Record<string, unknown> };
		async function operations(schema: string, name: string, changes: TableChanges): Promise<Op[]> {
			const columns = await fieldsOf(schema, name);
			const meta = await metaOf(schema, name);
			const types = new Map(columns.map(c => [c.name, c.type]));
			const keyFields = new Set(['id', ...meta.pkFields, PK_COLUMN, ...meta.paths.map(p => segmentsOf(p)[0])]);
			const value = (field: string, text: CellValue): unknown => typed(text, types.get(field) ?? 'unknown', field);
			const idOf = (key: Record<string, CellValue>): string => {
				const id = key?.id;
				if (id === undefined || id === null) throw new Error('An item is not identified by its id');
				return id;
			};
			const out: Op[] = [];
			for (const d of changes.deletes ?? []) out.push({ kind: 'delete', id: idOf(d.key), key: d.key });
			for (const u of changes.updates ?? []) {
				const entries = Object.entries(u.values ?? {}).filter(([f]) => f !== '_ts');
				if (!entries.length) continue;
				const fixed = entries.find(([f]) => keyFields.has(f));
				if (fixed) throw new Error(`${fixed[0]} is part of the item's identity (id and partition key) and can't be changed. Add a new item instead`);
				if (entries.some(([f]) => SYSTEM.has(f))) throw new Error('System properties can not be changed');
				out.push({ kind: 'update', id: idOf(u.key), key: u.key, set: Object.fromEntries(entries.map(([f, v]) => [f, value(f, v)])) });
			}
			for (const i of changes.inserts ?? []) {
				const entries = Object.entries(i.values ?? {}).filter(([f, v]) => v !== undefined && v !== null && f !== PK_COLUMN && f !== '_ts' && !SYSTEM.has(f));
				const doc: Record<string, unknown> = Object.fromEntries(entries.map(([f, v]) => [f, f === 'id' ? v : value(f, v)]));
				if (!doc.id) doc.id = newId();
				out.push({ kind: 'insert', doc });
			}
			return out;
		}

		/** The partition key of the item a grid row names: from its key cells, or looked up by id when one is empty. */
		async function keyOf(schema: string, name: string, id: string, key: Record<string, CellValue>): Promise<PartitionKey> {
			const meta = await metaOf(schema, name);
			const types = new Map((await fieldsOf(schema, name)).map(c => [c.name, c.type]));
			if (!meta.paths.length) return {} as PartitionKey;
			if (meta.pkColumn && key[PK_COLUMN] !== undefined && key[PK_COLUMN] !== null) return JSON.parse(key[PK_COLUMN]) as PartitionKey;
			if (!meta.pkColumn && meta.pkFields.every(f => key[f] !== undefined && key[f] !== null)) {
				const values = meta.paths.map(p => {
					const f = segmentsOf(p)[0];
					return f === 'id' ? id : (typed(key[f], types.get(f) ?? 'unknown', f) as string | number | boolean);
				});
				return values[0] as PartitionKey;
			}
			// Null or missing partition key: the item tells which.
			const { resources } = await container(schema, name)
				.items.query<Record<string, unknown>>({ query: 'SELECT * FROM c WHERE c.id = @id', parameters: [{ name: '@id', value: id }] })
				.fetchAll();
			const doc = resources.find(r => meta.pkFields.every(f => (r[f] ?? null) === null || cell(r[f]) === key[f]));
			if (!doc) throw new Error(`The item ${id} does not exist (any more)`);
			return pkOf(meta, doc);
		}

		const describeKey = (pk: PartitionKey): string => JSON.stringify(pk);

		const native: NativeTables = {
			async rows(schema: string, name: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
				const started = Date.now();
				const known = (await fieldsOf(schema, name)).map(c => c.name);
				const meta = await metaOf(schema, name);
				const where = filter.where?.trim();
				const orderBy = filter.orderBy?.trim();
				// OFFSET … LIMIT pages the grid; one item more tells whether a next page exists.
				const query = cosmosNulls(`SELECT * FROM ${COSMOS_ALIAS}${where ? ` WHERE ${where}` : ''}${orderBy ? ` ORDER BY ${orderBy}` : ''} OFFSET ${Math.max(0, Math.floor(offset))} LIMIT ${limit + 1}`);
				const items: unknown[] = [];
				const it = iterate(schema, name, { query }, { maxItemCount: limit + 1 });
				try {
					while (items.length <= limit && it.hasMoreResults()) items.push(...(await it.fetchNext()).resources);
				} catch (err) {
					throw explain(err);
				}
				const { columns, rows } = grid(items.slice(0, limit), known, meta, true);
				return { columns: columns.length ? columns : known, rows, truncated: items.length > limit, durationMs: Date.now() - started };
			},
			async count(schema: string, name: string, filter: TableFilter): Promise<number> {
				const where = filter.where?.trim();
				const it = iterate(schema, name, { query: cosmosNulls(`SELECT VALUE COUNT(1) FROM ${COSMOS_ALIAS}${where ? ` WHERE ${where}` : ''}`) });
				const { resources } = await it.fetchAll().catch((err: unknown) => {
					throw explain(err);
				});
				// Cross-partition counts may come back as one number per partition.
				return resources.reduce<number>((sum, n) => sum + (Number(n) || 0), 0);
			},
			async preview(schema: string, name: string, _shape: TableShape, changes: TableChanges): Promise<string[]> {
				const ops = await operations(schema, name, changes);
				const meta = await metaOf(schema, name);
				const lines: string[] = [];
				for (const o of ops) {
					if (o.kind === 'insert') lines.push(`create ${JSON.stringify(o.doc)} -- partition key ${describeKey(pkOf(meta, o.doc))}`);
					else {
						const pk = await keyOf(schema, name, o.id, o.key).catch(() => '?' as unknown as PartitionKey);
						lines.push(o.kind === 'delete' ? `delete id ${JSON.stringify(o.id)} -- partition key ${describeKey(pk)}` : `replace id ${JSON.stringify(o.id)} set ${JSON.stringify(o.set)} -- partition key ${describeKey(pk)}`);
					}
				}
				return lines;
			},
			...(readOnly
				? {}
				: {
						async apply(schema: string, name: string, _shape: TableShape, changes: TableChanges): Promise<void> {
							const ops = await operations(schema, name, changes);
							const c = container(schema, name);
							let done = 0;
							const fail = (err: unknown, what: string): never => {
								const code = (err as { code?: number }).code;
								const why = code === 404 ? `${what} does not exist (any more)` : code === 409 ? `an item with this id exists already in this partition` : code === 412 ? `${what} was changed meanwhile` : explain(err).message;
								throw new Error(`${done ? `${done} of ${ops.length} changes were saved, then ` : ''}${why}`);
							};
							for (const o of ops) {
								if (o.kind === 'insert') await c.items.create(o.doc).catch((err: unknown) => fail(err, 'the item'));
								else {
									const pk = await keyOf(schema, name, o.id, o.key);
									const item = c.item(o.id, pk);
									if (o.kind === 'delete') await item.delete().catch((err: unknown) => fail(err, `the item ${o.id}`));
									else {
										// Read, change, write back only if nobody wrote in between (ETag).
										const { resource } = await item.read<Record<string, unknown>>().catch((err: unknown) => fail(err, `the item ${o.id}`));
										if (!resource) fail({ code: 404 }, `the item ${o.id}`);
										const etag = String(resource!._etag ?? '');
										const next = { ...resource!, ...o.set };
										await item.replace(next, etag ? { accessCondition: { type: 'IfMatch', condition: etag } } : {}).catch((err: unknown) => fail(err, `the item ${o.id}`));
									}
								}
								done++;
							}
							fieldCache.delete(`${schema}\u0000${name}`);
						},
					}),
		};

		/** Reads a query page by page through the SDK's iterator (continuation tokens), with the RU each page cost. */
		function cursorOf(it: QueryIterator<unknown>, signal: AbortController, meta: Meta): DriverCursor {
			let columns: string[] | null = null;
			let buffer: unknown[] = [];
			let total = 0;
			return {
				async read(n: number) {
					let ru = 0;
					try {
						while (buffer.length < n && it.hasMoreResults()) {
							const page = await it.fetchNext();
							ru += page.requestCharge ?? 0;
							buffer.push(...page.resources);
						}
					} catch (err) {
						throw explain(err);
					}
					total += ru;
					const rows = buffer.slice(0, n);
					buffer = buffer.slice(n);
					// Later pages keep the first page's columns: fields only later items hold are not shown.
					if (!columns) columns = grid(rows, ['id'], meta).columns;
					const cols = columns;
					const scalar = cols.length === 1 && cols[0] === '$1';
					const out = rows.map(r => (scalar || !r || typeof r !== 'object' || Array.isArray(r) ? [cell(r)] : cols.map(c => cell((r as Record<string, unknown>)[c]))));
					return { columns: cols, numeric: cols.map(() => false), rows: out, ...(ru ? { notices: [`${charge(ru)} (${total.toLocaleString('en', { maximumFractionDigits: 2 })} RU so far)`] } : {}) };
				},
				async cancel() {
					signal.abort();
				},
				async close() {
					signal.abort();
				},
			};
		}

		// ---- the document view: items as JSON trees, edited as a whole ----
		const docType = (v: unknown): string =>
			v === null || v === undefined ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'int' : 'double') : typeof v === 'boolean' ? 'bool' : typeof v === 'object' ? 'object' : 'string';
		const nodeOf = (v: unknown): DocNode =>
			Array.isArray(v)
				? { kind: 'array', items: v.map(nodeOf) }
				: v && typeof v === 'object'
					? { kind: 'object', entries: Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, nodeOf(x)]) }
					: { kind: 'value', type: docType(v), text: typeof v === 'string' ? v : JSON.stringify(v ?? null) };
		/** An item's card; its id names the item by id and partition key (`{"id":…,"pk":…}`). */
		const docItem = (meta: Meta, item: Record<string, unknown>): DocItem => {
			const data = Object.fromEntries(Object.entries(item).filter(([k]) => !SYSTEM.has(k) && k !== '_ts'));
			const pk = pkOf(meta, item);
			const fields: DocField[] = Object.entries(data).map(([key, v]) => ({ key, type: docType(v), source: JSON.stringify(v, null, 2) }));
			return {
				id: JSON.stringify({ id: item.id, pk }),
				idText: `${String(item.id)}${meta.paths.length && !(meta.paths.length === 1 && meta.paths[0] === '/id') ? ` · ${JSON.stringify(pk)}` : ''}`,
				tree: nodeOf(Object.fromEntries(Object.entries(item).filter(([k]) => !SYSTEM.has(k)))),
				source: JSON.stringify(data, null, 2),
				fields,
			};
		};
		/** JSON, relaxed (comments, single quotes, bare keys); the document panel's field kinds as plain values. */
		const construct: Construct = (name, args, pos) => {
			if (name === 'ISODate' || name === 'Date') {
				const d = new Date(String(args[0] ?? ''));
				if (Number.isNaN(d.getTime())) throw new ShellSyntaxError(`${name}(…) needs a date (at ${pos})`);
				return d.toISOString();
			}
			if (name === 'NumberLong' || name === 'NumberInt' || name === 'NumberDecimal') return Number(args[0]);
			if (name === 'ObjectId') return String(args[0] ?? '');
			throw new ShellSyntaxError(`Cosmos DB items are JSON: ${name}(…) at ${pos} is no JSON value`);
		};
		const parseItem = (source: string): Record<string, unknown> => {
			const v = parseValue(source, construct);
			if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ShellSyntaxError('An item is a JSON object in braces');
			return v as Record<string, unknown>;
		};
		const nameOf = (id: string): { id: string; pk: PartitionKey } => {
			const parsed = JSON.parse(id) as { id?: unknown; pk?: PartitionKey };
			if (typeof parsed.id !== 'string') throw new Error('Unknown item');
			return { id: parsed.id, pk: (parsed.pk ?? {}) as PartitionKey };
		};
		async function documents(request: DocumentsRequest): Promise<DocumentsResponse> {
			if (request.op === 'children') return null;
			const meta = await metaOf(request.schema, request.table);
			const c = container(request.schema, request.table);
			try {
				if (request.op === 'find') {
					const limit = Math.max(1, Math.min(500, Math.floor(request.limit) || 20));
					const where = request.where?.trim();
					const orderBy = request.orderBy?.trim();
					const query = cosmosNulls(`SELECT * FROM ${COSMOS_ALIAS}${where ? ` WHERE ${where}` : ''}${orderBy ? ` ORDER BY ${orderBy}` : ''} OFFSET ${Math.max(0, Math.floor(request.offset) || 0)} LIMIT ${limit + 1}`);
					const it = iterate(request.schema, request.table, { query }, { maxItemCount: limit + 1 });
					const items: Record<string, unknown>[] = [];
					while (items.length <= limit && it.hasMoreResults()) items.push(...((await it.fetchNext()).resources as Record<string, unknown>[]));
					return { docs: items.slice(0, limit).map(i => docItem(meta, i)), more: items.length > limit };
				}
				if (readOnly) throw new Error('This connection is read-only');
				if (request.op === 'delete') {
					const { id, pk } = nameOf(request.id);
					await c.item(id, pk).delete();
					return null;
				}
				const doc = parseItem(request.source);
				for (const k of SYSTEM) delete doc[k];
				delete doc._ts;
				if (request.op === 'insert') {
					if (doc.id === undefined || doc.id === '') doc.id = newId();
					if (typeof doc.id !== 'string') throw new Error('id must be a text');
					const { resource } = await c.items.create(doc);
					return resource ? docItem(meta, resource as unknown as Record<string, unknown>) : null;
				}
				// Replace: id and partition key name the item and stay; written only if nobody wrote in between.
				const { id, pk } = nameOf(request.id);
				if (doc.id === undefined) doc.id = id;
				if (doc.id !== id || JSON.stringify(pkOf(meta, doc)) !== JSON.stringify(pk)) throw new Error("id and the partition key name the item and can't be changed. Add a new item instead");
				const item = c.item(id, pk);
				const { resource: current } = await item.read<Record<string, unknown>>();
				if (!current) throw Object.assign(new Error('gone'), { code: 404 });
				const etag = String(current._etag ?? '');
				const { resource } = await item.replace(doc, etag ? { accessCondition: { type: 'IfMatch', condition: etag } } : {});
				fieldCache.delete(`${request.schema}\u0000${request.table}`);
				return resource ? docItem(meta, resource as unknown as Record<string, unknown>) : null;
			} catch (err) {
				const code = (err as { code?: number }).code;
				if (code === 404) throw new Error('The item was not found (deleted meanwhile?)');
				if (code === 409) throw new Error('An item with this id exists already in this partition');
				if (code === 412) throw new Error('The item was changed meanwhile. Reload and try again');
				throw err instanceof ShellSyntaxError ? err : explain(err);
			}
		}

		const session: DriverSession = {
			serverVersion: local ? `Azure Cosmos DB Emulator (${host}:${new URL(url).port || port})` : `Azure Cosmos DB${account?.resource?.writableLocations?.[0]?.name ? ` · ${account.resource.writableLocations[0].name}` : ''}`,
			native,
			documents,

			async ping() {
				await client.databases.readAll({ maxItemCount: 1 }).fetchNext();
			},

			async listSchemas(): Promise<SchemaInfo[]> {
				const names = await databases();
				return Promise.all(names.map(async name => ({ name, tables: (await containersOf(name).catch(() => [])).map(c => ({ name: c, kind: 'table' as const, rowEstimate: 0, sizeBytes: 0 })) })));
			},

			async listObjects() {
				return [];
			},

			async useSchema(schema: string | null) {
				current = schema ?? onlyDatabase;
			},

			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement): Promise<QueryResult> {
				const started = Date.now();
				const statement = bound?.sql ?? sql;
				if (!/^\s*select\b/i.test(statement)) throw new Error('Cosmos DB SQL only reads (SELECT …). Items are added, changed and deleted in the data view');
				const t = await target(statement, null);
				const meta = await metaOf(t.database, t.container);
				running = new AbortController();
				try {
					const it = iterate(t.database, t.container, { query: t.query, parameters: parametersOf(bound) }, { abortSignal: running.signal });
					const items: unknown[] = [];
					let ru = 0;
					while (items.length <= maxRows && it.hasMoreResults()) {
						const page = await it.fetchNext();
						ru += page.requestCharge ?? 0;
						items.push(...page.resources);
					}
					const { columns, rows } = grid(items.slice(0, maxRows), ['id'], meta);
					return { columns, rows, truncated: items.length > maxRows || it.hasMoreResults(), durationMs: Date.now() - started, notices: [charge(ru)] };
				} catch (err) {
					throw explain(err);
				} finally {
					running = undefined;
				}
			},

			async openCursor(sql: string, options: { bound?: BoundStatement; schema: string | null }): Promise<DriverCursor | null> {
				if (!/^\s*select\b/i.test(sql)) return null;
				const t = await target(sql, options.schema);
				const meta = await metaOf(t.database, t.container);
				const signal = new AbortController();
				const it = iterate(t.database, t.container, { query: t.query, parameters: parametersOf(options.bound) }, { abortSignal: signal.signal });
				return cursorOf(it, signal, meta);
			},

			async cancel() {
				running?.abort();
			},

			async tableInfo(schema: string, name: string) {
				const meta = await metaOf(schema, name);
				return { kind: 'table' as const, columns: await fieldsOf(schema, name), primaryKey: ['id', ...meta.pkFields, ...(meta.pkColumn ? [PK_COLUMN] : [])] };
			},

			async diagram(schema: string) {
				const names = await containersOf(schema);
				const tables = await Promise.all(
					names.slice(0, 100).map(async name => {
						const meta = await metaOf(schema, name).catch(() => null);
						const keys = new Set(['id', ...(meta?.pkFields ?? [])]);
						return { name, kind: 'table' as const, columns: (await fieldsOf(schema, name).catch(() => [])).map(c => ({ name: c.name, type: c.type, nullable: c.nullable, pk: keys.has(c.name) })) };
					}),
				);
				return { tables, relations: [] };
			},

			async tableDetails(schema: string, name: string): Promise<TableDetails> {
				const meta = await metaOf(schema, name);
				const d = meta.definition;
				const c = container(schema, name);
				const throughput = await c
					.readOffer()
					.then(r => r.resource)
					.catch(() => undefined)
					.then(async offer => {
						const of = (o: typeof offer): string | undefined => {
							const content = o?.content as { offerThroughput?: number; offerAutopilotSettings?: { maxThroughput?: number } } | undefined;
							if (content?.offerAutopilotSettings?.maxThroughput) return `autoscale up to ${content.offerAutopilotSettings.maxThroughput} RU/s`;
							return content?.offerThroughput ? `${content.offerThroughput} RU/s (manual)` : undefined;
						};
						if (of(offer)) return of(offer);
						const shared = await client
							.database(schema)
							.readOffer()
							.then(r => r.resource)
							.catch(() => undefined);
						return of(shared) ? `${of(shared)}, shared by the database` : 'serverless or not reported';
					});
				const triggers = await c.scripts.triggers
					.readAll()
					.fetchAll()
					.then(r => r.resources)
					.catch(() => []);
				const policy = d.indexingPolicy;
				const pkText = meta.paths.length ? `${meta.paths.join(', ')}${d.partitionKey?.kind ? ` (${d.partitionKey.kind}${d.partitionKey.version ? ` v${d.partitionKey.version}` : ''})` : ''}` : 'none';
				const indexes: TableIndex[] = [
					{ name: 'id', columns: ['id'], unique: true, primary: true, definition: 'unique within a partition key value' },
					...(policy?.includedPaths ?? []).map(p => ({ name: p.path, columns: [p.path], unique: false, primary: false, definition: `included${policy?.indexingMode ? ` · ${policy.indexingMode}` : ''}` })),
					...(policy?.excludedPaths ?? []).map(p => ({ name: p.path, columns: [p.path], unique: false, primary: false, definition: 'excluded' })),
					...(policy?.compositeIndexes ?? []).map((group, i) => ({
						name: `composite ${i + 1}`,
						columns: group.map(g => g.path),
						unique: false,
						primary: false,
						definition: group.map(g => `${g.path} ${g.order ?? 'ascending'}`).join(', '),
					})),
					...(policy?.spatialIndexes ?? []).map(s => ({ name: s.path, columns: [s.path], unique: false, primary: false, definition: `spatial · ${(s.types ?? []).join(', ')}` })),
				];
				const constraints: TableConstraint[] = [
					{ name: 'partition key', type: 'primary', definition: pkText },
					...(d.uniqueKeyPolicy?.uniqueKeys ?? []).map((u, i) => ({ name: `unique key ${i + 1}`, type: 'unique' as const, definition: u.paths.join(', ') })),
					{ name: 'throughput', type: 'check', definition: throughput ?? '' },
					...(d.defaultTtl !== undefined && d.defaultTtl !== null ? [{ name: 'time to live', type: 'check' as const, definition: d.defaultTtl === -1 ? 'on, per item' : `${d.defaultTtl} s` }] : []),
				];
				// What it takes to create the container again (the definition the SDK and the portal take).
				const definition = {
					id: d.id,
					partitionKey: d.partitionKey,
					indexingPolicy: policy,
					...(d.uniqueKeyPolicy?.uniqueKeys?.length ? { uniqueKeyPolicy: d.uniqueKeyPolicy } : {}),
					...(d.defaultTtl !== undefined ? { defaultTtl: d.defaultTtl } : {}),
					...(d.conflictResolutionPolicy ? { conflictResolutionPolicy: d.conflictResolutionPolicy } : {}),
					...(d.computedProperties?.length ? { computedProperties: d.computedProperties } : {}),
				};
				return {
					foreignKeys: [],
					referencedBy: [],
					indexes,
					constraints,
					triggers: triggers.map(t => ({ name: t.id ?? '', timing: String(t.triggerType ?? ''), events: String(t.triggerOperation ?? ''), definition: String(t.body ?? '') })),
					ddl: `${JSON.stringify(definition, null, 2)}\n\n// Throughput: ${throughput}`,
				};
			},

			async columnCatalog() {
				const catalog: Record<string, Record<string, [string, string, 0 | 1][]>> = {};
				let budget = 100;
				for (const database of await databases())
					for (const name of await containersOf(database).catch(() => [])) {
						if (budget-- <= 0) return catalog;
						(catalog[database] ??= {})[name] = (await fieldsOf(database, name).catch(() => [])).map(f => [f.name, f.type, f.nullable ? 1 : 0]);
					}
				return catalog;
			},

			async close() {
				running?.abort();
				client.dispose();
				agent?.destroy();
			},
		};
		return session;
	},
};
