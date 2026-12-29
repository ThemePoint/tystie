import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { BSON, Decimal128, Long, MongoClient, ObjectId, type ClientSession, type Db, type Document, type Filter, type MongoClientOptions } from 'mongodb';
import { legacyTlsParams } from '../../shared/connectionSecurity';
import { tlsOf, type LoadedTls } from './tls';
import type { ActivitySession, CellValue, ColumnInfo, Connection, ObjectGroup, QueryResult, SchemaInfo, TableChanges, TableDetails, TableIndex, TableShape } from '../../shared/ipc';
import type { TableFilter } from '../../shared/sqlNames';
import type { DocItem, DocNode, DocumentsRequest, DocumentsResponse } from '../../shared/documents';
import { mongoCollection } from '../../shared/mongoNames';
import { parseDocument, parseFilter, parseShell, parseValue, ShellSyntaxError, type ShellCommand } from './mongoShell';
import { mongoAdmin } from './mongoAdmin';
import { listUsersAndRoles, mongoDefinition } from './mongoUsers';
import { mongoFeatures } from '../../shared/mongoAdmin';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, toNumber, type BulkValue, type Driver, type DriverSession, type Endpoint, type NativeTables } from './types';

/**
 * MongoDB and Amazon DocumentDB. Databases are schemas, collections tables; a collection's columns are
 * the top-level fields of a sample of its documents, `_id` its key. The console speaks mongosh (see
 * mongoShell.ts), the data view takes filters and sorts as documents (`{ status: 'paid' }`).
 */

/** Databases MongoDB keeps for itself; listed only when nothing else is there. */
const SYSTEM_DATABASES = new Set(['admin', 'local', 'config']);
/** Documents read to guess a collection's columns. */
const SAMPLE_SIZE = 100;
/** Autocomplete: collections sampled at most, and documents per collection. */
const CATALOG_COLLECTIONS = 300;
const CATALOG_SAMPLE = 20;
/** Collection stats asked for at once when listing schemas. */
const STATS_CONCURRENCY = 8;

const { EJSON } = BSON;

/** The BSON type of a value, as shown in the column header. */
function typeOf(value: unknown): string {
	if (value === null || value === undefined) return 'null';
	if (value instanceof ObjectId) return 'objectId';
	if (value instanceof Date) return 'date';
	if (Array.isArray(value)) return 'array';
	if (typeof value === 'string') return 'string';
	if (typeof value === 'boolean') return 'bool';
	if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'double';
	const bsontype = (value as { _bsontype?: string })._bsontype;
	if (bsontype) return { Long: 'long', Int32: 'int', Double: 'double', Decimal128: 'decimal', Binary: 'binData', UUID: 'uuid', Timestamp: 'timestamp', BSONRegExp: 'regex' }[bsontype] ?? bsontype.toLowerCase();
	return 'object';
}

/** One value as a grid cell: plain text for scalars, relaxed Extended JSON for documents and arrays. */
function toCell(value: unknown): CellValue {
	if (value === null || value === undefined) return null;
	if (value instanceof ObjectId) return value.toHexString();
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	const type = typeOf(value);
	if (type === 'long' || type === 'int' || type === 'double' || type === 'decimal') return String(value);
	if (type === 'uuid') return (value as { toHexString(dashes: boolean): string }).toHexString(true);
	return EJSON.stringify(value, { relaxed: true });
}

/** A typed cell back into a BSON value, following the column's type (edits). */
function fromCell(text: CellValue, type: string | undefined): unknown {
	if (text === null) return null;
	const trimmed = text.trim();
	switch (type) {
		case 'objectId':
			return ObjectId.isValid(trimmed) && trimmed.length === 24 ? new ObjectId(trimmed) : text;
		case 'int':
		case 'double': {
			const n = Number(trimmed);
			if (trimmed === '' || !Number.isFinite(n)) throw new Error(`"${text}" is not a number`);
			return n;
		}
		case 'long':
			return Long.fromString(trimmed);
		case 'decimal':
			return Decimal128.fromString(trimmed);
		case 'bool':
			if (!/^(true|false)$/i.test(trimmed)) throw new Error(`"${text}" is not true or false`);
			return trimmed.toLowerCase() === 'true';
		case 'date': {
			const d = new Date(trimmed);
			if (Number.isNaN(d.getTime())) throw new Error(`"${text}" is not a date`);
			return d;
		}
		case 'object':
		case 'array':
			return parseStructured(trimmed);
		case 'string':
			return text;
		default:
			// Mixed or unknown: documents and arrays are parsed, anything else stays text.
			return /^[[{]/.test(trimmed) ? parseStructured(trimmed) : text;
	}
}

function parseStructured(text: string): unknown {
	try {
		return EJSON.parse(text, { relaxed: true });
	} catch {
		// Shell syntax ({ a: 1 }, ObjectId('…')) is accepted as well.
		return parseValue(text);
	}
}

/** An `_id` from a cell: ObjectId when it looks like one, a number for numeric keys, text otherwise. */
function keyValue(text: CellValue, type: string | undefined): unknown {
	if (text === null) throw new Error('A document is not identified by its _id');
	if (type && type !== 'mixed') return fromCell(text, type);
	if (/^[0-9a-f]{24}$/i.test(text)) return new ObjectId(text);
	return /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : text;
}

/** An imported value (main/dataImport) as BSON: numbers, booleans, dates and JSON become their own types. */
function importValue(column: string, value: BulkValue): unknown {
	if (value === null) return null;
	const { kind, text } = value;
	switch (kind) {
		case 'integer':
			return Number.isSafeInteger(Number(text)) ? Number(text) : Long.fromString(text);
		case 'decimal':
			// More digits than a double keeps: Decimal128, so nothing is rounded away.
			return text.replace(/^-|\.|e.*$/gi, '').replace(/^0+/, '').length > 15 ? Decimal128.fromString(text) : Number(text);
		case 'boolean':
			return text === 'true' || text === '1';
		case 'date':
			return new Date(`${text}T00:00:00Z`);
		case 'datetime':
			return new Date(`${text.replace(' ', 'T')}${/[+-]\d{2}:\d{2}$/.test(text) ? '' : 'Z'}`);
		case 'json':
			return JSON.parse(text) as unknown;
		default:
			return column === '_id' && /^[0-9a-f]{24}$/i.test(text) ? new ObjectId(text) : text;
	}
}
const importDocs = (columns: string[], rows: (BulkValue | undefined)[][]): Document[] =>
	rows.map(r => {
		const doc: Document = {};
		columns.forEach((c, i) => {
			const v = r[i];
			if (v !== undefined) doc[c] = importValue(c, v);
		});
		return doc;
	});

/** Writes a value in shell syntax (previews). */
function shell(value: unknown): string {
	if (value === null || value === undefined) return 'null';
	if (value instanceof ObjectId) return `ObjectId('${value.toHexString()}')`;
	if (value instanceof Date) return `ISODate('${value.toISOString()}')`;
	if (typeof value === 'string') return JSON.stringify(value);
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	if (Array.isArray(value)) return `[${value.map(shell).join(', ')}]`;
	const type = typeOf(value);
	if (type === 'long') return `NumberLong('${String(value)}')`;
	if (type === 'decimal') return `NumberDecimal('${String(value)}')`;
	if (type !== 'object') return EJSON.stringify(value, { relaxed: true });
	const entries = Object.entries(value as Record<string, unknown>).map(([k, v]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${shell(v)}`);
	return entries.length ? `{ ${entries.join(', ')} }` : '{}';
}

/** A value as a typed tree for the document view. */
function docNode(value: unknown): DocNode {
	if (Array.isArray(value)) return { kind: 'array', items: value.map(docNode) };
	if (typeOf(value) === 'object') return { kind: 'object', entries: Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, docNode(v)]) };
	return { kind: 'value', type: typeOf(value), text: toCell(value) ?? 'null' };
}

/** A value in mongosh syntax, formatted over lines (the document editor); short arrays of scalars stay on one line. */
function shellPretty(value: unknown, indent: string = ''): string {
	const inner = `${indent}  `;
	if (Array.isArray(value)) {
		if (!value.length) return '[]';
		const flat = value.every(v => typeOf(v) !== 'object' && !Array.isArray(v));
		const oneLine = `[${value.map(shell).join(', ')}]`;
		if (flat && oneLine.length <= 80) return oneLine;
		return `[\n${value.map(v => inner + shellPretty(v, inner)).join(',\n')}\n${indent}]`;
	}
	if (typeOf(value) !== 'object') return shell(value);
	const entries = Object.entries(value as Record<string, unknown>);
	if (!entries.length) return '{}';
	const key = (k: string): string => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
	return `{\n${entries.map(([k, v]) => `${inner}${key(k)}: ${shellPretty(v, inner)}`).join(',\n')}\n${indent}}`;
}

function docItem(doc: Document): DocItem {
	return {
		id: EJSON.stringify({ _id: doc._id }, { relaxed: false }),
		idText: shell(doc._id),
		tree: docNode(doc),
		source: shellPretty(doc),
		fields: Object.entries(doc).map(([key, value]) => ({ key, type: typeOf(value), source: shellPretty(value) })),
	};
}

/** Documents as a grid: `_id` first, then fields in the order they first appear. */
function documentsResult(docs: Document[], started: number, maxRows: number, truncated: boolean = false): QueryResult {
	const columns: string[] = [];
	const seen = new Set<string>();
	for (const doc of docs.slice(0, maxRows))
		for (const key of Object.keys(doc))
			if (!seen.has(key)) {
				seen.add(key);
				if (key === '_id') columns.unshift(key);
				else columns.push(key);
			}
	return {
		columns,
		rows: docs.slice(0, maxRows).map(d => columns.map(c => toCell(d[c]))),
		truncated: truncated || docs.length > maxRows,
		durationMs: Date.now() - started,
	};
}

/** A single value or result object as a one-row grid. */
function valueResult(value: unknown, started: number, affected?: number): QueryResult {
	if (value && typeof value === 'object' && !Array.isArray(value) && typeOf(value) === 'object') return { ...documentsResult([value as Document], started, 1), affected };
	if (Array.isArray(value)) {
		if (value.every(v => v && typeOf(v) === 'object')) return documentsResult(value as Document[], started, MAX_QUERY_ROWS);
		return { columns: ['value'], rows: value.map(v => [toCell(v)]), truncated: false, durationMs: Date.now() - started, affected };
	}
	return { columns: ['result'], rows: [[toCell(value)]], truncated: false, durationMs: Date.now() - started, affected };
}

/** `{ total: -1 }`, or what the grid's column headers produce: `"total" desc, "name"`. */
function parseSort(orderBy: string | undefined): Document | undefined {
	const text = orderBy?.trim();
	if (!text) return undefined;
	if (text.startsWith('{')) return parseDocument(text, 'Sort');
	const sort: Document = {};
	for (const part of text.split(',')) {
		const m = /^\s*(?:"((?:[^"]|"")+)"|`([^`]+)`|([^\s]+))\s*(asc|desc)?\s*$/i.exec(part);
		if (!m) throw new ShellSyntaxError(`Sort: can't read "${part.trim()}"`);
		sort[(m[1] ?? m[2] ?? m[3]).replace(/""/g, '"')] = m[4]?.toLowerCase() === 'desc' ? -1 : 1;
	}
	return sort;
}

/** Collection methods that write; refused on read-only connections. */
const WRITE_METHODS = new Set([
	'insertOne',
	'insertMany',
	'insert',
	'updateOne',
	'updateMany',
	'update',
	'replaceOne',
	'deleteOne',
	'deleteMany',
	'remove',
	'findOneAndUpdate',
	'findOneAndReplace',
	'findOneAndDelete',
	'bulkWrite',
	'createIndex',
	'createIndexes',
	'dropIndex',
	'dropIndexes',
	'drop',
	'renameCollection',
]);
/** Commands read-only connections may still run through db.runCommand(). */
const READ_COMMANDS = new Set([
	'ping',
	'hello',
	'ismaster',
	'buildinfo',
	'serverstatus',
	'dbstats',
	'collstats',
	'listcollections',
	'listindexes',
	'listdatabases',
	'find',
	'count',
	'distinct',
	'aggregate',
	'explain',
	'connectionstatus',
	'usersinfo',
	'rolesinfo',
	'currentop',
	'hostinfo',
	'getparameter',
	'getcmdlineopts',
	'replsetgetstatus',
	'validate',
	'datasize',
]);

const writesInPipeline = (pipeline: unknown): boolean => Array.isArray(pipeline) && pipeline.some(stage => stage && typeof stage === 'object' && ('$out' in stage || '$merge' in stage));

/** The connection's own SSL/TLS settings as MongoDB client options. */
function mongoTls(tls: LoadedTls, servername: string | undefined): MongoClientOptions {
	if (tls.mode === 'disable') return { tls: false };
	return {
		tls: true,
		...(tls.mode === 'require' ? { tlsAllowInvalidCertificates: true } : {}),
		...(tls.mode === 'verify-ca' ? { tlsAllowInvalidHostnames: true } : {}),
		...(tls.ca ? { ca: tls.ca } : {}),
		...(tls.cert ? { cert: tls.cert } : {}),
		...(tls.key ? { key: tls.key } : {}),
		...(tls.passphrase ? { passphrase: tls.passphrase } : {}),
		...(servername && !net.isIP(servername) ? { servername } : {}),
	};
}

export const mongodbDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const documentdb = connection.engine === 'documentdb';
		const host = endpoint.host ?? connection.host ?? 'localhost';
		const port = endpoint.port ?? connection.port ?? 27017;
		const srv = /^(1|true|yes)$/i.test(param(connection, 'srv') ?? '');
		const own = tlsOf(endpoint);
		// Own SSL/TLS settings replace the TLS options of the URL.
		const skipped = new Set(['srv', 'authsource', ...(own ? legacyTlsParams(connection.engine).map(k => k.toLowerCase()) : [])]);
		// Every other parameter is a connection string option (replicaSet, directConnection, tls, readPreference, …).
		const options = new URLSearchParams(Object.entries(connection.params ?? {}).filter(([k]) => !skipped.has(k.toLowerCase())));
		const hostPart = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
		const url = `${srv ? 'mongodb+srv' : 'mongodb'}://${srv ? hostPart : `${hostPart}:${port}`}/${options.size ? `?${options}` : ''}`;
		const user = endpoint.user ?? connection.user;
		const login = connection.auth !== 'none' && user;
		const client = new MongoClient(url, {
			appName: 'tystie',
			serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS,
			connectTimeoutMS: CONNECT_TIMEOUT_MS,
			...(login ? { auth: { username: user, password: endpoint.password ?? '' }, authSource: param(connection, 'authSource') || 'admin' } : {}),
			...(own ? mongoTls(own, endpoint.servername) : documentdb ? { tls: true } : {}),
			// Through a tunnel only the one server is reachable: the members a replica set names are not.
			...(endpoint.tunneled && !srv && param(connection, 'directConnection') === undefined && !param(connection, 'replicaSet') ? { directConnection: true } : {}),
			// DocumentDB does not support retryable writes.
			...(documentdb ? { retryWrites: false } : {}),
		});
		await client.connect();
		const admin = client.db('admin');
		const build = await admin.command({ buildInfo: 1 }).catch(() => ({ version: '' }) as Document);
		const hello = await admin.command({ hello: 1 }).catch(() => ({}) as Document);
		const replicaSet = typeof hello.setName === 'string' || hello.msg === 'isdbgrid';
		let current = connection.database || 'test';
		const readOnly = !!connection.readOnly;

		/** Tags console commands, so cancel() can find and kill them. */
		let runningTag: string | null = null;

		const listDatabaseNames = async (): Promise<string[]> => {
			try {
				const { databases } = await admin.command({ listDatabases: 1, nameOnly: true, authorizedDatabases: true });
				const names = (databases as { name: string }[]).map(d => d.name);
				const user = names.filter(n => !SYSTEM_DATABASES.has(n));
				const list = user.length ? user : names;
				return connection.database && !list.includes(connection.database) ? [connection.database, ...list] : list;
			} catch {
				// Users without listDatabases see the database they named.
				return [connection.database || 'test'];
			}
		};

		const collectionsOf = async (db: Db): Promise<{ name: string; type: string; options: Document }[]> =>
			(await db.listCollections({}, { nameOnly: false, authorizedCollections: true }).toArray())
				.map(c => ({ name: c.name, type: c.type ?? 'collection', options: ('options' in c ? c.options : {}) ?? {} }))
				.filter(c => !c.name.startsWith('system.'));

		const stats = async (db: Db, name: string): Promise<{ rows: number; size: number }> => {
			try {
				const [s] = await db
					.collection(name)
					.aggregate([{ $collStats: { storageStats: {} } }])
					.toArray();
				return { rows: toNumber(s?.storageStats?.count), size: toNumber(s?.storageStats?.size) };
			} catch {
				return {
					rows: await db
						.collection(name)
						.estimatedDocumentCount()
						.catch(() => 0),
					size: 0,
				};
			}
		};

		const sample = (schema: string, table: string): Promise<Document[]> => client.db(schema).collection(table).find({}).limit(SAMPLE_SIZE).toArray();

		const shapeOf = async (schema: string, table: string): Promise<Omit<TableShape, 'readOnly'>> => {
			const db = client.db(schema);
			const [info] = await db.listCollections({ name: table }, { nameOnly: false }).toArray();
			const view = info?.type === 'view';
			const types = new Map<string, Set<string>>();
			for (const doc of await sample(schema, table))
				for (const [key, value] of Object.entries(doc)) {
					if (!types.has(key)) types.set(key, new Set());
					if (value !== null && value !== undefined) types.get(key)?.add(typeOf(value));
				}
			if (!view && !types.has('_id')) types.set('_id', new Set(['objectId']));
			const names = [...types.keys()].sort((a, b) => (a === '_id' ? -1 : b === '_id' ? 1 : 0));
			const columns: ColumnInfo[] = names.map(name => {
				const seen = [...(types.get(name) ?? [])];
				// Whole and fractional numbers in one field are still numbers.
				const type = seen.length === 1 ? seen[0] : seen.length === 2 && seen.includes('int') && seen.includes('double') ? 'double' : seen.length === 0 ? 'null' : 'mixed';
				return { name, type, nullable: name !== '_id', hasDefault: name === '_id', generated: false };
			});
			return { kind: view ? 'view' : 'table', columns, primaryKey: view ? [] : ['_id'] };
		};

		const indexesOf = async (schema: string, table: string): Promise<TableIndex[]> =>
			(await client.db(schema).collection(table).listIndexes().toArray()).map(ix => {
				const { key, name, ...rest } = ix as Document;
				delete rest.v;
				return { name: String(name), columns: Object.keys(key as Document), unique: !!ix.unique || name === '_id_', primary: name === '_id_', definition: `${shell(key)}${Object.keys(rest).length ? ` ${shell(rest)}` : ''}` };
			});

		const typesFor = (shape: TableShape): Map<string, string> => new Map(shape.columns.map(c => [c.name, c.type]));

		/** The edits as operations (shared by preview and apply). */
		function operations(shape: TableShape, changes: TableChanges): { op: 'delete' | 'update' | 'insert'; filter?: Document; doc: Document }[] {
			const types = typesFor(shape);
			const fieldName = (name: string): string => {
				if (!name || name.startsWith('$') || name.includes('\0')) throw new Error(`Invalid field name ${name}`);
				return name;
			};
			const byId = (key: Record<string, CellValue>): Document => ({ _id: keyValue(key?._id ?? null, types.get('_id')) });
			const values = (v: Record<string, CellValue>): Document => Object.fromEntries(Object.entries(v ?? {}).map(([k, text]) => [fieldName(k), fromCell(text, types.get(k))]));
			const { updates = [], inserts = [], deletes = [] } = changes;
			return [
				...deletes.map(d => ({ op: 'delete' as const, filter: byId(d.key), doc: {} })),
				...updates
					.map(u => {
						if ('_id' in (u.values ?? {})) throw new Error("_id can't be changed; add a new document instead");
						return { op: 'update' as const, filter: byId(u.key), doc: values(u.values) };
					})
					.filter(u => Object.keys(u.doc).length > 0),
				...inserts.map(i => {
					const doc = values(i.values);
					// An empty _id gets a fresh ObjectId from the server.
					if (doc._id === null || doc._id === '') delete doc._id;
					return { op: 'insert' as const, doc };
				}),
			];
		}

		/** The document view: pages of documents, and replacing, adding and deleting one. */
		async function documents(request: DocumentsRequest): Promise<DocumentsResponse> {
			const collection = client.db(request.schema).collection(request.table);
			const idOf = (id: string): unknown => (EJSON.parse(id, { relaxed: false }) as { _id: unknown })._id;
			if (request.op === 'find') {
				const sort = parseSort(request.orderBy);
				const limit = Math.max(1, Math.min(500, Math.floor(request.limit) || 20));
				const cursor = collection
					.find(parseFilter(request.where ?? '') as Filter<Document>)
					.skip(Math.max(0, Math.floor(request.offset) || 0))
					.limit(limit + 1);
				if (sort) cursor.sort(sort);
				const docs = await cursor.toArray();
				return { docs: docs.slice(0, limit).map(docItem), more: docs.length > limit };
			}
			// The explorer's levels below a collection are Firestore's only.
			if (request.op === 'children') return null;
			if (readOnly) throw new Error('This connection is read-only');
			if (request.op === 'delete') {
				const r = await collection.deleteOne({ _id: idOf(request.id) } as Filter<Document>);
				if (r.deletedCount !== 1) throw new Error('The document was not found (deleted meanwhile?)');
				return null;
			}
			// Types the editor shows as Extended JSON (Binary, UUID, Timestamp, RegExp) are read back as such.
			const doc = EJSON.parse(EJSON.stringify(parseDocument(request.source, 'Document'), { relaxed: false }), { relaxed: false }) as Document;
			if (request.op === 'insert') {
				const r = await collection.insertOne(doc);
				const saved = await collection.findOne({ _id: r.insertedId });
				return saved ? docItem(saved) : null;
			}
			// Replace: the _id names the document and can't change.
			const _id = idOf(request.id);
			if ('_id' in doc && EJSON.stringify({ _id: doc._id }, { relaxed: false }) !== request.id) throw new Error("_id can't be changed; add a new document instead");
			const r = await collection.replaceOne({ _id } as Filter<Document>, { ...doc, _id } as Document);
			if (r.matchedCount !== 1) throw new Error('The document was not found (deleted meanwhile?)');
			const saved = await collection.findOne({ _id } as Filter<Document>);
			return saved ? docItem(saved) : null;
		}

		const native: NativeTables = {
			async rows(schema: string, table: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
				const started = Date.now();
				const sort = parseSort(filter.orderBy);
				const cursor = client
					.db(schema)
					.collection(table)
					.find(parseFilter(filter.where ?? '') as Filter<Document>)
					.skip(offset)
					.limit(limit + 1);
				if (sort) cursor.sort(sort);
				return documentsResult(await cursor.toArray(), started, limit);
			},
			async count(schema: string, table: string, filter: TableFilter): Promise<number> {
				const where = parseFilter(filter.where ?? '');
				const collection = client.db(schema).collection(table);
				return Object.keys(where).length ? collection.countDocuments(where) : collection.estimatedDocumentCount();
			},
			preview(schema: string, table: string, shape: TableShape, changes: TableChanges): string[] {
				const target = mongoCollection(table, schema === connection.database ? undefined : schema);
				return operations(shape, changes).map(o =>
					o.op === 'delete' ? `${target}.deleteOne(${shell(o.filter)})` : o.op === 'update' ? `${target}.updateOne(${shell(o.filter)}, { $set: ${shell(o.doc)} })` : `${target}.insertOne(${shell(o.doc)})`,
				);
			},
			...(readOnly
				? {}
				: {
						async apply(schema: string, table: string, shape: TableShape, changes: TableChanges): Promise<void> {
							const ops = operations(shape, changes);
							const collection = client.db(schema).collection(table);
							const run = async (session?: ClientSession): Promise<void> => {
								for (const o of ops) {
									if (o.op === 'delete') {
										const r = await collection.deleteOne(o.filter ?? {}, { session });
										if (r.deletedCount !== 1) throw new Error('A document to delete was not found (changed meanwhile?)');
									} else if (o.op === 'update') {
										const r = await collection.updateOne(o.filter ?? {}, { $set: o.doc }, { session });
										if (r.matchedCount !== 1) throw new Error('A document to change was not found (changed meanwhile?)');
									} else await collection.insertOne(o.doc, { session });
								}
							};
							// Transactions need a replica set; a standalone server saves the edits one by one.
							if (!replicaSet || documentdb) return run();
							const session = client.startSession();
							try {
								await session.withTransaction(() => run(session));
							} finally {
								await session.endSession();
							}
						},
					}),
		};

		function refuseWrite(what: string): void {
			if (readOnly) throw new Error(`This connection is read-only; ${what} is not allowed`);
		}

		async function runCollection(cmd: Extract<ShellCommand, { kind: 'collection' }>, maxRows: number, comment: string): Promise<QueryResult> {
			const started = Date.now();
			const collection = client.db(cmd.database ?? current).collection(cmd.collection);
			const [a, b, c] = cmd.args as [Document | undefined, Document | undefined, Document | undefined];
			const chain = new Map(cmd.chain.map(x => [x.method, x.args]));
			if (WRITE_METHODS.has(cmd.method) || (cmd.method === 'aggregate' && writesInPipeline(a))) refuseWrite(`${cmd.method}()`);
			const explain = chain.has('explain');
			switch (cmd.method) {
				case 'find': {
					const cursor = collection.find(a ?? {}, { comment, ...(b ? { projection: b } : {}) });
					for (const { method, args } of cmd.chain) {
						const [x] = args as [never];
						if (method === 'sort') cursor.sort(x);
						else if (method === 'limit') cursor.limit(Number(x));
						else if (method === 'skip') cursor.skip(Number(x));
						else if (method === 'projection' || method === 'project') cursor.project(x);
						else if (method === 'hint') cursor.hint(x);
						else if (method === 'collation') cursor.collation(x);
						else if (method === 'maxTimeMS') cursor.maxTimeMS(Number(x));
						else if (method === 'count' || method === 'itcount' || method === 'size') return valueResult(await collection.countDocuments(a ?? {}, { comment }), started);
						else if (!['toArray', 'pretty', 'explain', 'batchSize'].includes(method)) throw new ShellSyntaxError(`Unknown cursor method ${method}()`);
					}
					if (explain) return valueResult(await cursor.explain(), started);
					const limit = chain.has('limit') ? Math.min(Number(chain.get('limit')?.[0]) || maxRows, maxRows) : maxRows;
					const docs = await cursor.limit(limit + 1).toArray();
					return documentsResult(docs, started, limit, docs.length > limit && !chain.has('limit'));
				}
				case 'findOne': {
					const doc = await collection.findOne(a ?? {}, { comment, ...(b ? { projection: b } : {}) });
					return documentsResult(doc ? [doc] : [], started, 1);
				}
				case 'aggregate': {
					const pipeline = Array.isArray(a) ? (a as Document[]) : (cmd.args as Document[]);
					const cursor = collection.aggregate(pipeline, { comment, ...(Array.isArray(a) && b ? b : {}) });
					if (explain) return valueResult(await cursor.explain(), started);
					const docs: Document[] = [];
					for await (const doc of cursor) {
						docs.push(doc);
						if (docs.length > maxRows) break;
					}
					await cursor.close();
					return documentsResult(docs, started, maxRows);
				}
				case 'countDocuments':
				case 'count':
					return valueResult(await collection.countDocuments(a ?? {}, { comment }), started);
				case 'estimatedDocumentCount':
					return valueResult(await collection.estimatedDocumentCount(), started);
				case 'distinct':
					return valueResult(await collection.distinct(String(a), (b as Filter<Document>) ?? {}, { comment }), started);
				case 'getIndexes':
				case 'indexes':
					return documentsResult(await collection.listIndexes().toArray(), started, maxRows);
				case 'stats':
					return valueResult(await client.db(cmd.database ?? current).command({ collStats: cmd.collection }), started);
				case 'insertOne': {
					const r = await collection.insertOne(a ?? {}, { comment });
					return valueResult({ acknowledged: r.acknowledged, insertedId: r.insertedId }, started, 1);
				}
				case 'insertMany':
				case 'insert': {
					const docs = Array.isArray(a) ? (a as Document[]) : [a ?? {}];
					const r = await collection.insertMany(docs, { comment });
					return valueResult({ acknowledged: r.acknowledged, insertedCount: r.insertedCount }, started, r.insertedCount);
				}
				case 'updateOne':
				case 'updateMany':
				case 'replaceOne': {
					const r = cmd.method === 'replaceOne' ? await collection.replaceOne(a ?? {}, b ?? {}, { comment, ...c }) : await collection[cmd.method](a ?? {}, (b ?? {}) as Document, { comment, ...c });
					return valueResult({ acknowledged: r.acknowledged, matchedCount: r.matchedCount, modifiedCount: r.modifiedCount, upsertedId: r.upsertedId }, started, r.modifiedCount + r.upsertedCount);
				}
				case 'deleteOne':
				case 'deleteMany': {
					const r = await collection[cmd.method](a ?? {}, { comment });
					return valueResult({ acknowledged: r.acknowledged, deletedCount: r.deletedCount }, started, r.deletedCount);
				}
				case 'findOneAndUpdate':
					return valueResult(await collection.findOneAndUpdate(a ?? {}, b ?? {}, { comment, ...c }), started, 1);
				case 'findOneAndReplace':
					return valueResult(await collection.findOneAndReplace(a ?? {}, b ?? {}, { comment, ...c }), started, 1);
				case 'findOneAndDelete':
					return valueResult(await collection.findOneAndDelete(a ?? {}, { comment, ...b }), started, 1);
				case 'createIndex':
					return valueResult(await collection.createIndex(a ?? {}, b ?? {}), started);
				case 'dropIndex':
					return valueResult(await collection.dropIndex(a as unknown as string), started);
				case 'drop':
					return valueResult(await collection.drop(), started);
				case 'renameCollection':
					await collection.rename(String(a));
					return valueResult({ ok: 1 }, started);
				default:
					throw new ShellSyntaxError(`Unknown or unsupported method ${cmd.method}()`);
			}
		}

		async function runDb(cmd: Extract<ShellCommand, { kind: 'db' }>): Promise<QueryResult> {
			const started = Date.now();
			const db = client.db(cmd.database ?? current);
			const [a, b] = cmd.args as [Document | string | undefined, Document | undefined];
			switch (cmd.method) {
				case 'runCommand':
				case 'adminCommand': {
					const command = typeof a === 'string' ? { [a]: 1 } : (a ?? {});
					const name = Object.keys(command)[0]?.toLowerCase() ?? '';
					if (!READ_COMMANDS.has(name) || writesInPipeline((command as Document).pipeline)) refuseWrite(`the ${name} command`);
					return valueResult(await (cmd.method === 'adminCommand' ? admin : db).command(command), started);
				}
				case 'getName':
					return valueResult(current, started);
				case 'getCollectionNames':
					return valueResult(
						(await collectionsOf(db)).map(c => c.name),
						started,
					);
				case 'getCollectionInfos':
					return documentsResult(await db.listCollections((a as Document) ?? {}).toArray(), started, MAX_QUERY_ROWS);
				case 'stats':
					return valueResult(await db.command({ dbStats: 1 }), started);
				case 'serverStatus':
					return valueResult(await admin.command({ serverStatus: 1 }), started);
				case 'version':
					return valueResult(String(build.version), started);
				case 'createCollection':
					refuseWrite('createCollection()');
					await db.createCollection(String(a), b);
					return valueResult({ ok: 1 }, started);
				case 'createView':
					refuseWrite('createView()');
					await db.createCollection(String(a), { viewOn: String(b), pipeline: cmd.args[2] as Document[] });
					return valueResult({ ok: 1 }, started);
				case 'dropDatabase':
					refuseWrite('dropDatabase()');
					return valueResult(await db.dropDatabase(), started);
				default:
					throw new ShellSyntaxError(`Unknown or unsupported method db.${cmd.method}()`);
			}
		}

		const session: DriverSession = {
			serverVersion: `${documentdb ? 'Amazon DocumentDB' : 'MongoDB'} ${String(build.version ?? '')}`.trim(),
			native,
			// Data import: insertMany in batches (see main/dataImport).
			...(readOnly
				? {}
				: {
						bulk: {
							async insert(schema: string, table: string, columns: string[], rows: (BulkValue | undefined)[][]): Promise<number> {
								if (!rows.length) return 0;
								try {
									return (await client.db(schema).collection(table).insertMany(importDocs(columns, rows), { ordered: true })).insertedCount;
								} catch (err) {
									// Ordered: the documents before the refused one are saved; the import goes on after them.
									const written = (err as { insertedCount?: unknown }).insertedCount;
									throw Object.assign(new Error((err as Error).message), { written: typeof written === 'number' ? written : 0 });
								}
							},
							async clear(schema: string, table: string): Promise<void> {
								await client.db(schema).collection(table).deleteMany({});
							},
							preview: (schema: string, table: string, columns: string[], rows: (BulkValue | undefined)[][]): string =>
								`${mongoCollection(table, schema === connection.database ? undefined : schema)}.insertMany([\n${importDocs(columns, rows)
									.map(d => `  ${shell(d)}`)
									.join(',\n')}\n])`,
						},
					}),
			/** Collections, indexes and validators (see mongoAdmin). */
			mongoAdmin: mongoAdmin(client, mongoFeatures(String(build.version ?? ''), documentdb), connection.database || undefined, readOnly, shell),

			async ping() {
				await admin.command({ ping: 1 });
			},

			async listSchemas(): Promise<SchemaInfo[]> {
				const names = await listDatabaseNames();
				return Promise.all(
					names.map(async name => {
						const db = client.db(name);
						const collections = await collectionsOf(db).catch(() => []);
						const tables = [];
						// A few stats at a time: databases with hundreds of collections exist.
						for (let i = 0; i < collections.length; i += STATS_CONCURRENCY) {
							const batch = collections.slice(i, i + STATS_CONCURRENCY);
							const counted = await Promise.all(batch.map(async c => ({ c, s: c.type === 'view' ? { rows: 0, size: 0 } : await stats(db, c.name) })));
							for (const { c, s } of counted) tables.push({ name: c.name, kind: c.type === 'view' ? ('view' as const) : ('table' as const), rowEstimate: s.rows, sizeBytes: s.size });
						}
						tables.sort((x, y) => x.name.localeCompare(y.name));
						return { name, tables };
					}),
				);
			},

			listObjects: (): Promise<ObjectGroup[]> => listUsersAndRoles(client, connection.database ?? ''),
			objectDefinition: (kind, name) => mongoDefinition(client, kind, name, connection.database ?? ''),

			async query(source: string, maxRows: number = MAX_QUERY_ROWS): Promise<QueryResult> {
				const started = Date.now();
				const cmd = parseShell(source);
				if (cmd.kind === 'use') {
					current = cmd.database;
					return valueResult(`switched to db ${current}`, started);
				}
				if (cmd.kind === 'show') {
					if (cmd.what === 'dbs' || cmd.what === 'databases') {
						const { databases } = await admin.command({ listDatabases: 1, authorizedDatabases: true });
						return documentsResult(databases as Document[], started, maxRows);
					}
					if (cmd.what === 'collections' || cmd.what === 'tables')
						return documentsResult(
							(await collectionsOf(client.db(current))).map(c => ({ name: c.name, type: c.type })),
							started,
							maxRows,
						);
					if (cmd.what === 'users') return documentsResult((await client.db(current).command({ usersInfo: 1 })).users as Document[], started, maxRows);
					if (cmd.what === 'roles') return documentsResult((await client.db(current).command({ rolesInfo: 1 })).roles as Document[], started, maxRows);
					throw new ShellSyntaxError(`Unknown: show ${cmd.what}`);
				}
				const tag = `tystie:${randomUUID()}`;
				runningTag = tag;
				try {
					return cmd.kind === 'db' ? await runDb(cmd) : await runCollection(cmd, maxRows, tag);
				} finally {
					if (runningTag === tag) runningTag = null;
				}
			},

			async cancel() {
				const tag = runningTag;
				if (!tag) return;
				const ops = await admin.aggregate([{ $currentOp: { allUsers: false, idleConnections: false } }, { $match: { $or: [{ 'command.comment': tag }, { 'cursor.originatingCommand.comment': tag }] } }]).toArray();
				for (const op of ops) await admin.command({ killOp: 1, op: op.opid }).catch(() => undefined);
			},

			async tableInfo(schema: string, table: string) {
				return shapeOf(schema, table);
			},

			async diagram() {
				return { tables: [], relations: [] };
			},

			documents,

			async tableDetails(schema: string, table: string): Promise<TableDetails> {
				const [info] = await client.db(schema).listCollections({ name: table }, { nameOnly: false }).toArray();
				const options = (info && 'options' in info ? info.options : {}) ?? {};
				const indexes = info?.type === 'view' ? [] : await indexesOf(schema, table);
				const target = `db.getCollection(${JSON.stringify(table)})`;
				const ddl = [
					`db.createCollection(${JSON.stringify(table)}${Object.keys(options).length ? `, ${shell(options)}` : ''});`,
					...indexes.filter(ix => !ix.primary).map(ix => `${target}.createIndex(${ix.definition?.replace(/ \{/, ', {') ?? '{}'});`),
				].join('\n');
				return {
					foreignKeys: [],
					referencedBy: [],
					indexes,
					constraints: options.validator ? [{ name: 'validator', type: 'check', definition: shell(options.validator) }] : [],
					triggers: [],
					ddl,
				};
			},

			/** Field names for autocomplete, from a few documents per collection (nested fields one level deep, dotted). */
			async columnCatalog() {
				const catalog: Record<string, Record<string, [string, string, 0 | 1][]>> = {};
				let budget = CATALOG_COLLECTIONS;
				for (const name of await listDatabaseNames()) {
					const db = client.db(name);
					for (const c of await collectionsOf(db).catch(() => [])) {
						if (budget-- <= 0) return catalog;
						const fields = new Map<string, string>();
						const docs = await db
							.collection(c.name)
							.find({})
							.limit(CATALOG_SAMPLE)
							.toArray()
							.catch(() => []);
						for (const doc of docs)
							for (const [key, value] of Object.entries(doc)) {
								if (!fields.has(key)) fields.set(key, typeOf(value));
								if (typeOf(value) === 'object') for (const [sub, v] of Object.entries(value as Document)) if (!fields.has(`${key}.${sub}`)) fields.set(`${key}.${sub}`, typeOf(v));
							}
						(catalog[name] ??= {})[c.name] = [...fields].map(([field, type]) => [field, type, 1]);
					}
				}
				return catalog;
			},

			activity: {
				async sessions(): Promise<ActivitySession[]> {
					const ops = await admin.aggregate([{ $currentOp: { allUsers: true, idleConnections: false, idleSessions: false } }]).toArray();
					return ops
						.filter(op => op.opid !== undefined)
						.map(op => ({
							id: String(op.opid),
							user: String((op.effectiveUsers as Document[] | undefined)?.[0]?.user ?? ''),
							client: String(op.client ?? op.client_s ?? ''),
							database: String(op.ns ?? '').split('.')[0],
							application: String(op.appName ?? ''),
							state: op.active ? 'active' : 'idle',
							wait: op.waitingForLock ? 'lock' : '',
							startedAt: op.currentOpTime ? new Date(String(op.currentOpTime)).toISOString() : null,
							durationMs: op.microsecs_running !== undefined ? Math.round(toNumber(op.microsecs_running) / 1000) : null,
							query: op.command ? EJSON.stringify(op.command, { relaxed: true }).slice(0, 20_000) : String(op.desc ?? ''),
							blockedBy: [],
						}));
				},
				async stop(id: string) {
					await admin.command({ killOp: 1, op: /^\d+$/.test(id) ? Number(id) : id });
				},
			},

			async close() {
				await client.close();
			},
		};
		return session;
	},
};
