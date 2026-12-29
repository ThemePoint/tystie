import { DocumentReference, FieldPath, FieldValue, Filter, Firestore, GeoPoint, Timestamp, VectorValue, type CollectionReference, type DocumentData, type DocumentSnapshot, type Query, type QueryDocumentSnapshot } from '@google-cloud/firestore';
import type { CellValue, ColumnInfo, Connection, QueryResult, SchemaInfo, TableChanges, TableDetails, TableShape } from '../../shared/ipc';
import type { DocField, DocItem, DocNode, DocumentsRequest, DocumentsResponse } from '../../shared/documents';
import type { TableFilter } from '../../shared/sqlNames';
import { FIRESTORE_ID, FIRESTORE_PATH, isCollectionPath, isFirestoreRead } from '../../shared/firestoreQuery';
import { parseFilter, parseSort, parseStatement, parseValue, ShellSyntaxError, type Construct, type FilterNode, type Step } from './firestoreShell';
import { MAX_QUERY_ROWS, param, type Driver, type DriverCursor, type DriverSession, type Endpoint, type NativeTables } from './types';

/**
 * Google Cloud Firestore (native mode) through @google-cloud/firestore. The database (`(default)` or
 * the one named) is the one schema, root collections its tables; a subcollection is a table named by
 * its path (`users/alice/orders`), reached through the explorer. The console reads the SDK's chain
 * (see firestoreShell), queries page with cursors (startAfter the last document). Documents keep their
 * types in the document view: Timestamp, GeoPoint, references and bytes are written as constructors.
 */

/** Documents read to guess a collection's fields. */
const SAMPLE = 100;
const DEFAULT_EMULATOR = 'localhost:8080';

/** The key file pasted as the password; never echoed in errors. */
function serviceAccount(text: string | undefined): { client_email: string; private_key: string; project_id?: string } {
	try {
		const key = JSON.parse(text ?? '') as Record<string, unknown>;
		if (key && typeof key.client_email === 'string' && typeof key.private_key === 'string') return key as { client_email: string; private_key: string; project_id?: string };
	} catch {
		// Reported below without the content.
	}
	throw new Error('The service account key must be the JSON key file of a service account (with client_email and private_key)');
}

/** What the service says, without gRPC's status prefix. */
function explain(err: unknown): Error {
	if (err instanceof ShellSyntaxError) return err;
	const e = err as { code?: number; details?: string; message?: string };
	const message = (e.details || e.message || String(err)).replace(/^\d+ [A-Z_]+: /, '');
	if (e.code === 7) return new Error(`Permission denied: ${message}`);
	if (e.code === 16) return new Error('The login was not accepted. Check the service account key or run gcloud auth application-default login');
	if (e.code === 14) return new Error(`Firestore could not be reached: ${message}`);
	if (e.code === 9 && /index/i.test(message)) return new Error(`This query needs a composite index. ${message}`);
	return new Error(message);
}

const quote = (s: string): string => JSON.stringify(s);
const keyOf = (k: string): string => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : quote(k));
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;

/** A value's type as the views name it. */
function typeOf(v: unknown): string {
	if (v === null || v === undefined) return 'null';
	if (v instanceof Timestamp) return 'timestamp';
	if (v instanceof GeoPoint) return 'geopoint';
	if (v instanceof DocumentReference) return 'reference';
	if (v instanceof VectorValue) return 'vector';
	if (Buffer.isBuffer(v) || v instanceof Uint8Array) return 'bytes';
	if (Array.isArray(v)) return 'array';
	if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'double';
	if (typeof v === 'boolean') return 'bool';
	if (typeof v === 'string') return 'string';
	return 'object';
}

/** A scalar in the console's syntax (`Timestamp('…')`, `GeoPoint(48.1, 11.5)`, `Ref('users/alice')`, `Bytes('…')`). */
function scalarSource(v: unknown): string {
	if (v === null || v === undefined) return 'null';
	if (v instanceof Timestamp) return `Timestamp(${quote(v.toDate().toISOString())})`;
	if (v instanceof GeoPoint) return `GeoPoint(${v.latitude}, ${v.longitude})`;
	if (v instanceof DocumentReference) return `Ref(${quote(v.path)})`;
	if (v instanceof VectorValue) return `Vector([${v.toArray().join(', ')}])`;
	if (Buffer.isBuffer(v) || v instanceof Uint8Array) return `Bytes(${quote(Buffer.from(v).toString('base64'))})`;
	if (typeof v === 'number') return Number.isFinite(v) ? String(v) : Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity';
	if (typeof v === 'string') return quote(v);
	return String(v);
}

/** A value in the console's syntax, laid out like JSON. */
function sourceOf(v: unknown, indent: string = ''): string {
	const inner = `${indent}  `;
	if (Array.isArray(v)) return v.length ? `[\n${v.map(x => inner + sourceOf(x, inner)).join(',\n')}\n${indent}]` : '[]';
	if (typeOf(v) === 'object') {
		const entries = Object.entries(v as Record<string, unknown>);
		return entries.length ? `{\n${entries.map(([k, x]) => `${inner}${keyOf(k)}: ${sourceOf(x, inner)}`).join(',\n')}\n${indent}}` : '{}';
	}
	return scalarSource(v);
}

function nodeOf(v: unknown): DocNode {
	if (Array.isArray(v)) return { kind: 'array', items: v.map(nodeOf) };
	if (typeOf(v) === 'object') return { kind: 'object', entries: Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, nodeOf(x)]) };
	const type = typeOf(v);
	const text = v instanceof Timestamp ? v.toDate().toISOString() : v instanceof DocumentReference ? v.path : typeof v === 'string' ? v : scalarSource(v);
	return { kind: 'value', type, text };
}

/** A value as one grid cell: timestamps as ISO text, references as their path, maps and arrays as JSON-like source. */
function cell(v: unknown): CellValue {
	if (v === null || v === undefined) return null;
	if (typeof v === 'string') return v;
	if (v instanceof Timestamp) return v.toDate().toISOString();
	if (v instanceof DocumentReference) return v.path;
	if (Array.isArray(v) || typeOf(v) === 'object') return sourceOf(v).replace(/\n\s*/g, ' ');
	return scalarSource(v);
}

/** The document view's card of a document; its id goes in as `_id` (the view's name for it), not as data. */
function docItem(snap: DocumentSnapshot): DocItem {
	const data = snap.data() ?? {};
	const fields: DocField[] = [{ key: '_id', type: 'string', source: quote(snap.id) }, ...Object.entries(data).map(([key, v]) => ({ key, type: typeOf(v), source: sourceOf(v) }))];
	return {
		id: snap.ref.path,
		idText: snap.id,
		tree: { kind: 'object', entries: Object.entries(data).map(([k, v]) => [k, nodeOf(v)]) },
		source: `{\n${fields.map(f => `  ${keyOf(f.key)}: ${f.source.replace(/\n/g, '\n  ')}`).join(',\n')}\n}`,
		fields,
	};
}

export const firestoreDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const emulator = connection.auth === 'none';
		const key = connection.auth === 'password' ? serviceAccount(endpoint.password) : null;
		const emulatorHost = (param(connection, 'emulatorHost')?.trim() || process.env.FIRESTORE_EMULATOR_HOST?.trim() || DEFAULT_EMULATOR).replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
		const databaseId = param(connection, 'databaseId')?.trim() || '(default)';
		const projectId = connection.database?.trim() || key?.project_id || (emulator ? 'demo-tystie' : undefined);
		const db = new Firestore({
			...(projectId ? { projectId } : {}),
			databaseId,
			...(key ? { credentials: { client_email: key.client_email, private_key: key.private_key } } : {}),
			...(emulator ? { host: emulatorHost, ssl: false } : {}),
			ignoreUndefinedProperties: true,
		});
		const readOnly = !!connection.readOnly;
		const where = emulator ? `the emulator at ${emulatorHost}` : `project ${projectId ?? '(from the Google login)'}`;
		// Proves the endpoint and the login (the emulator answers anything, so this is mostly a reachability check).
		const roots = await Promise.race([db.listCollections(), new Promise<never>((_r, reject) => setTimeout(() => reject(new Error(`Firestore did not answer within 15 seconds (${where})`)), 15_000))]).catch((err: unknown) => {
			void db.terminate();
			throw explain(err);
		});
		void roots;

		let running = false;
		const collectionAt = (path: string): CollectionReference => {
			if (!isCollectionPath(path)) throw new Error(`${path} is a document, not a collection`);
			return db.collection(path);
		};

		/** Values of the console and the views: relaxed JSON plus the Firestore types. */
		const construct: Construct = (name, args, pos) => {
			const str = (i: number = 0): string => {
				if (typeof args[i] !== 'string') throw new ShellSyntaxError(`${name}(…) takes a string (at ${pos})`);
				return args[i] as string;
			};
			const num = (i: number): number => {
				const n = Number(args[i]);
				if (!Number.isFinite(n)) throw new ShellSyntaxError(`${name}(…) takes numbers (at ${pos})`);
				return n;
			};
			switch (name) {
				case 'Timestamp':
				case 'ISODate':
				case 'Date': {
					if (!args.length) return Timestamp.now();
					if (typeof args[0] === 'number') return args.length > 1 ? new Timestamp(num(0), num(1)) : Timestamp.fromMillis(num(0));
					const d = new Date(str());
					if (Number.isNaN(d.getTime())) throw new ShellSyntaxError(`${name}(…) needs a date, e.g. '2024-05-01T10:00:00Z' (at ${pos})`);
					return Timestamp.fromDate(d);
				}
				case 'GeoPoint':
					return new GeoPoint(num(0), num(1));
				case 'Ref':
				case 'DocumentReference': {
					const path = str().replace(/^\/+/, '');
					if (isCollectionPath(path)) throw new ShellSyntaxError(`Ref(…) takes a document path, e.g. 'users/alice' (at ${pos})`);
					return db.doc(path);
				}
				case 'Bytes':
				case 'BinData':
					return Buffer.from(str(name === 'BinData' && args.length > 1 ? 1 : 0), 'base64');
				case 'Vector':
					if (!Array.isArray(args[0])) throw new ShellSyntaxError(`Vector(…) takes a list of numbers (at ${pos})`);
					return FieldValue.vector((args[0] as unknown[]).map(Number));
				case 'serverTimestamp':
					return FieldValue.serverTimestamp();
				case 'increment':
					return FieldValue.increment(num(0));
				case 'arrayUnion':
					return FieldValue.arrayUnion(...args);
				case 'arrayRemove':
					return FieldValue.arrayRemove(...args);
				case 'deleteField':
					return FieldValue.delete();
				case 'documentId':
					return FieldPath.documentId();
				// The document view's field kinds (mongosh names).
				case 'NumberLong':
				case 'NumberInt':
				case 'NumberDecimal':
				case 'Number':
					return Number(args[0]);
				case 'ObjectId':
					return str();
				default:
					throw new ShellSyntaxError(`Unknown value ${name}(…) at ${pos}. Firestore values: Timestamp, GeoPoint, Ref, Bytes, Vector, serverTimestamp, increment, arrayUnion, arrayRemove, deleteField`);
			}
		};
		/** A field of a filter or sort: `__name__` is the document id. */
		const fieldPath = (name: string): string | FieldPath => (name === FIRESTORE_ID || name === '_id' ? FieldPath.documentId() : name);
		const filterOf = (node: FilterNode): Filter => (node.kind === 'cond' ? Filter.where(fieldPath(node.field), node.op, node.value) : node.kind === 'and' ? Filter.and(...node.parts.map(filterOf)) : Filter.or(...node.parts.map(filterOf)));
		/** The data view's filter and sort on a query. */
		function filtered(query: Query, filter: TableFilter): Query {
			const node = filter.where?.trim() ? parseFilter(filter.where, construct) : null;
			let q = node ? query.where(filterOf(node)) : query;
			for (const s of parseSort(filter.orderBy ?? '')) q = q.orderBy(fieldPath(s.field), s.dir);
			return q;
		}

		const fieldCache = new Map<string, { at: number; columns: ColumnInfo[] }>();
		/** `__name__` (the id), then the fields a sample of documents holds, with their type. */
		async function fieldsOf(path: string): Promise<ColumnInfo[]> {
			const hit = fieldCache.get(path);
			if (hit && Date.now() - hit.at < 30_000) return hit.columns;
			const snap = await collectionAt(path)
				.limit(SAMPLE)
				.get()
				.catch((err: unknown) => {
					throw explain(err);
				});
			const types = new Map<string, Set<string>>();
			for (const d of snap.docs) for (const [f, v] of Object.entries(d.data())) if (v !== null) (types.get(f) ?? types.set(f, new Set()).get(f)!).add(columnType(v));
			const columns: ColumnInfo[] = [
				{ name: FIRESTORE_ID, type: 'string', nullable: false, hasDefault: true, generated: false },
				...[...types.keys()]
					.sort((a, b) => a.localeCompare(b))
					.map(f => {
						const seen = [...types.get(f)!];
						return { name: f, type: seen.length === 1 ? seen[0] : 'mixed', nullable: true, hasDefault: false, generated: false };
					}),
			];
			fieldCache.set(path, { at: Date.now(), columns });
			return columns;
		}
		/** Grid column types: `number` and `boolean` as the filter writes them bare (see tableLinks). */
		const columnType = (v: unknown): string => {
			const t = typeOf(v);
			return t === 'int' || t === 'double' ? 'number' : t === 'bool' ? 'boolean' : t === 'object' ? 'map' : t;
		};

		/** Documents as a grid: the id (and the path, for collection groups), the given columns, then the rest. */
		function grid(docs: QueryDocumentSnapshot[], known: string[], withPath: boolean): { columns: string[]; rows: CellValue[][] } {
			const columns = [FIRESTORE_ID, ...(withPath ? [FIRESTORE_PATH] : []), ...known.filter(k => k !== FIRESTORE_ID)];
			const seen = new Set(columns);
			for (const d of docs)
				for (const k of Object.keys(d.data()))
					if (!seen.has(k)) {
						seen.add(k);
						columns.push(k);
					}
			return { columns, rows: docs.map(d => columns.map(c => (c === FIRESTORE_ID ? d.id : c === FIRESTORE_PATH ? d.ref.path : cell(d.get(new FieldPath(c)))))) };
		}

		// ---- the console ----
		type Plan =
			| { kind: 'query'; query: Query; group: boolean; limit?: number; last: boolean; count: boolean }
			| { kind: 'doc'; ref: DocumentReference; action: 'get' | 'collections' | 'write'; run?: () => Promise<unknown> }
			| { kind: 'collections' }
			| { kind: 'write'; run: () => Promise<unknown>; describe: string };

		/** A statement as what it reads or writes; nothing runs yet. */
		function plan(text: string): Plan {
			const steps = parseStatement(text.trim().replace(/;\s*$/, ''), construct);
			const [first, ...rest] = steps;
			const str = (s: Step, i: number = 0): string => {
				if (typeof s.args[i] !== 'string') throw new ShellSyntaxError(`${s.method}(…) takes a path (at ${s.pos})`);
				return (s.args[i] as string).replace(/^\/+|\/+$/g, '');
			};
			const obj = (s: Step, i: number = 0): DocumentData => {
				if (!isPlainObject(s.args[i])) throw new ShellSyntaxError(`${s.method}(…) takes a document, e.g. { name: 'Ada' } (at ${s.pos})`);
				return s.args[i] as DocumentData;
			};
			if (first.method === 'listCollections' && !rest.length) return { kind: 'collections' };
			let ref: DocumentReference | null = null;
			let collection: CollectionReference | null = null;
			let query: Query | null = null;
			let group = false;
			let limit: number | undefined;
			let last = false;
			let count = false;
			if (first.method === 'collection') query = collection = collectionAt(str(first));
			else if (first.method === 'collectionGroup') {
				const id = str(first);
				if (id.includes('/')) throw new ShellSyntaxError(`collectionGroup(…) takes a collection id without slashes, e.g. 'orders' (at ${first.pos})`);
				query = db.collectionGroup(id);
				group = true;
			} else if (first.method === 'doc') {
				const path = str(first);
				if (isCollectionPath(path)) throw new ShellSyntaxError(`doc(…) takes a document path, e.g. 'users/alice' (at ${first.pos})`);
				ref = db.doc(path);
			} else throw new ShellSyntaxError(`Start with db.collection('…'), db.collectionGroup('…') or db.doc('…') (at ${first.pos})`);

			for (const [i, s] of rest.entries()) {
				const lastStep = i === rest.length - 1;
				if (ref) {
					if (s.method === 'collection') {
						query = collection = ref.collection(str(s));
						ref = null;
						continue;
					}
					if (!lastStep && s.method !== 'get') throw new ShellSyntaxError(`${s.method}(…) ends the statement (at ${s.pos})`);
					const target = ref;
					switch (s.method) {
						case 'get':
							if (!lastStep) throw new ShellSyntaxError(`get() ends the statement (at ${s.pos})`);
							return { kind: 'doc', ref: target, action: 'get' };
						case 'listCollections':
							return { kind: 'doc', ref: target, action: 'collections' };
						case 'set': {
							const data = obj(s);
							const options = isPlainObject(s.args[1]) ? (s.args[1] as { merge?: boolean }) : undefined;
							return { kind: 'write', describe: `set ${target.path}`, run: () => (options?.merge ? target.set(data, { merge: true }) : target.set(data)) };
						}
						case 'create': {
							const data = obj(s);
							return { kind: 'write', describe: `create ${target.path}`, run: () => target.create(data) };
						}
						case 'update': {
							const data = obj(s);
							return { kind: 'write', describe: `update ${target.path}`, run: () => target.update(data) };
						}
						case 'delete':
							return { kind: 'write', describe: `delete ${target.path}`, run: () => target.delete() };
						default:
							throw new ShellSyntaxError(`Unknown method ${s.method}(…) on a document (at ${s.pos}). Documents know get, set, create, update, delete, collection and listCollections`);
					}
				}
				const q = query!;
				switch (s.method) {
					case 'doc': {
						if (!collection || q !== collection) throw new ShellSyntaxError(`doc(…) follows collection(…) right away (at ${s.pos})`);
						ref = s.args.length ? collection.doc(str(s)) : collection.doc();
						query = null;
						break;
					}
					case 'add': {
						if (!collection || q !== collection || !lastStep) throw new ShellSyntaxError(`add(…) follows collection(…) and ends the statement (at ${s.pos})`);
						const target = collection;
						const data = obj(s);
						return { kind: 'write', describe: `add to ${target.path}`, run: async () => ({ id: (await target.add(data)).id }) };
					}
					case 'where':
						if (s.args.length === 1 && typeof s.args[0] === 'string') query = q.where(filterOf(parseFilter(s.args[0], construct) ?? fail(s)));
						else if (s.args.length === 3 && typeof s.args[1] === 'string') query = q.where(fieldPath(str(s)), s.args[1] as never, s.args[2]);
						else throw new ShellSyntaxError(`where(…) takes a field, an operator and a value: where('total', '>', 100) (at ${s.pos})`);
						break;
					case 'filter':
						query = q.where(filterOf(parseFilter(str(s), construct) ?? fail(s)));
						break;
					case 'orderBy': {
						const dir = s.args[1] === undefined ? 'asc' : String(s.args[1]).toLowerCase();
						if (dir !== 'asc' && dir !== 'desc') throw new ShellSyntaxError(`orderBy(…) sorts 'asc' or 'desc' (at ${s.pos})`);
						query = q.orderBy(fieldPath(str(s)), dir);
						break;
					}
					case 'sort':
						query = parseSort(str(s)).reduce<Query>((acc, o) => acc.orderBy(fieldPath(o.field), o.dir), q);
						break;
					case 'limit':
					case 'limitToLast': {
						const n = Number(s.args[0]);
						if (!Number.isInteger(n) || n < 1) throw new ShellSyntaxError(`${s.method}(…) takes a positive whole number (at ${s.pos})`);
						limit = n;
						last = s.method === 'limitToLast';
						query = last ? q.limitToLast(n) : q.limit(n);
						break;
					}
					case 'offset':
						query = q.offset(Number(s.args[0]) || 0);
						break;
					case 'startAt':
					case 'startAfter':
					case 'endAt':
					case 'endBefore':
						query = q[s.method](...s.args);
						break;
					case 'select':
						query = q.select(...s.args.map(a => String(a)));
						break;
					case 'count':
						if (!lastStep && rest[i + 1]?.method !== 'get') throw new ShellSyntaxError(`count() ends the statement (at ${s.pos})`);
						count = true;
						break;
					case 'get':
						if (!lastStep) throw new ShellSyntaxError(`get() ends the statement (at ${s.pos})`);
						break;
					case 'listDocuments':
						throw new ShellSyntaxError(`Use db.collection('…').select() to list document ids (at ${s.pos})`);
					default:
						throw new ShellSyntaxError(`Unknown method ${s.method}(…) at ${s.pos}. Queries know where, filter, orderBy, sort, limit, limitToLast, offset, startAt, startAfter, endAt, endBefore, select and count`);
				}
			}
			if (ref) return { kind: 'doc', ref, action: 'get' };
			return { kind: 'query', query: query!, group, limit, last, count };
		}
		const fail = (s: Step): never => {
			throw new ShellSyntaxError(`${s.method}(…) needs a condition, e.g. "total > 100" (at ${s.pos})`);
		};
		const guard = (text: string): void => {
			if (readOnly && !isFirestoreRead(text)) throw new Error('This connection is read-only. Only statements that read are allowed');
		};

		const native: NativeTables = {
			async rows(_schema: string, path: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
				const started = Date.now();
				const known = (await fieldsOf(path)).map(c => c.name);
				try {
					const snap = await filtered(collectionAt(path), filter)
						.offset(Math.max(0, Math.floor(offset)))
						.limit(limit + 1)
						.get();
					const { columns, rows } = grid(snap.docs.slice(0, limit), known, false);
					return { columns, rows, truncated: snap.docs.length > limit, durationMs: Date.now() - started };
				} catch (err) {
					throw explain(err);
				}
			},
			async count(_schema: string, path: string, filter: TableFilter): Promise<number> {
				try {
					return (await filtered(collectionAt(path), filter).count().get()).data().count;
				} catch (err) {
					throw explain(err);
				}
			},
			async preview(_schema: string, path: string, _shape: TableShape, changes: TableChanges): Promise<string[]> {
				return (await operations(path, changes)).map(o => o.describe);
			},
			...(readOnly
				? {}
				: {
						async apply(_schema: string, path: string, _shape: TableShape, changes: TableChanges): Promise<void> {
							const ops = await operations(path, changes);
							// A batch is all-or-nothing (up to 500 writes); longer edits go in several.
							for (let i = 0; i < ops.length; i += 500) {
								const batch = db.batch();
								for (const o of ops.slice(i, i + 500)) o.add(batch);
								await batch.commit().catch((err: unknown) => {
									const code = (err as { code?: number }).code;
									throw code === 5
										? new Error(`A document to change was not found (deleted meanwhile?)${i ? `. The first ${i} changes were saved` : ''}`)
										: code === 6
											? new Error('A document with this id exists already')
											: explain(err);
								});
							}
							fieldCache.delete(path);
						},
					}),
		};

		/** A grid cell as the value to write, typed after its column. */
		function typed(text: CellValue, type: string | undefined, field: string): unknown {
			if (text === null) return null;
			const fail = (): never => {
				throw new Error(`${field}: "${text}" is not a valid ${type}`);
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
				case 'timestamp': {
					const d = new Date(text);
					return Number.isNaN(d.getTime()) ? fail() : Timestamp.fromDate(d);
				}
				case 'reference':
					return isCollectionPath(text.trim()) ? fail() : db.doc(text.trim());
				default:
					// Maps, arrays, GeoPoint(…), Bytes(…): in the console's syntax. Anything else stays text.
					try {
						return parseValue(text, construct);
					} catch {
						if (type && type !== 'mixed' && type !== 'unknown') fail();
						return text;
					}
			}
		}
		async function operations(path: string, changes: TableChanges): Promise<{ describe: string; add: (batch: FirebaseBatch) => void }[]> {
			const types = new Map((await fieldsOf(path)).map(c => [c.name, c.type]));
			const collection = collectionAt(path);
			const idOf = (key: Record<string, CellValue>): string => {
				const id = key?.[FIRESTORE_ID];
				if (!id) throw new Error('A document is not identified by its id');
				return id;
			};
			const data = (values: Record<string, CellValue>): DocumentData => Object.fromEntries(Object.entries(values ?? {}).map(([f, v]) => [f, typed(v, types.get(f), f)]));
			const show = (d: DocumentData): string => sourceOf(d).replace(/\n\s*/g, ' ');
			const out: { describe: string; add: (batch: FirebaseBatch) => void }[] = [];
			for (const d of changes.deletes ?? []) {
				const ref = collection.doc(idOf(d.key));
				out.push({ describe: `db.doc(${quote(ref.path)}).delete()`, add: b => void b.delete(ref, { exists: true }) });
			}
			for (const u of changes.updates ?? []) {
				const values = { ...(u.values ?? {}) };
				if (FIRESTORE_ID in values) throw new Error("A document's id can't be changed. Add a new document instead");
				if (!Object.keys(values).length) continue;
				const ref = collection.doc(idOf(u.key));
				// Field names as they are (a dot in a name is no path here).
				const pairs = Object.entries(data(values));
				out.push({ describe: `db.doc(${quote(ref.path)}).update(${show(Object.fromEntries(pairs))})`, add: b => void b.update(ref, new FieldPath(pairs[0][0]), pairs[0][1], ...pairs.slice(1).flatMap(([f, v]) => [new FieldPath(f), v])) });
			}
			for (const i of changes.inserts ?? []) {
				const values = Object.fromEntries(Object.entries(i.values ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== ''));
				const id = values[FIRESTORE_ID] as string | undefined;
				delete values[FIRESTORE_ID];
				const ref = id ? collection.doc(id) : collection.doc();
				const doc = data(values);
				out.push({ describe: id ? `db.doc(${quote(ref.path)}).create(${show(doc)})` : `db.collection(${quote(path)}).add(${show(doc)})`, add: b => void b.create(ref, doc) });
			}
			return out;
		}
		type FirebaseBatch = ReturnType<Firestore['batch']>;

		/** The document view: pages of documents, replacing, adding and deleting one, and the explorer's levels. */
		async function documents(request: DocumentsRequest): Promise<DocumentsResponse> {
			try {
				if (request.op === 'find') {
					const limit = Math.max(1, Math.min(500, Math.floor(request.limit) || 20));
					const snap = await filtered(collectionAt(request.table), { where: request.where, orderBy: request.orderBy })
						.offset(Math.max(0, Math.floor(request.offset) || 0))
						.limit(limit + 1)
						.get();
					return { docs: snap.docs.slice(0, limit).map(docItem), more: snap.docs.length > limit };
				}
				if (request.op === 'children') {
					const path = request.table.replace(/^\/+|\/+$/g, '');
					const limit = Math.max(1, Math.min(500, Math.floor(request.limit) || 50));
					if (!path) return { documents: [], collections: (await db.listCollections()).map(c => c.id).sort(), more: false };
					if (!isCollectionPath(path)) return { documents: [], collections: (await db.doc(path).listCollections()).map(c => c.id).sort(), more: false };
					// Ids only (select() reads no fields), in id order from `after` on.
					let q = db
						.collection(path)
						.select()
						.orderBy(FieldPath.documentId())
						.limit(limit + 1);
					if (request.after) q = q.startAfter(request.after);
					const snap = await q.get();
					return { documents: snap.docs.slice(0, limit).map(d => d.id), collections: [], more: snap.docs.length > limit };
				}
				if (readOnly) throw new Error('This connection is read-only');
				if (request.op === 'delete') {
					await db.doc(request.id).delete({ exists: true });
					return null;
				}
				const parsed = parseValue(request.source, construct);
				if (!isPlainObject(parsed)) throw new ShellSyntaxError('A document is written in braces, e.g. { name: "Ada" }');
				const { _id, ...data } = parsed as Record<string, unknown>;
				if (request.op === 'insert') {
					if (_id !== undefined && (typeof _id !== 'string' || !_id || _id.includes('/'))) throw new Error('_id is the document id: a text without slashes (leave it out for a generated one)');
					const collection = collectionAt(request.table);
					const ref = _id ? collection.doc(_id as string) : collection.doc();
					await ref.create(data);
					return docItem(await ref.get());
				}
				// Replace: the whole document, only if it still exists (written in a transaction).
				const ref = db.doc(request.id);
				if (_id !== undefined && _id !== ref.id) throw new Error("_id is the document id and can't be changed. Add a new document instead");
				await db.runTransaction(async tx => {
					const current = await tx.get(ref);
					if (!current.exists) throw Object.assign(new Error('The document was not found (deleted meanwhile?)'), { code: 'gone' });
					tx.set(ref, data);
				});
				return docItem(await ref.get());
			} catch (err) {
				const code = (err as { code?: number | string }).code;
				if (code === 5) throw new Error('The document was not found (deleted meanwhile?)');
				if (code === 6) throw new Error('A document with this id exists already');
				throw code === 'gone' ? (err as Error) : explain(err);
			}
		}

		/** Pages of a query with cursors: each read starts after the last document of the one before. */
		function cursorOf(query: Query, group: boolean, limit: number | undefined): DriverCursor {
			let after: QueryDocumentSnapshot | null = null;
			let delivered = 0;
			let done = false;
			let columns: string[] | null = null;
			return {
				async read(n: number) {
					if (done) return { columns: columns ?? [FIRESTORE_ID], numeric: (columns ?? [FIRESTORE_ID]).map(() => false), rows: [] };
					const take = limit === undefined ? n : Math.min(n, limit - delivered);
					let q = query.limit(Math.max(1, take));
					if (after) q = q.startAfter(after);
					const snap = await q.get().catch((err: unknown) => {
						throw explain(err);
					});
					after = snap.docs.at(-1) ?? after;
					delivered += snap.docs.length;
					if (snap.docs.length < take || (limit !== undefined && delivered >= limit)) done = true;
					const out = grid(snap.docs, columns ?? [], group);
					// Later pages keep the first page's columns: fields only later documents hold are not shown.
					columns ??= out.columns;
					const cols = columns;
					const rows = columns === out.columns ? out.rows : snap.docs.map(d => cols.map(c => (c === FIRESTORE_ID ? d.id : c === FIRESTORE_PATH ? d.ref.path : cell(d.get(new FieldPath(c))))));
					return { columns: cols, numeric: cols.map(() => false), rows, notices: [`${snap.docs.length} document reads`] };
				},
				async cancel() {
					done = true;
				},
				async close() {
					done = true;
				},
			};
		}

		const session: DriverSession = {
			serverVersion: emulator ? `Firestore emulator (${emulatorHost})` : `Cloud Firestore · ${projectId ?? 'Google login'}${databaseId === '(default)' ? '' : ` · ${databaseId}`}`,
			native,
			documents,

			async ping() {
				await db.listCollections();
			},

			async listSchemas(): Promise<SchemaInfo[]> {
				const collections = await db.listCollections().catch((err: unknown) => {
					throw explain(err);
				});
				return [{ name: databaseId, tables: collections.map(c => ({ name: c.id, kind: 'table' as const, rowEstimate: 0, sizeBytes: 0 })).sort((a, b) => a.name.localeCompare(b.name)) }];
			},

			async listObjects() {
				return [];
			},

			async query(text: string, maxRows: number = MAX_QUERY_ROWS): Promise<QueryResult> {
				const started = Date.now();
				guard(text);
				running = true;
				try {
					const p = plan(text);
					if (p.kind === 'collections') {
						const list = await db.listCollections();
						return { columns: ['collection'], rows: list.map(c => [c.id]), truncated: false, durationMs: Date.now() - started };
					}
					if (p.kind === 'write') {
						const result = (await p.run()) as { id?: string } | undefined;
						return { columns: [], rows: [], truncated: false, durationMs: Date.now() - started, affected: 1, notices: [`${p.describe}${result?.id ? ` · id ${result.id}` : ''}`] };
					}
					if (p.kind === 'doc') {
						if (p.action === 'collections') {
							const list = await p.ref.listCollections();
							return { columns: ['collection'], rows: list.map(c => [c.id]), truncated: false, durationMs: Date.now() - started };
						}
						const snap = await p.ref.get();
						if (!snap.exists) return { columns: [FIRESTORE_ID], rows: [], truncated: false, durationMs: Date.now() - started, notices: [`${p.ref.path} does not exist`] };
						const { columns, rows } = grid([snap as QueryDocumentSnapshot], [], false);
						return { columns, rows, truncated: false, durationMs: Date.now() - started };
					}
					if (p.count) {
						const n = (await p.query.count().get()).data().count;
						return { columns: ['count'], rows: [[String(n)]], truncated: false, durationMs: Date.now() - started };
					}
					const capped = p.limit === undefined || p.limit > maxRows ? (p.last ? p.query : p.query.limit(maxRows + 1)) : p.query;
					const snap = await capped.get();
					const docs = snap.docs.slice(0, maxRows);
					const { columns, rows } = grid(docs, [], p.group);
					return { columns, rows, truncated: snap.docs.length > maxRows, durationMs: Date.now() - started, notices: [`${snap.docs.length} document reads`] };
				} catch (err) {
					throw explain(err);
				} finally {
					running = false;
				}
			},

			async openCursor(text: string): Promise<DriverCursor | null> {
				if (!isFirestoreRead(text)) return null;
				const p = plan(text);
				// limitToLast reads from the end: no cursor; counts and single documents are one result.
				if (p.kind !== 'query' || p.count || p.last) return null;
				return cursorOf(p.query, p.group, p.limit);
			},

			async cancel() {
				// Firestore calls can not be stopped half way; the result is dropped.
				running = false;
			},

			async tableInfo(_schema: string, path: string) {
				return { kind: 'table' as const, columns: await fieldsOf(path), primaryKey: [FIRESTORE_ID] };
			},

			async diagram(schema: string) {
				const tables = await Promise.all(
					(await db.listCollections()).slice(0, 100).map(async c => ({
						name: c.id,
						kind: 'table' as const,
						columns: (await fieldsOf(c.id).catch(() => [])).map(f => ({ name: f.name, type: f.type, nullable: f.nullable, pk: f.name === FIRESTORE_ID })),
					})),
				);
				void schema;
				return { tables, relations: [] };
			},

			async tableDetails(_schema: string, path: string): Promise<TableDetails> {
				const parent = path.split('/').slice(0, -1).join('/');
				const sub = parent
					? (
							await db
								.doc(parent)
								.listCollections()
								.catch(() => [])
						).map(c => c.id)
					: [];
				return {
					foreignKeys: [],
					referencedBy: [],
					indexes: [{ name: FIRESTORE_ID, columns: [FIRESTORE_ID], unique: true, primary: true, definition: 'document id, unique within the collection' }],
					constraints: [],
					triggers: [],
					ddl: `// ${path}${parent ? ` (a subcollection of ${parent}${sub.length > 1 ? `, beside ${sub.filter(s => s !== path.split('/').pop()).join(', ')}` : ''})` : ''}\n// Single-field indexes are automatic. Composite indexes are managed in the Google Cloud console or with firebase.json (firestore.indexes.json).\ndb.collection(${quote(path)}).limit(20)`,
				};
			},

			async columnCatalog() {
				const catalog: Record<string, Record<string, [string, string, 0 | 1][]>> = { [databaseId]: {} };
				for (const c of (await db.listCollections().catch(() => [])).slice(0, 100)) catalog[databaseId][c.id] = (await fieldsOf(c.id).catch(() => [])).map(f => [f.name, f.type, f.nullable ? 1 : 0]);
				return catalog;
			},

			async close() {
				void running;
				await db.terminate().catch(() => undefined);
			},
		};
		return session;
	},
};
