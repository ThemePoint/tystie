import { Client, HazelcastJsonValue, JsonStringDeserializationPolicy, Predicates, type ClientConfig, type Member, type Predicate } from 'hazelcast-client';
import type { CellValue, ColumnInfo, Connection, QueryResult, SchemaInfo, TableChanges, TableDetails, TableShape } from '../../shared/ipc';
import { CLUSTER_COLUMNS, HAZELCAST_KINDS, isClusterCommand, isHazelcastSchema, parseGridCommand, type GridCommand, type HazelcastSchema } from '../../shared/gridCommands';
import { quoteIdent, type TableFilter } from '../../shared/sqlNames';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, type Driver, type DriverSession, type Endpoint, type NativeTables } from './types';
import { nodeTls, tlsOf } from './tls';

/**
 * Hazelcast 4 and 5 through the official Node client. The explorer's schemas are the kinds of data
 * structure (maps, replicated maps, multimaps, queues, lists, sets, topics, ringbuffers), each listed
 * by its name. Maps are read in pages with a paging predicate, the data view's WHERE is a Hazelcast SQL
 * predicate (`age > 30 and name like 'A%'`). Map entries are `__key` and either the fields of their
 * JSON value or `this`; lists are `index, value`, queues and sets `value`, reliable topics their
 * messages. Keys and values keep the type they were stored with (int, long, string, JSON, …): what was
 * read is written back as read, new values take the type the structure holds. Values the client can
 * not decode (Java serialization, unknown classes) show as `\x…` bytes and are not edited.
 *
 * The console runs Hazelcast SQL (5.x, Jet on, on maps with a mapping) and the structure commands of
 * shared/gridCommands (`IMap("orders").clear()`, `.size()`, `.destroy()`).
 */

const ENGINE = 'hazelcast' as const;
/** Entries read to guess a map's columns. */
const SAMPLE = 50;
/** Entries a sorted read loads at most (paging predicates sort only with a comparator class on the members). */
const SORT_MAX = 20_000;
/** Remembered keys per structure, to write back exactly what was read. */
const KEYS_MAX = 20_000;
const KEY = '__key';
const THIS = 'this';

const SERVICES: Record<string, HazelcastSchema> = {
	'hz:impl:mapService': 'maps',
	'hz:impl:replicatedMapService': 'replicatedmaps',
	'hz:impl:multiMapService': 'multimaps',
	'hz:impl:queueService': 'queues',
	'hz:impl:listService': 'lists',
	'hz:impl:setService': 'sets',
	'hz:impl:topicService': 'topics',
	'hz:impl:reliableTopicService': 'topics',
	'hz:impl:ringbufferService': 'ringbuffers',
};
const ORDER: HazelcastSchema[] = ['maps', 'replicatedmaps', 'multimaps', 'queues', 'lists', 'sets', 'topics', 'ringbuffers'];

/** Type ids of the default serializers, by the name the grid shows. */
const TYPE_IDS: Record<number, string> = { [-11]: 'string', [-10]: 'double', [-9]: 'float', [-8]: 'long', [-7]: 'int', [-6]: 'short', [-3]: 'byte', [-4]: 'boolean', [-5]: 'char', [-130]: 'json', [-21]: 'uuid', [-12]: 'bytes' };
const NUMBER_TYPES = new Set(['double', 'float', 'long', 'int', 'short', 'byte']);
const WRITABLE = new Set([...NUMBER_TYPES, 'string', 'boolean', 'json']);

/** The client's serialized form (HeapData), opaque here. */
interface Data {
	getType(): number;
	toBuffer(): Buffer;
}
/** A key or value as read: its bytes, its type and what the client made of it. */
interface Held {
	data: Data;
	type: string;
	value: unknown;
	/** The client could not decode it (no serializer for its type). */
	raw?: boolean;
}

/** The parts of the client's serialization service used here (not public API). */
interface Serialization {
	toObject(data: Data): unknown;
	toData(value: unknown): Data;
	typeKeyForDefaultNumberType: unknown;
	typeKeyToSerializersMap: Map<unknown, [{ id: number }, unknown]>;
}
interface Proxy {
	deserializeEntryList?(list: [Data, Data][]): unknown[];
	deserializeList?(list: Data[]): unknown[];
	__tystie?: boolean;
}

const typeName = (data: Data | null | undefined): string => {
	const id = data?.getType?.() ?? 0;
	return TYPE_IDS[id] ?? (id === -1 ? 'portable' : id === -2 ? 'identified' : id === -55 ? 'compact' : `type ${id}`);
};

/** A decoded value as a grid cell. */
function cell(value: unknown): CellValue {
	if (value === null || value === undefined) return null;
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
	if (value instanceof HazelcastJsonValue) return value.toString();
	if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `\\x${Buffer.from(value).toString('hex')}`;
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
	if (Array.isArray(value)) return JSON.stringify(value.map(v => (v && typeof v === 'object' ? cell(v) : v)));
	if (typeof value === 'object') {
		// Long, BigDecimal, LocalDate, UUID, generic records: their own text.
		const own = (value as { toString?: () => string }).toString;
		if (own && own !== Object.prototype.toString) return own.call(value);
		return JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
	}
	return String(value);
}

const heldCell = (h: Held | undefined): CellValue => (!h ? null : h.raw ? `\\x${h.data.toBuffer().subarray(8).toString('hex')}` : cell(h.value));

/** A JSON value's fields, or null when it is not a JSON object. */
function jsonFields(h: Held): Record<string, unknown> | null {
	if (h.type !== 'json') return null;
	try {
		const parsed = JSON.parse(String(h.value)) as unknown;
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

const jsonType = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'object' ? 'object' : typeof v);

/** A cell's text as a JSON field value, typed after the column (as couchbase.ts does). */
function fieldValue(text: CellValue, type: string, field: string): unknown {
	if (text === null) return null;
	const fail = (): never => {
		throw new Error(`${field}: "${text}" is not a valid ${type}`);
	};
	const parse = (): unknown => {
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
		case 'object':
		case 'array': {
			const v = parse();
			return (type === 'array' ? Array.isArray(v) : v && typeof v === 'object' && !Array.isArray(v)) ? v : fail();
		}
		default: {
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

/** `"column" desc` from the data view's sort (one column). */
function sortOf(orderBy: string | undefined): { column: string; desc: boolean } | null {
	const m = /^\s*(?:"((?:[^"]|"")+)"|([\w$]+))\s*(asc|desc)?\s*$/i.exec(orderBy ?? '');
	if (!orderBy?.trim()) return null;
	if (!m) throw new Error('Hazelcast entries can be sorted by one column only');
	return { column: (m[1] ?? m[2]).replace(/""/g, '"'), desc: /desc/i.test(m[3] ?? '') };
}

function compareCells(a: CellValue, b: CellValue): number {
	if (a === b) return 0;
	if (a === null) return -1;
	if (b === null) return 1;
	const na = Number(a);
	const nb = Number(b);
	if (a.trim() !== '' && b.trim() !== '' && Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
	return a.localeCompare(b);
}

/** host:port for the client; IPv6 in brackets. */
const address = (host: string, port: number): string => `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;

/** "Object 'x' not found" names a map that exists but has no mapping: say how to make one. */
function explain(err: unknown, suggestion?: (name: string) => Promise<string | null>): Promise<Error> | Error {
	const message = (err as Error)?.message ?? String(err);
	const missing = /Object '([^']+)' not found/.exec(message);
	// 5.3+ says itself which mapping would fit.
	if (missing && suggestion && !/CREATE (OR REPLACE )?(EXTERNAL )?MAPPING/i.test(message))
		return suggestion(missing[1]).then(ddl => new Error(ddl ? `${message.replace(/, did you forget to CREATE MAPPING\?/, '')}. The map exists but SQL needs a mapping first, e.g.:\n${ddl}` : message));
	if (/no suitable deserializer for data with type/i.test(message)) return new Error(`${message}. A column holds Java objects the Node client can't read: select other columns, or CAST them AS VARCHAR.`);
	if (/jet engine is disabled/i.test(message)) return new Error(`${message}. SQL needs the Jet engine on the members (hazelcast.jet.enabled=true, HZ_JET_ENABLED=true in Docker).`);
	return new Error(message);
}

export const hazelcastDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = endpoint.host ?? connection.host ?? 'localhost';
		const port = endpoint.port ?? connection.port ?? 5701;
		const more = (param(connection, 'members') ?? '')
			.split(/[\s,]+/)
			.map(s => s.trim())
			.filter(Boolean);
		const own = tlsOf(endpoint);
		const tls = own && own.mode !== 'disable' ? own : undefined;
		// Through a tunnel the other members' addresses can't be reached: only the one given.
		const unisocket = !!endpoint.tunneled || param(connection, 'routing') === 'one';
		const readOnly = !!connection.readOnly;
		const silent = { log() {}, error() {}, warn() {}, info() {}, debug() {}, trace() {} };
		const config: ClientConfig = {
			clusterName: connection.database?.trim() || 'dev',
			instanceName: `tystie-${connection.id}`,
			clientLabels: ['tystie'],
			network: {
				clusterMembers: [address(host, port), ...(endpoint.tunneled ? [] : more)],
				smartRouting: !unisocket,
				connectionTimeout: CONNECT_TIMEOUT_MS,
				...(tls ? { ssl: { enabled: true, sslOptions: nodeTls(tls, endpoint.servername) } } : {}),
			},
			connectionStrategy: { connectionRetry: { clusterConnectTimeoutMillis: CONNECT_TIMEOUT_MS } },
			// JSON values stay HazelcastJsonValue: their text is shown and written back as JSON.
			serialization: { jsonStringDeserializationPolicy: JsonStringDeserializationPolicy.NO_DESERIALIZATION },
			...(connection.auth === 'password' ? { security: { usernamePassword: { username: connection.user ?? '', password: endpoint.password ?? '' } } } : {}),
			customLogger: silent,
			properties: { 'hazelcast.client.statistics.enabled': false },
		};
		const client = await Client.newHazelcastClient(config);
		const service = (client as unknown as { serializationService: Serialization }).serializationService;

		/** Decodes without throwing: what has no serializer here stays bytes. */
		const hold = (data: Data): Held => {
			try {
				return { data, type: typeName(data), value: service.toObject(data) };
			} catch {
				return { data, type: typeName(data), value: null, raw: true };
			}
		};
		/** Makes a proxy hand out Held keys and values instead of decoded ones (only tystie uses this client). */
		const typed = <T>(proxy: T): T => {
			const p = proxy as unknown as Proxy;
			if (!p.__tystie) {
				p.deserializeEntryList = list => list.map(([k, v]) => [hold(k), hold(v)]);
				p.deserializeList = list => list.map(hold);
				p.__tystie = true;
			}
			return proxy;
		};
		/** A number serialized as the given type (int, long, …): the client's default would be double. */
		const numberData = (n: number, type: string): Data => {
			const id = Number(Object.entries(TYPE_IDS).find(([, t]) => t === type)?.[0]);
			const entry = [...service.typeKeyToSerializersMap.entries()].find(([, [serializer]]) => serializer?.id === id);
			if (!entry) throw new Error(`Values of type ${type} can't be written`);
			const before = service.typeKeyForDefaultNumberType;
			service.typeKeyForDefaultNumberType = entry[0];
			try {
				return service.toData(n);
			} finally {
				service.typeKeyForDefaultNumberType = before;
			}
		};
		/** A cell's text as data of the given type. */
		const toData = (text: CellValue, type: string, what: string): Data | null => {
			if (text === null) return null;
			if (NUMBER_TYPES.has(type)) {
				const n = Number(text);
				const integer = type !== 'double' && type !== 'float';
				if (text.trim() === '' || !Number.isFinite(n) || (integer && !Number.isInteger(n))) throw new Error(`${what}: "${text}" is not a valid ${type}`);
				if (type === 'long' && !Number.isSafeInteger(n)) throw new Error(`${what}: ${text} is too large to write exactly`);
				return numberData(n, type);
			}
			if (type === 'boolean') {
				if (!/^(true|false)$/i.test(text.trim())) throw new Error(`${what}: "${text}" is not a valid boolean`);
				return service.toData(text.trim().toLowerCase() === 'true');
			}
			if (type === 'json') {
				try {
					JSON.parse(text);
				} catch {
					throw new Error(`${what}: not valid JSON`);
				}
				return service.toData(new HazelcastJsonValue(text));
			}
			if (type === 'string') return service.toData(text);
			throw new Error(`${what}: values of type ${type} can't be written here`);
		};

		// ---- what the cluster holds ----

		interface Structure {
			schema: HazelcastSchema;
			name: string;
			/** Reliable topic (messages kept in a ringbuffer). */
			reliable?: boolean;
		}
		async function structures(): Promise<Structure[]> {
			const objects = await client.getDistributedObjects();
			const out: Structure[] = [];
			for (const o of objects) {
				const schema = SERVICES[o.getServiceName()];
				const name = o.getName();
				// Internal ones: the SQL catalog, Jet's maps, the ringbuffers behind reliable topics.
				if (!schema || name.startsWith('__') || name.startsWith('_hz_')) continue;
				out.push({ schema, name, reliable: o.getServiceName() === 'hz:impl:reliableTopicService' });
			}
			return out.sort((a, b) => a.name.localeCompare(b.name));
		}
		const reliableTopics = new Set<string>();

		async function sizeOf(schema: HazelcastSchema, name: string): Promise<number> {
			switch (schema) {
				case 'maps':
					return (await client.getMap(name)).size();
				case 'replicatedmaps':
					return (await client.getReplicatedMap(name)).size();
				case 'multimaps':
					return (await client.getMultiMap(name)).size();
				case 'queues':
					return (await client.getQueue(name)).size();
				case 'lists':
					return (await client.getList(name)).size();
				case 'sets':
					return (await client.getSet(name)).size();
				case 'ringbuffers':
					return Number(await (await client.getRingbuffer(name)).size());
				case 'topics':
					return reliableTopics.has(name) ? Number(await (await client.getRingbuffer(`_hz_rb_${name}`)).size()) : 0;
			}
		}

		// ---- columns ----

		/** Keys read last, by structure and the key's text: written back as these bytes. */
		const keyCache = new Map<string, Map<string, Data>>();
		const remember = (schema: string, name: string, text: CellValue, data: Data): void => {
			if (text === null) return;
			const id = `${schema}\u0000${name}`;
			let keys = keyCache.get(id);
			if (!keys) keyCache.set(id, (keys = new Map()));
			if (keys.size >= KEYS_MAX) keys.clear();
			keys.set(text, data);
		};
		const recall = (schema: string, name: string, text: string): Data | undefined => keyCache.get(`${schema}\u0000${name}`)?.get(text);

		interface MapShape {
			columns: ColumnInfo[];
			/** The value's fields are columns (JSON objects); else one column `this`. */
			json: boolean;
			keyType: string;
			valueType: string;
		}
		const shapes = new Map<string, { at: number; shape: MapShape }>();
		const mostCommon = (types: string[], fallback: string): string => {
			const counts = new Map<string, number>();
			for (const t of types) counts.set(t, (counts.get(t) ?? 0) + 1);
			return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
		};
		const column = (name: string, type: string, key = false): ColumnInfo => ({ name, type, nullable: !key, hasDefault: false, generated: false });

		/** Entries of a map-like structure as [key, value] pairs, decoded with their types. */
		/**
		 * A page of a map's entries. Paging predicates need the members to read the values (for the page
		 * anchors); values of classes the members lack fail there, so a map without a filter is then read
		 * whole (up to SORT_MAX entries) and the page cut here.
		 */
		async function mapPage(name: string, where: string | undefined, size: number, page: number): Promise<[Held, Held][]> {
			const map = typed(await client.getMap(name));
			const paging = Predicates.paging(predicateOf(where), size);
			paging.setPage(page);
			try {
				return (await map.entrySetWithPredicate(paging)) as unknown as [Held, Held][];
			} catch (err) {
				if (where?.trim() || (await map.size()) > SORT_MAX) throw err;
				return ((await map.entrySet()) as unknown as [Held, Held][]).slice(page * size, (page + 1) * size);
			}
		}

		async function mapSample(schema: HazelcastSchema, name: string): Promise<[Held, Held][]> {
			if (schema === 'maps') return mapPage(name, undefined, SAMPLE, 0);
			if (schema === 'replicatedmaps') return ((await typed(await client.getReplicatedMap(name)).entrySet()) as unknown as [Held, Held][]).slice(0, SAMPLE);
			return ((await typed(await client.getMultiMap(name)).entrySet()) as unknown as [Held, Held][]).slice(0, SAMPLE);
		}

		async function mapShape(schema: HazelcastSchema, name: string): Promise<MapShape> {
			const id = `${schema}\u0000${name}`;
			const hit = shapes.get(id);
			if (hit && Date.now() - hit.at < 30_000) return hit.shape;
			const entries = await mapSample(schema, name).catch(() => []);
			const keyType = mostCommon(
				entries.map(([k]) => k.type),
				'string',
			);
			const valueType = mostCommon(
				entries.map(([, v]) => v.type),
				'json',
			);
			const objects = entries.map(([, v]) => jsonFields(v));
			const json = entries.length > 0 && objects.every(o => o !== null);
			const fields = new Map<string, Set<string>>();
			if (json) for (const o of objects) for (const [f, v] of Object.entries(o!)) if (v !== null) (fields.get(f) ?? fields.set(f, new Set()).get(f)!).add(jsonType(v));
			const fieldType = (f: string): string => {
				const seen = [...(fields.get(f) ?? [])];
				return seen.length === 1 ? seen[0] : seen.length ? 'mixed' : 'unknown';
			};
			const columns = [
				column(KEY, keyType, true),
				...(json
					? [...fields.keys()]
							.filter(f => f !== KEY)
							.sort((a, b) => a.localeCompare(b))
							.map(f => column(f, fieldType(f)))
					: [column(THIS, valueType)]),
			];
			const shape: MapShape = { columns, json, keyType, valueType };
			shapes.set(id, { at: Date.now(), shape });
			return shape;
		}

		/** Element type of a queue, list or set, from its first items. */
		const itemTypes = new Map<string, string>();
		const itemType = (schema: string, name: string): string => itemTypes.get(`${schema}\u0000${name}`) ?? 'string';

		async function shapeOf(schema: string, name: string): Promise<Omit<TableShape, 'readOnly'>> {
			if (!isHazelcastSchema(schema)) throw new Error(`Unknown kind of structure: ${schema}`);
			switch (schema) {
				case 'maps':
				case 'replicatedmaps': {
					const shape = await mapShape(schema, name);
					return { kind: 'table', columns: shape.columns, primaryKey: [KEY] };
				}
				case 'multimaps':
					return { kind: 'view', columns: (await mapShape(schema, name)).columns, primaryKey: [] };
				case 'lists':
					await readItems(schema, name, 0, SAMPLE).catch(() => null);
					return { kind: 'table', columns: [column('index', 'int', true), column('value', itemType(schema, name))], primaryKey: ['index'] };
				case 'queues':
				case 'sets':
					await readItems(schema, name, 0, SAMPLE).catch(() => null);
					return { kind: 'table', columns: [column('value', itemType(schema, name), true)], primaryKey: ['value'] };
				case 'topics':
					if (!reliableTopics.has(name)) return { kind: 'view', columns: [column('message', 'unknown')], primaryKey: [] };
					return { kind: 'table', columns: [column('sequence', 'long', true), column('published', 'timestamp'), column('publisher', 'string'), column('message', 'unknown')], primaryKey: ['sequence'] };
				case 'ringbuffers':
					return { kind: 'view', columns: [column('sequence', 'long', true), column('value', 'unknown')], primaryKey: [] };
			}
		}

		// ---- reading ----

		/** A queue's, list's or set's items from `offset`, typed. */
		async function readItems(schema: 'queues' | 'lists' | 'sets', name: string, offset: number, limit: number): Promise<{ items: Held[]; total: number }> {
			const proxy = schema === 'queues' ? await client.getQueue(name) : schema === 'lists' ? await client.getList(name) : await client.getSet(name);
			const all = (await typed(proxy).toArray()) as unknown as Held[];
			const types = all.slice(0, SAMPLE).map(h => h.type);
			if (types.length) itemTypes.set(`${schema}\u0000${name}`, mostCommon(types, 'string'));
			return { items: all.slice(offset, offset + limit), total: all.length };
		}

		const predicateOf = (where: string | undefined): Predicate => (where?.trim() ? Predicates.sql(where.trim()) : Predicates.alwaysTrue());

		/** Map entries as grid rows (key first), remembering their keys. */
		function entryRows(schema: string, name: string, shape: MapShape, entries: [Held, Held][]): CellValue[][] {
			return entries.map(([k, v]) => {
				const key = heldCell(k);
				remember(schema, name, key, k.data);
				if (!shape.json) return [key, heldCell(v)];
				const fields = jsonFields(v) ?? {};
				return [key, ...shape.columns.slice(1).map(c => (c.name in fields ? cell(typeof fields[c.name] === 'object' && fields[c.name] !== null ? JSON.stringify(fields[c.name]) : fields[c.name]) : null))];
			});
		}

		async function mapRows(schema: 'maps' | 'replicatedmaps' | 'multimaps', name: string, filter: TableFilter, limit: number, offset: number): Promise<{ columns: string[]; rows: CellValue[][]; truncated: boolean }> {
			const shape = await mapShape(schema, name);
			const columns = shape.columns.map(c => c.name);
			const sort = sortOf(filter.orderBy);
			if (schema !== 'maps' && filter.where?.trim()) throw new Error('Filters work on maps only; use the console for the others');
			let entries: [Held, Held][];
			let total: number | undefined;
			if (schema === 'maps') {
				const map = typed(await client.getMap(name));
				if (sort) {
					total = filter.where?.trim() ? undefined : await map.size();
					if ((total ?? 0) > SORT_MAX) throw new Error(`Sorting reads the whole map, which has more than ${SORT_MAX.toLocaleString('en')} entries. Filter it first or sort in the console with SQL`);
					entries = (await map.entrySetWithPredicate(predicateOf(filter.where))) as unknown as [Held, Held][];
					if (entries.length > SORT_MAX) throw new Error(`Sorting reads every matching entry, more than ${SORT_MAX.toLocaleString('en')} here. Narrow the filter first`);
				} else {
					// Pages of the same size; a page that starts in between is read from the page before.
					const page = Math.floor(offset / limit);
					const skip = offset - page * limit;
					const read = (n: number): Promise<[Held, Held][]> => mapPage(name, filter.where, limit, n);
					entries = (await read(page)).slice(skip);
					if (skip) entries.push(...(await read(page + 1)).slice(0, skip));
					const rest = filter.where?.trim() ? undefined : await map.size();
					return { columns, rows: entryRows(schema, name, shape, entries), truncated: rest !== undefined ? offset + entries.length < rest : entries.length >= limit };
				}
			} else {
				const proxy = schema === 'replicatedmaps' ? await client.getReplicatedMap(name) : await client.getMultiMap(name);
				entries = (await typed(proxy).entrySet()) as unknown as [Held, Held][];
			}
			let rows = entryRows(schema, name, shape, entries);
			if (sort) {
				const i = columns.indexOf(sort.column);
				if (i < 0) throw new Error(`No column ${sort.column}`);
				rows = rows.sort((a, b) => compareCells(a[i], b[i]) * (sort.desc ? -1 : 1));
			}
			return { columns, rows: rows.slice(offset, offset + limit), truncated: rows.length > offset + limit };
		}

		async function topicRows(name: string, limit: number, offset: number): Promise<{ rows: CellValue[][]; truncated: boolean }> {
			if (!reliableTopics.has(name)) return { rows: [], truncated: false };
			const rb = await client.getRingbuffer<{ publishTime?: { toNumber(): number }; publisherAddress?: { toString(): string }; payload?: Data }>(`_hz_rb_${name}`);
			const head = Number(await rb.headSequence());
			const tail = Number(await rb.tailSequence());
			const from = head + offset;
			if (from > tail) return { rows: [], truncated: false };
			const result = await rb.readMany(from, 0, Math.min(limit, 1000));
			const rows: CellValue[][] = [];
			for (let i = 0; i < result.getReadCount(); i++) {
				const m = result.get(i);
				const time = m?.publishTime ? m.publishTime.toNumber() : NaN;
				rows.push([String(from + i), Number.isFinite(time) ? new Date(time).toISOString() : null, m?.publisherAddress ? String(m.publisherAddress) : null, m?.payload ? heldCell(hold(m.payload)) : null]);
			}
			return { rows, truncated: from + rows.length <= tail };
		}

		async function ringRows(name: string, limit: number, offset: number): Promise<{ rows: CellValue[][]; truncated: boolean }> {
			const rb = await client.getRingbuffer(name);
			const head = Number(await rb.headSequence());
			const tail = Number(await rb.tailSequence());
			const from = head + offset;
			if (from > tail) return { rows: [], truncated: false };
			const result = await rb.readMany(from, 0, Math.min(limit, 1000));
			const rows: CellValue[][] = [];
			for (let i = 0; i < result.getReadCount(); i++) {
				let value: CellValue;
				try {
					value = cell(result.get(i));
				} catch {
					value = null;
				}
				rows.push([String(from + i), value]);
			}
			return { rows, truncated: from + rows.length <= tail };
		}

		async function rows(schema: string, name: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
			const started = Date.now();
			if (!isHazelcastSchema(schema)) throw new Error(`Unknown kind of structure: ${schema}`);
			if (schema !== 'maps' && schema !== 'replicatedmaps' && schema !== 'multimaps' && (filter.where?.trim() || filter.orderBy?.trim())) throw new Error('Filters and sorting work on maps only; use the console for the others');
			const done = (columns: string[], r: { rows: CellValue[][]; truncated: boolean }): QueryResult => ({ columns, rows: r.rows, truncated: r.truncated, durationMs: Date.now() - started });
			switch (schema) {
				case 'maps':
				case 'replicatedmaps':
				case 'multimaps': {
					const r = await mapRows(schema, name, filter, limit, offset);
					return done(r.columns, r);
				}
				case 'lists': {
					const { items, total } = await readItems(schema, name, offset, limit);
					return done(['index', 'value'], { rows: items.map((h, i) => [String(offset + i), heldCell(h)]), truncated: offset + items.length < total });
				}
				case 'queues':
				case 'sets': {
					const { items, total } = await readItems(schema, name, offset, limit);
					return done(['value'], {
						rows: items.map(h => {
							const text = heldCell(h);
							remember(schema, name, text, h.data);
							return [text];
						}),
						truncated: offset + items.length < total,
					});
				}
				case 'topics':
					return done(reliableTopics.has(name) ? ['sequence', 'published', 'publisher', 'message'] : ['message'], await topicRows(name, limit, offset));
				case 'ringbuffers':
					return done(['sequence', 'value'], await ringRows(name, limit, offset));
			}
		}

		async function count(schema: string, name: string, filter: TableFilter): Promise<number> {
			if (!isHazelcastSchema(schema)) throw new Error(`Unknown kind of structure: ${schema}`);
			if (filter.where?.trim()) {
				if (schema !== 'maps') throw new Error('Filters work on maps only');
				return (await (await client.getMap(name)).keySetWithPredicate(Predicates.sql(filter.where.trim()))).length;
			}
			return sizeOf(schema, name);
		}

		// ---- writing ----

		interface Step {
			text: string;
			run: () => Promise<void>;
		}
		const show = (text: CellValue): string => (text === null ? 'null' : JSON.stringify(text));

		/** The key data of a row: as read, else the text in the structure's key type. */
		const keyData = (schema: string, name: string, key: Record<string, CellValue>, column: string, type: string): Data => {
			const text = key?.[column];
			if (text === undefined || text === null) throw new Error('An entry is not identified by its key');
			return recall(schema, name, text) ?? toData(text, type, column)!;
		};

		/** The edits as client calls, in order: deletes, updates, inserts. */
		async function stepsFor(schema: string, name: string, changes: TableChanges): Promise<Step[]> {
			if (!isHazelcastSchema(schema)) throw new Error(`Unknown kind of structure: ${schema}`);
			const deletes = changes.deletes ?? [];
			const updates = (changes.updates ?? []).filter(u => Object.keys(u.values ?? {}).length);
			const inserts = changes.inserts ?? [];
			const kind = HAZELCAST_KINDS[schema];
			const target = `${kind}(${JSON.stringify(name)})`;
			const steps: Step[] = [];
			const refuse = (what: string): never => {
				throw new Error(what);
			};

			if (schema === 'maps' || schema === 'replicatedmaps') {
				const shape = await mapShape(schema, name);
				const types = new Map(shape.columns.map(c => [c.name, c.type]));
				const proxy = schema === 'maps' ? typed(await client.getMap(name)) : typed(await client.getReplicatedMap(name));
				const valueOf = (values: Record<string, CellValue>, base: Record<string, unknown> | null): Data | null => {
					if (!shape.json) {
						if (!WRITABLE.has(shape.valueType)) refuse(`Values of type ${shape.valueType} can't be written here`);
						return toData(values[THIS] ?? null, shape.valueType, THIS);
					}
					const doc: Record<string, unknown> = { ...(base ?? {}) };
					for (const [f, v] of Object.entries(values)) if (f !== KEY) doc[f] = fieldValue(v, types.get(f) ?? 'unknown', f);
					return service.toData(new HazelcastJsonValue(JSON.stringify(doc)));
				};
				const current = async (k: Data): Promise<Held | null> => {
					if (schema === 'maps') {
						const found = (await (proxy as unknown as { getAll(keys: Data[]): Promise<[Held, Held][]> }).getAll([k]))[0];
						return found ? found[1] : null;
					}
					const value = await (proxy as unknown as { get(key: Data): Promise<unknown> }).get(k);
					return value === null || value === undefined ? null : { data: service.toData(value), type: typeName(service.toData(value)), value };
				};
				for (const d of deletes) {
					const k = keyData(schema, name, d.key, KEY, shape.keyType);
					steps.push({
						text: `${target}.remove(${show(d.key[KEY])})`,
						run: async () => {
							const old = await (proxy as unknown as { remove(key: Data): Promise<unknown> }).remove(k);
							if (old === null || old === undefined) throw new Error(`an entry does not exist (any more): ${d.key[KEY]}`);
						},
					});
				}
				for (const u of updates) {
					if (KEY in u.values) refuse("An entry's key can't be changed; add a new entry instead");
					const k = keyData(schema, name, u.key, KEY, shape.keyType);
					steps.push({
						text: `${target}.${schema === 'maps' ? 'replace' : 'put'}(${show(u.key[KEY])}, ${
							shape.json
								? `{…${Object.keys(u.values)
										.map(f => `, ${f}: ${show(u.values[f])}`)
										.join('')} }`
								: show(u.values[THIS] ?? null)
						})`,
						run: async () => {
							const old = await current(k);
							if (!old) throw new Error(`an entry does not exist (any more): ${u.key[KEY]}`);
							if (old.raw || (shape.json && !jsonFields(old))) throw new Error(`the value of ${u.key[KEY]} is no longer what tystie can edit`);
							const next = valueOf(u.values, shape.json ? jsonFields(old) : null);
							if (next === null) throw new Error('A map value can not be null; remove the entry instead');
							if (schema === 'maps') {
								// Only if nobody changed it in between.
								const ok = await (proxy as unknown as { replaceIfSame(key: Data, old: Data, value: Data): Promise<boolean> }).replaceIfSame(k, old.data, next);
								if (!ok) throw new Error(`the entry ${u.key[KEY]} was changed meanwhile; reload and try again`);
							} else await (proxy as unknown as { put(key: Data, value: Data): Promise<unknown> }).put(k, next);
						},
					});
				}
				for (const i of inserts) {
					const text = i.values?.[KEY];
					if (text === undefined || text === null || text === '') refuse(`A new entry needs a key (${KEY})`);
					const k = toData(text!, shape.keyType, KEY)!;
					const value = valueOf(Object.fromEntries(Object.entries(i.values ?? {}).filter(([, v]) => v !== undefined && (!shape.json || v !== null))), null);
					if (value === null) refuse('A map value can not be null');
					steps.push({
						text: `${target}.putIfAbsent(${show(text!)}, ${shape.json ? '{…}' : show(i.values?.[THIS] ?? null)})`,
						run: async () => {
							if (schema === 'maps') {
								const before = await (proxy as unknown as { putIfAbsent(key: Data, value: Data): Promise<unknown> }).putIfAbsent(k, value!);
								if (before !== null && before !== undefined) throw new Error(`an entry with the key ${text} exists already`);
							} else {
								const rm = proxy as unknown as { containsKey(key: Data): Promise<boolean>; put(key: Data, value: Data): Promise<unknown> };
								if (await rm.containsKey(k)) throw new Error(`an entry with the key ${text} exists already`);
								await rm.put(k, value!);
							}
						},
					});
				}
				return steps;
			}

			if (schema === 'lists') {
				const list = typed(await client.getList(name));
				const type = itemType(schema, name);
				if ((updates.length || inserts.length) && !WRITABLE.has(type)) refuse(`Items of type ${type} can't be written here`);
				const indexOf = (key: Record<string, CellValue>): number => {
					const n = Number(key?.index);
					if (!Number.isInteger(n) || n < 0) throw new Error('An item is not identified by its index');
					return n;
				};
				for (const u of updates) {
					const at = indexOf(u.key);
					const value = toData(u.values.value ?? null, type, 'value');
					steps.push({ text: `${target}.set(${at}, ${show(u.values.value ?? null)})`, run: async () => void (await list.set(at, value as never)) });
				}
				// Highest index first, so the others keep theirs.
				for (const at of deletes.map(d => indexOf(d.key)).sort((a, b) => b - a)) steps.push({ text: `${target}.removeAt(${at})`, run: async () => void (await list.removeAt(at)) });
				for (const i of inserts) {
					const value = toData(i.values?.value ?? null, type, 'value');
					steps.push({ text: `${target}.add(${show(i.values?.value ?? null)})`, run: async () => void (await list.add(value as never)) });
				}
				return steps;
			}

			if (schema === 'queues' || schema === 'sets') {
				const proxy = schema === 'queues' ? typed(await client.getQueue(name)) : typed(await client.getSet(name));
				const type = itemType(schema, name);
				if ((updates.length || inserts.length) && !WRITABLE.has(type)) refuse(`Items of type ${type} can't be written here`);
				const remove = (key: Record<string, CellValue>): Step => {
					const item = keyData(schema, name, key, 'value', type);
					return {
						text: `${target}.remove(${show(key.value)})`,
						run: async () => {
							if (!(await proxy.remove(item as never))) throw new Error(`an item does not exist (any more): ${key.value}`);
						},
					};
				};
				const add = (text: CellValue): Step => {
					const item = toData(text, type, 'value');
					if (item === null) refuse('An item can not be null');
					return {
						text: `${target}.${schema === 'queues' ? 'offer' : 'add'}(${show(text)})`,
						run: async () => {
							const ok = schema === 'queues' ? await (proxy as Awaited<ReturnType<typeof client.getQueue>>).offer(item as never) : await (proxy as Awaited<ReturnType<typeof client.getSet>>).add(item as never);
							if (!ok) throw new Error(schema === 'sets' ? `the set holds ${text} already` : 'the queue is full');
						},
					};
				};
				for (const d of deletes) steps.push(remove(d.key));
				if (updates.length && schema === 'queues') refuse("Queue items can't be changed in place; remove the item and offer a new one");
				for (const u of updates) steps.push(remove(u.key), add(u.values.value ?? null));
				for (const i of inserts) steps.push(add(i.values?.value ?? null));
				return steps;
			}

			if (schema === 'topics') {
				if (deletes.length || updates.length) refuse("Topic messages can't be changed or removed, only new ones published");
				if (!reliableTopics.has(name)) refuse('The Node client publishes to reliable topics only');
				const topic = await client.getReliableTopic(name);
				for (const i of inserts) {
					const text = i.values?.message ?? null;
					if (text === null) refuse('A message can not be empty');
					// JSON objects and arrays as JSON, anything else as a string.
					const message = /^\s*[[{]/.test(text!) ? toData(text!, 'json', 'message') : toData(text!, 'string', 'message');
					steps.push({ text: `${target}.publish(${show(text)})`, run: async () => void (await topic.publish(message as never)) });
				}
				return steps;
			}
			refuse(`${kind} entries can't be edited here`);
			return steps;
		}

		const native: NativeTables = {
			rows,
			count,
			async preview(schema: string, name: string, _shape: TableShape, changes: TableChanges): Promise<string[]> {
				return (await stepsFor(schema, name, changes)).map(s => `${s.text};`);
			},
			...(readOnly
				? {}
				: {
						async apply(schema: string, name: string, _shape: TableShape, changes: TableChanges): Promise<void> {
							const steps = await stepsFor(schema, name, changes);
							let done = 0;
							for (const step of steps) {
								try {
									await step.run();
								} catch (err) {
									throw new Error(`${done ? `${done} of ${steps.length} changes were saved; then ` : ''}${(err as Error).message}`);
								}
								done++;
							}
							shapes.delete(`${schema}\u0000${name}`);
						},
					}),
		};

		// ---- console ----

		/** What a map's SQL mapping would be, from its sampled entries (for the hint and the DDL). */
		async function suggestedMapping(name: string): Promise<string | null> {
			const exists = (await structures()).some(s => s.schema === 'maps' && s.name === name);
			if (!exists) return null;
			const shape = await mapShape('maps', name);
			const SQL_TYPES: Record<string, string> = { int: 'INT', long: 'BIGINT', short: 'SMALLINT', byte: 'TINYINT', double: 'DOUBLE', float: 'REAL', boolean: 'BOOLEAN', string: 'VARCHAR', number: 'DOUBLE', json: 'JSON' };
			const FORMATS: Record<string, string> = { int: 'int', long: 'bigint', short: 'smallint', byte: 'tinyint', double: 'double', float: 'real', boolean: 'boolean', string: 'varchar', json: 'json' };
			const keyFormat = FORMATS[shape.keyType];
			if (!keyFormat) return null;
			const q = (n: string): string => quoteIdent(ENGINE, n);
			if (shape.json) {
				// Nested objects and arrays come back as Java objects the Node client can't read: left out.
				const fields = shape.columns
					.slice(1)
					.filter(c => c.type !== 'object' && c.type !== 'array')
					.map(c => `  ${q(c.name)} ${SQL_TYPES[c.type] ?? 'VARCHAR'}`);
				return `CREATE MAPPING ${q(name)} (\n  ${q(KEY)} ${SQL_TYPES[shape.keyType] ?? 'VARCHAR'}${fields.length ? `,\n${fields.join(',\n')}` : ''}\n)\nTYPE IMap\nOPTIONS ('keyFormat' = '${keyFormat}', 'valueFormat' = 'json-flat');`;
			}
			const valueFormat = FORMATS[shape.valueType];
			return valueFormat ? `CREATE MAPPING ${q(name)}\nTYPE IMap\nOPTIONS ('keyFormat' = '${keyFormat}', 'valueFormat' = '${valueFormat}');` : null;
		}

		async function runCommand(command: GridCommand, started: number): Promise<QueryResult> {
			const schema = (Object.entries(HAZELCAST_KINDS).find(([, k]) => k === command.kind)?.[0] ?? '') as HazelcastSchema;
			if (!schema) throw new Error(`${command.kind}(…) is an Apache Ignite command`);
			const exists = (await structures()).find(s => s.schema === schema && s.name === command.name);
			if (!exists) throw new Error(`There is no ${command.kind} named ${command.name}`);
			if (exists.reliable) reliableTopics.add(command.name);
			if (schema === 'topics' && !exists.reliable && command.op !== 'size') throw new Error('Classic topics can not be destroyed through the Node client');
			if (command.op === 'size') return { columns: ['size'], rows: [[String(await sizeOf(schema, command.name))]], truncated: false, durationMs: Date.now() - started };
			if (readOnly) throw new Error('This connection is read-only');
			const before = await sizeOf(schema, command.name).catch(() => undefined);
			const proxy =
				schema === 'maps'
					? await client.getMap(command.name)
					: schema === 'replicatedmaps'
						? await client.getReplicatedMap(command.name)
						: schema === 'multimaps'
							? await client.getMultiMap(command.name)
							: schema === 'queues'
								? await client.getQueue(command.name)
								: schema === 'lists'
									? await client.getList(command.name)
									: schema === 'sets'
										? await client.getSet(command.name)
										: schema === 'ringbuffers'
											? await client.getRingbuffer(command.name)
											: await client.getReliableTopic(command.name);
			if (command.op === 'clear') {
				if (!('clear' in proxy)) throw new Error(`${command.kind} can't be cleared, only destroyed`);
				await (proxy as { clear(): Promise<void> }).clear();
			} else {
				await proxy.destroy();
				if (schema === 'topics')
					await client
						.getRingbuffer(`_hz_rb_${command.name}`)
						.then(rb => rb.destroy())
						.catch(() => undefined);
			}
			shapes.delete(`${schema}\u0000${command.name}`);
			return { columns: [], rows: [], truncated: false, affected: before, durationMs: Date.now() - started };
		}

		let running: { close(): Promise<void> } | undefined;

		const session: DriverSession = {
			serverVersion: (() => {
				// Members carry their version (MemberImpl), the public type leaves it out.
				const v = (client.getCluster().getMembers()[0] as (Member & { version?: { major: number; minor: number; patch: number } }) | undefined)?.version;
				return v ? `Hazelcast ${v.major}.${v.minor}.${v.patch}` : 'Hazelcast';
			})(),
			native,

			async ping() {
				if (!client.getLifecycleService().isRunning()) throw new Error('The client is not connected');
				// A round trip that creates nothing on the cluster.
				await client.getDistributedObjects();
			},

			async listSchemas(): Promise<SchemaInfo[]> {
				const list = await structures();
				for (const s of list) if (s.reliable) reliableTopics.add(s.name);
				const sizes = await Promise.all(list.map(s => sizeOf(s.schema, s.name).catch(() => 0)));
				const bySchema = new Map<HazelcastSchema, SchemaInfo>([['maps', { name: 'maps', tables: [] }]]);
				list.forEach((s, i) => {
					const info = bySchema.get(s.schema) ?? bySchema.set(s.schema, { name: s.schema, tables: [] }).get(s.schema)!;
					const view = s.schema === 'multimaps' || s.schema === 'ringbuffers' || (s.schema === 'topics' && !s.reliable);
					info.tables.push({ name: s.name, kind: view ? 'view' : 'table', rowEstimate: sizes[i], sizeBytes: 0, ...(s.schema === 'topics' ? { note: s.reliable ? 'reliable' : 'classic' } : {}) });
				});
				return ORDER.filter(k => bySchema.has(k)).map(k => bySchema.get(k)!);
			},

			async listObjects() {
				return [];
			},

			async query(sql: string, maxRows: number = MAX_QUERY_ROWS): Promise<QueryResult> {
				const started = Date.now();
				const command = parseGridCommand(sql);
				if (command) return runCommand(command, started);
				if (isClusterCommand(sql)) {
					// Members as the client sees them; the protocol has no memory figures (Management Center has).
					type Versioned = Member & { version?: { major: number; minor: number; patch: number } };
					const rows = (client.getCluster().getMembers() as Versioned[]).map((m): CellValue[] => [
						m.uuid.toString(),
						`${m.address.host}:${m.address.port}`,
						m.version ? `${m.version.major}.${m.version.minor}.${m.version.patch}` : null,
						m.liteMember ? 'lite' : 'data',
						null,
						null,
						null,
						null,
					]);
					return { columns: [...CLUSTER_COLUMNS], rows, truncated: false, durationMs: Date.now() - started };
				}
				const statement = sql.trim().replace(/;\s*$/, '');
				const result = await client
					.getSql()
					.execute(statement, [], { returnRawResult: true, cursorBufferSize: Math.min(Math.max(maxRows + 1, 16), 4096) })
					.catch(async (err: unknown) => {
						throw await explain(err, suggestedMapping);
					});
				if (!result.isRowSet()) {
					const affected = Number(result.updateCount);
					return { columns: [], rows: [], truncated: false, affected: affected >= 0 ? affected : undefined, durationMs: Date.now() - started };
				}
				running = result;
				try {
					const columns = (result.rowMetadata?.getColumns() ?? []).map(c => c.name);
					const out: CellValue[][] = [];
					let truncated = false;
					for await (const row of result) {
						if (out.length >= maxRows) {
							truncated = true;
							break;
						}
						const r = row as { getObject(i: number): unknown };
						out.push(columns.map((_c, i) => cell(r.getObject(i))));
					}
					if (truncated) await result.close().catch(() => undefined);
					return { columns, rows: out, truncated, durationMs: Date.now() - started };
				} catch (err) {
					throw await explain(err);
				} finally {
					running = undefined;
				}
			},

			async cancel() {
				await running?.close().catch(() => undefined);
			},

			tableInfo: shapeOf,

			async diagram(schema: string) {
				const tables = (await session.listSchemas()).find(s => s.name === schema)?.tables ?? [];
				return {
					tables: await Promise.all(
						tables.map(async t => {
							const shape = await shapeOf(schema, t.name);
							return { name: t.name, kind: t.kind, columns: shape.columns.map(c => ({ name: c.name, type: c.type, nullable: c.nullable, pk: shape.primaryKey.includes(c.name) })) };
						}),
					),
					relations: [],
				};
			},

			async tableDetails(schema: string, name: string): Promise<TableDetails> {
				const empty: TableDetails = { foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: '' };
				if (schema !== 'maps') return { ...empty, ddl: `-- ${isHazelcastSchema(schema) ? HAZELCAST_KINDS[schema] : schema} ${JSON.stringify(name)}: created on first use, no SQL definition.` };
				// The mapping if there is one (5.3+: GET_DDL), else what one could look like.
				let ddl = '';
				try {
					const result = await client.getSql().execute('SELECT GET_DDL(?, ?)', ['relation', name], { returnRawResult: true });
					for await (const row of result) ddl = String((row as { getObject(i: number): unknown }).getObject(0) ?? '');
				} catch {
					ddl = '';
				}
				if (ddl) return { ...empty, ddl: `${ddl};` };
				const suggestion = await suggestedMapping(name).catch(() => null);
				return { ...empty, ddl: suggestion ? `-- No SQL mapping yet. One that fits the entries:\n${suggestion}` : '-- No SQL mapping.' };
			},

			async columnCatalog() {
				const catalog: Record<string, Record<string, [string, string, 0 | 1][]>> = { maps: {} };
				let budget = 100;
				for (const s of await structures()) {
					if (s.schema !== 'maps' || budget-- <= 0) continue;
					catalog.maps[s.name] = (await mapShape('maps', s.name).catch(() => null))?.columns.map(c => [c.name, c.type, c.nullable ? 1 : 0]) ?? [];
				}
				return catalog;
			},

			async close() {
				await client.shutdown();
			},
		};
		return session;
	},
};
