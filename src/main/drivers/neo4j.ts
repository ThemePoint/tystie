import neo4j, { type Driver as BoltDriver, type Config, type QueryResult as BoltResult, type Session, type ServerInfo } from 'neo4j-driver';
import type { ActivitySession, CellValue, ColumnInfo, Connection, ObjectDefinition, ObjectGroup, ObjectInfo, ObjectKind, QueryResult, SchemaInfo, TableChanges, TableDetails, TableIndex, TableInfo, TableShape } from '../../shared/ipc';
import type { TableFilter } from '../../shared/sqlNames';
import type { BoundStatement } from '../../shared/sqlParams';
import { cypherName, cypherString, isCypherRead } from '../../shared/cypher';
import { GRAPH_NODES_MAX, type GraphNode, type GraphRelationship, type GraphResult } from '../../shared/graph';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, toCell, type Driver, type DriverSession, type Endpoint, type NativeTables } from './types';
import { tlsOf, verifies } from './tls';

/**
 * Neo4j (and Memgraph, which speaks Bolt and Cypher) through the official driver. Databases are schemas,
 * node labels are tables and relationship types (named `[TYPE]`) views; property keys, indexes and
 * constraints sit in each database's folders. Results keep their nodes and relationships for the graph
 * view. Reads run in READ sessions, and read-only connections refuse anything else before it is sent.
 */

/** Relationship types are listed as views named `[TYPE]`, so they can't be mistaken for a label. */
export const relationshipTable = (type: string): string => `[${type}]`;
export const relationshipType = (table: string): string | null => (/^\[.+\]$/s.test(table) ? table.slice(1, -1) : null);

/** Labels and types counted at most per database (one count query each, from the count store). */
const COUNTED_MAX = 300;
/** Nodes sampled for a label's columns. */
const SAMPLE = 200;

// ---- values ----

type Plain = null | boolean | number | string | Plain[] | { [key: string]: Plain };

/** A driver value as JSON: integers as numbers while exact, temporal values as ISO text, points as maps. */
function plain(value: unknown, graph?: GraphCollector): Plain {
	if (value === null || value === undefined) return null;
	if (neo4j.isInt(value)) return value.inSafeRange() ? value.toNumber() : value.toString();
	if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
	if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return value;
	if (neo4j.isNode(value)) {
		const node = nodeOf(value);
		graph?.node(node);
		return { _id: node.id, _labels: node.labels, ...(node.properties as Record<string, Plain>) };
	}
	if (neo4j.isRelationship(value)) {
		const rel = relationshipOf(value);
		graph?.relationship(rel);
		return { _id: rel.id, _type: rel.type, _start: rel.start, _end: rel.end, ...(rel.properties as Record<string, Plain>) };
	}
	if (neo4j.isPath(value)) {
		const nodes = [plain(value.start, graph)];
		const relationships: Plain[] = [];
		for (const segment of value.segments) {
			relationships.push(plain(segment.relationship, graph));
			nodes.push(plain(segment.end, graph));
		}
		return { _path: true, nodes, relationships };
	}
	if (neo4j.isPoint(value)) {
		const p = value as unknown as { srid: unknown; x: number; y: number; z?: number };
		return { srid: plain(p.srid), x: p.x, y: p.y, ...(p.z !== undefined ? { z: p.z } : {}) };
	}
	if (neo4j.isDate(value) || neo4j.isDateTime(value) || neo4j.isLocalDateTime(value) || neo4j.isTime(value) || neo4j.isLocalTime(value) || neo4j.isDuration(value)) return String(value);
	if (value instanceof Date) return value.toISOString();
	if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString('hex')}`;
	if (Array.isArray(value)) return value.map(v => plain(v, graph));
	if (typeof value === 'object') {
		// Vectors, UUIDs and other driver objects with their own text form.
		if (value.constructor && value.constructor !== Object) return String(value);
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v, graph)]));
	}
	return String(value);
}

interface BoltNode {
	identity: unknown;
	elementId?: string;
	labels: string[];
	properties: Record<string, unknown>;
}
interface BoltRelationship {
	identity: unknown;
	elementId?: string;
	start: unknown;
	end: unknown;
	startNodeElementId?: string;
	endNodeElementId?: string;
	type: string;
	properties: Record<string, unknown>;
}
const idText = (elementId: string | undefined, identity: unknown): string => elementId ?? String(identity);
const props = (properties: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, plain(v)]));
const nodeOf = (n: unknown): GraphNode => {
	const node = n as BoltNode;
	return { id: idText(node.elementId, node.identity), labels: [...node.labels], properties: props(node.properties) };
};
const relationshipOf = (r: unknown): GraphRelationship => {
	const rel = r as BoltRelationship;
	return { id: idText(rel.elementId, rel.identity), type: rel.type, start: idText(rel.startNodeElementId, rel.start), end: idText(rel.endNodeElementId, rel.end), properties: props(rel.properties) };
};

/** The nodes and relationships of a result, each once. */
class GraphCollector {
	nodes: Map<string, GraphNode> = new Map();
	relationships: Map<string, GraphRelationship> = new Map();
	truncated: boolean = false;
	node(n: GraphNode): void {
		if (this.nodes.has(n.id)) return;
		if (this.nodes.size >= GRAPH_NODES_MAX) this.truncated = true;
		else this.nodes.set(n.id, n);
	}
	relationship(r: GraphRelationship): void {
		this.relationships.set(r.id, r);
	}
	result(records: Record<string, unknown>[]): GraphResult | undefined {
		if (!this.nodes.size && !records.length) return undefined;
		// Relationships whose ends were left out (beyond the cap) can't be drawn.
		const relationships = [...this.relationships.values()].filter(r => this.nodes.has(r.start) && this.nodes.has(r.end));
		return { nodes: [...this.nodes.values()], relationships, records, ...(this.truncated ? { truncated: true } : {}) };
	}
}

/** A value in a property list: strings quoted, maps and lists short. */
function literalText(value: unknown, depth: number = 0): string {
	if (value === null || value === undefined) return 'null';
	if (typeof value === 'string') return cypherString(value.length > 40 ? `${value.slice(0, 39)}…` : value);
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	if (Array.isArray(value))
		return depth > 0
			? '[…]'
			: `[${value
					.slice(0, 5)
					.map(v => literalText(v, depth + 1))
					.join(', ')}${value.length > 5 ? ', …' : ''}]`;
	if (typeof value === 'object')
		return depth > 0
			? '{…}'
			: `{${Object.entries(value)
					.slice(0, 3)
					.map(([k, v]) => `${cypherName(k)}: ${literalText(v, depth + 1)}`)
					.join(', ')}}`;
	return String(value);
}
/** `{name: 'Alice', born: 1964, …}`: the first few properties. */
const propertyText = (properties: Record<string, unknown>): string => {
	const entries = Object.entries(properties);
	if (!entries.length) return '';
	const shown = entries.slice(0, 3).map(([k, v]) => `${cypherName(k)}: ${literalText(v, 1)}`);
	return ` {${shown.join(', ')}${entries.length > 3 ? ', …' : ''}}`;
};
const nodeText = (n: GraphNode): string => `(${n.labels.map(l => `:${cypherName(l)}`).join('')}${propertyText(n.properties)})`;
const relationshipText = (r: GraphRelationship): string => `[:${cypherName(r.type)}${propertyText(r.properties)}]`;

/** A result cell: nodes as `(:Person {name: 'Alice'})`, relationships as `[:KNOWS]`, paths as a chain. */
function cell(value: unknown): CellValue {
	if (value === null || value === undefined) return null;
	if (neo4j.isNode(value)) return nodeText(nodeOf(value));
	if (neo4j.isRelationship(value)) return relationshipText(relationshipOf(value));
	if (neo4j.isPath(value)) {
		let text = nodeText(nodeOf(value.start));
		for (const s of value.segments) {
			const rel = relationshipOf(s.relationship);
			const forward = rel.start === nodeOf(s.start).id;
			text += `${forward ? '-' : '<-'}${relationshipText(rel)}${forward ? '->' : '-'}${nodeText(nodeOf(s.end))}`;
		}
		return text;
	}
	const p = plain(value);
	return typeof p === 'string' ? p : toCell(p);
}

/** The type a column is shown and edited as, from a sample value. */
function typeOf(value: unknown): string {
	if (neo4j.isInt(value) || typeof value === 'bigint') return 'Integer';
	if (typeof value === 'number') return 'Float';
	if (typeof value === 'boolean') return 'Boolean';
	if (typeof value === 'string') return 'String';
	if (neo4j.isDateTime(value)) return 'DateTime';
	if (neo4j.isLocalDateTime(value)) return 'LocalDateTime';
	if (neo4j.isDate(value)) return 'Date';
	if (neo4j.isTime(value)) return 'Time';
	if (neo4j.isLocalTime(value)) return 'LocalTime';
	if (neo4j.isDuration(value)) return 'Duration';
	if (neo4j.isPoint(value)) return 'Point';
	if (Array.isArray(value)) return 'List';
	return 'Any';
}

/** Cypher function that reads a temporal or spatial value back from text (`date('2024-05-01')`). */
const CONSTRUCTORS: Record<string, string> = { Date: 'date', DateTime: 'datetime', LocalDateTime: 'localdatetime', Time: 'time', LocalTime: 'localtime', Duration: 'duration', Point: 'point' };

/** Numbers in JSON that are whole as Cypher integers (the driver would send floats otherwise). */
function integers(value: unknown): unknown {
	if (typeof value === 'number' && Number.isInteger(value)) return neo4j.int(value);
	if (Array.isArray(value)) return value.map(integers);
	if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, integers(v)]));
	return value;
}

/** A cell's text as the value to store for a column of `type`. */
function storedValue(text: CellValue, type: string, name: string): unknown {
	if (text === null) return null;
	const fail = (): never => {
		throw new Error(`"${text.length > 40 ? `${text.slice(0, 39)}…` : text}" is not a valid ${type} for ${name}`);
	};
	switch (type) {
		case 'Integer':
			return /^\s*[-+]?\d+\s*$/.test(text) ? neo4j.int(text.trim()) : fail();
		case 'Float':
			return text.trim() !== '' && Number.isFinite(Number(text)) ? Number(text) : fail();
		case 'Boolean':
			return /^(true|false)$/i.test(text.trim()) ? text.trim().toLowerCase() === 'true' : fail();
		case 'List':
		case 'Point':
			try {
				return integers(JSON.parse(text));
			} catch {
				return fail();
			}
		default:
			return text;
	}
}

// ---- connecting ----

/** `neo4j://` (routing, clusters and Aura) or `bolt://` (one server), with TLS as `+s` or `+ssc`. */
function urlAndConfig(connection: Connection, endpoint: Endpoint): { url: string; config: Config } {
	const host = endpoint.host ?? connection.host ?? 'localhost';
	const port = endpoint.port ?? connection.port ?? 7687;
	// Through a tunnel, routing would hand out the cluster's own addresses, which aren't reachable.
	const routing = param(connection, 'protocol') !== 'bolt' && !endpoint.tunneled;
	const tls = tlsOf(endpoint);
	const config: Config = { connectionTimeout: CONNECT_TIMEOUT_MS, connectionAcquisitionTimeout: CONNECT_TIMEOUT_MS * 3, maxConnectionPoolSize: 20, disableLosslessIntegers: false, userAgent: 'tystie' };
	let suffix = '';
	if (tls && tls.mode !== 'disable' && tls.mode !== 'prefer') {
		if (tls.caFile && verifies(tls)) Object.assign(config, { encrypted: 'ENCRYPTION_ON', trust: 'TRUST_CUSTOM_CA_SIGNED_CERTIFICATES', trustedCertificates: [tls.caFile] });
		else suffix = verifies(tls) ? '+s' : '+ssc';
	}
	const name = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
	return { url: `${routing ? 'neo4j' : 'bolt'}${suffix}://${name}:${port}`, config };
}

function authOf(connection: Connection, endpoint: Endpoint): ReturnType<typeof neo4j.auth.basic> | undefined {
	if (connection.auth === 'none') return undefined;
	const secret = endpoint.password ?? '';
	if (param(connection, 'authScheme') === 'bearer') return neo4j.auth.bearer(secret);
	return neo4j.auth.basic(endpoint.user ?? connection.user ?? 'neo4j', secret);
}

/** `Neo4j/5.26.0` → product and major version. */
function productOf(info: ServerInfo): { memgraph: boolean; major: number; version: string } {
	const agent = info.agent ?? '';
	const memgraph = /memgraph/i.test(agent);
	const version = /\/(\d+[\w.-]*)/.exec(agent)?.[1] ?? '';
	return { memgraph, major: Number(version.split('.')[0]) || 0, version };
}

export const neo4jDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const { url, config } = urlAndConfig(connection, endpoint);
		const driver: BoltDriver = neo4j.driver(url, authOf(connection, endpoint), config);
		let info: ServerInfo;
		try {
			info = await driver.getServerInfo();
		} catch (err) {
			await driver.close().catch(() => undefined);
			throw new Error(endpoint.tunnelError?.() ?? (err as Error).message);
		}
		const { memgraph, major, version } = productOf(info);
		const readOnly = !!connection.readOnly;
		/** Neo4j 5 names elements by elementId; Neo4j 4 and Memgraph by the numeric id. */
		const elementIds = !memgraph && major >= 5;
		const idFn = elementIds ? 'elementId' : 'id';
		const idParam = (id: string): unknown => (elementIds ? id : neo4j.int(id));
		/** The database statements run in; null: the server's (or user's) default. */
		let current: string | null = connection.database?.trim() || null;
		/** Memgraph Community has one database and refuses a name for it. */
		const multiDb = !memgraph;
		/** The database the server opens without a name (the user's home database). */
		let home = memgraph ? 'memgraph' : 'neo4j';
		const defaultName = (): string => current ?? home;

		const open = (database: string | null, write: boolean): Session => driver.session({ ...(multiDb && database ? { database } : {}), defaultAccessMode: write && !readOnly ? neo4j.session.WRITE : neo4j.session.READ });

		/** Runs a statement of tystie's own (catalog reads) and returns its records as plain objects. */
		async function read(cypher: string, params: Record<string, unknown> = {}, database: string | null = current): Promise<Record<string, unknown>[]> {
			const session = open(database, false);
			try {
				const result: BoltResult = await session.run(cypher, params, { metadata: { app: 'tystie' } });
				return result.records.map(r => r.toObject());
			} finally {
				await session.close();
			}
		}
		/** Runs an administrative command (TERMINATE) in a write session. */
		async function command(cypher: string, params: Record<string, unknown>): Promise<void> {
			const session = open(null, true);
			try {
				await session.run(cypher, params, { metadata: { app: 'tystie' } });
			} finally {
				await session.close();
			}
		}
		const readOr = <T>(cypher: string, fallback: T, params: Record<string, unknown> = {}, database: string | null = current): Promise<Record<string, unknown>[] | T> => read(cypher, params, database).catch(() => fallback);
		const num = (v: unknown): number => {
			const p = plain(v);
			return typeof p === 'number' ? p : Number(p) || 0;
		};
		const text = (v: unknown): string => {
			const p = plain(v);
			return p === null ? '' : typeof p === 'string' ? p : JSON.stringify(p);
		};

		async function databases(): Promise<string[]> {
			if (!multiDb) return [defaultName()];
			const rows = await readOr<null>("SHOW DATABASES YIELD name, type, currentStatus WHERE type <> 'system' RETURN DISTINCT name, currentStatus", null, {}, 'system');
			// Neo4j 4.0–4.2 has no `type`; older servers no SHOW DATABASES at all.
			const names = rows ? rows.map(r => text(r.name)) : ((await readOr<null>('SHOW DATABASES', null, {}, 'system'))?.map(r => text(r.name)).filter(n => n !== 'system') ?? [defaultName()]);
			const list = [...new Set(names)].sort((a, b) => a.localeCompare(b));
			if (current && !list.includes(current)) list.unshift(current);
			return list;
		}

		/** Definitions of the indexes and constraints listed last, for the explorer (objectDefinition). */
		const definitions = new Map<string, string>();
		const definitionKey = (kind: string, name: string, detail?: string): string => `${kind}|${name}|${detail ?? ''}`;

		async function schemaOf(database: string): Promise<SchemaInfo> {
			const db = multiDb ? database : null;
			const labels = memgraph
				? ((await readOr('MATCH (n) UNWIND labels(n) AS label RETURN label, count(*) AS count', [], {}, db)) as Record<string, unknown>[]).map(r => ({ name: text(r.label), count: num(r.count) }))
				: (await read('CALL db.labels() YIELD label RETURN label', {}, db)).map(r => ({ name: text(r.label), count: -1 }));
			const types = memgraph
				? ((await readOr('MATCH ()-[r]->() RETURN type(r) AS type, count(*) AS count', [], {}, db)) as Record<string, unknown>[]).map(r => ({ name: text(r.type), count: num(r.count) }))
				: (await read('CALL db.relationshipTypes() YIELD relationshipType RETURN relationshipType', {}, db)).map(r => ({ name: text(r.relationshipType), count: -1 }));
			// Neo4j counts from its count store: one cheap query per label and type.
			const counting = open(db, false);
			try {
				for (const l of labels.filter(x => x.count < 0).slice(0, COUNTED_MAX)) l.count = num((await counting.run(`MATCH (n:${cypherName(l.name)}) RETURN count(n) AS c`)).records[0]?.get('c'));
				for (const t of types.filter(x => x.count < 0).slice(0, COUNTED_MAX)) t.count = num((await counting.run(`MATCH ()-[r:${cypherName(t.name)}]->() RETURN count(r) AS c`)).records[0]?.get('c'));
			} catch {
				// No counts then (a server that refuses them, or a database that is offline).
			} finally {
				await counting.close();
			}
			const tables: TableInfo[] = [
				...labels.map(l => ({ name: l.name, kind: 'table' as const, rowEstimate: Math.max(0, l.count), sizeBytes: 0 })),
				...types.map(t => ({ name: relationshipTable(t.name), kind: 'view' as const, rowEstimate: Math.max(0, t.count), sizeBytes: 0 })),
			].sort((a, b) => a.name.localeCompare(b.name));
			const groups: ObjectGroup[] = [];
			const keys = memgraph ? [] : await readOr('CALL db.propertyKeys() YIELD propertyKey RETURN propertyKey', [], {}, db);
			if (keys.length) groups.push({ kind: 'propertyKey', items: keys.map(r => ({ name: text(r.propertyKey) })).sort((a, b) => a.name.localeCompare(b.name)) });
			const { indexes, constraints } = await schemaObjects(db);
			if (indexes.length) groups.push({ kind: 'index', items: indexes.map(i => i.item) });
			if (constraints.length) groups.push({ kind: 'constraint', items: constraints.map(c => c.item) });
			for (const o of [...indexes.map(i => ({ ...i, kind: 'index' })), ...constraints.map(c => ({ ...c, kind: 'constraint' }))]) definitions.set(definitionKey(o.kind, o.item.name, o.item.detail), o.definition);
			return { name: database, tables, ...(groups.length ? { groups } : {}) };
		}

		interface SchemaObject {
			item: ObjectInfo;
			/** Labels or types it is on, and its properties. */
			on: string[];
			properties: string[];
			type: string;
			unique: boolean;
			definition: string;
		}
		/** Indexes and constraints of a database (Neo4j: SHOW INDEXES / CONSTRAINTS, Memgraph: SHOW … INFO). */
		async function schemaObjects(db: string | null): Promise<{ indexes: SchemaObject[]; constraints: SchemaObject[] }> {
			if (memgraph) {
				const idx = (await readOr('SHOW INDEX INFO', [], {}, db)) as Record<string, unknown>[];
				const cons = (await readOr('SHOW CONSTRAINT INFO', [], {}, db)) as Record<string, unknown>[];
				const on = (r: Record<string, unknown>): string => text(r.label);
				const propsOf = (r: Record<string, unknown>): string[] => {
					const p = plain(r.property ?? r.properties);
					return Array.isArray(p) ? p.map(String) : p === null ? [] : [String(p)];
				};
				return {
					indexes: idx.map(r => {
						const p = propsOf(r);
						const name = `${on(r)}${p.length ? `(${p.join(', ')})` : ''}`;
						return {
							item: { name, detail: text(r['index type']) },
							on: [on(r)],
							properties: p,
							type: text(r['index type']),
							unique: false,
							definition: `CREATE INDEX ON :${cypherName(on(r))}${p.length ? `(${p.map(cypherName).join(', ')})` : ''};`,
						};
					}),
					constraints: cons.map(r => {
						const p = propsOf(r);
						const type = text(r['constraint type']);
						return { item: { name: `${on(r)}(${p.join(', ')})`, detail: type }, on: [on(r)], properties: p, type, unique: /unique/i.test(type), definition: `-- ${type} constraint on :${on(r)}(${p.join(', ')})` };
					}),
				};
			}
			const pattern = (entity: string, on: string[], properties: string[]): string => {
				const target = entity === 'RELATIONSHIP' ? `()-[:${on.map(cypherName).join('|')}]-()` : `(:${on.map(cypherName).join(':')})`;
				return `${target}${properties.length ? `(${properties.map(cypherName).join(', ')})` : ''}`;
			};
			const strings = (v: unknown): string[] => {
				const p = plain(v);
				return Array.isArray(p) ? p.map(String) : [];
			};
			const indexRows =
				(await readOr<null>('SHOW INDEXES YIELD name, type, entityType, labelsOrTypes, properties, state, owningConstraint, createStatement', null, {}, db)) ?? ((await readOr('SHOW INDEXES', [], {}, db)) as Record<string, unknown>[]);
			const constraintRows = (await readOr<null>('SHOW CONSTRAINTS YIELD name, type, entityType, labelsOrTypes, properties, createStatement', null, {}, db)) ?? ((await readOr('SHOW CONSTRAINTS', [], {}, db)) as Record<string, unknown>[]);
			return {
				indexes: indexRows
					// The lookup indexes every database has say nothing; indexes behind a constraint are listed with it.
					.filter(r => text(r.type) !== 'LOOKUP' && !text(r.owningConstraint))
					.map(r => {
						const on = strings(r.labelsOrTypes);
						const properties = strings(r.properties);
						const type = text(r.type);
						const state = text(r.state);
						return {
							item: { name: text(r.name), detail: `${type.toLowerCase()} · ${pattern(text(r.entityType), on, properties)}${state && state !== 'ONLINE' ? ` · ${state.toLowerCase()}` : ''}` },
							on,
							properties,
							type,
							unique: false,
							definition: text(r.createStatement) || `// ${type} index ${text(r.name)} on ${pattern(text(r.entityType), on, properties)}`,
						};
					}),
				constraints: constraintRows.map(r => {
					const on = strings(r.labelsOrTypes);
					const properties = strings(r.properties);
					const type = text(r.type);
					return {
						item: { name: text(r.name), detail: `${type.toLowerCase().replace(/_/g, ' ')} · ${pattern(text(r.entityType), on, properties)}` },
						on,
						properties,
						type,
						unique: /UNIQUE|KEY/.test(type),
						definition: text(r.createStatement) || `// ${type} constraint ${text(r.name)} on ${pattern(text(r.entityType), on, properties)}`,
					};
				}),
			};
		}

		// ---- columns of a label or relationship type, from a sample ----
		async function shapeOf(database: string, table: string): Promise<Omit<TableShape, 'readOnly'>> {
			const type = relationshipType(table);
			const rows = type
				? await read(`MATCH ()-[r:${cypherName(type)}]->() RETURN r AS e LIMIT ${SAMPLE}`, {}, multiDb ? database : null)
				: await read(`MATCH (n:${cypherName(table)}) RETURN n AS e LIMIT ${SAMPLE}`, {}, multiDb ? database : null);
			const types = new Map<string, Set<string>>();
			const present = new Map<string, number>();
			for (const r of rows) {
				const properties = (r.e as { properties: Record<string, unknown> }).properties;
				for (const [k, v] of Object.entries(properties)) {
					(types.get(k) ?? types.set(k, new Set()).get(k)!).add(typeOf(v));
					present.set(k, (present.get(k) ?? 0) + 1);
				}
			}
			const own: ColumnInfo[] = [...types.keys()]
				.sort((a, b) => (present.get(b) ?? 0) - (present.get(a) ?? 0) || a.localeCompare(b))
				.map(name => {
					const seen = [...(types.get(name) ?? [])];
					const t = seen.length === 1 ? seen[0] : seen.every(x => x === 'Integer' || x === 'Float') ? 'Float' : 'Any';
					return { name, type: t, nullable: true, hasDefault: true, generated: false };
				});
			const fixed: ColumnInfo[] = type
				? [
						{ name: '_id', type: 'ID', nullable: false, hasDefault: true, generated: true },
						{ name: '_start', type: 'Node', nullable: false, hasDefault: true, generated: true },
						{ name: '_end', type: 'Node', nullable: false, hasDefault: true, generated: true },
					]
				: [{ name: '_id', type: 'ID', nullable: false, hasDefault: true, generated: true }];
			return { kind: type ? 'view' : 'table', columns: [...fixed, ...own], primaryKey: ['_id'] };
		}

		/** WHERE as typed (a Cypher condition on `n`, or `r` for relationships). */
		const whereOf = (filter: TableFilter): string => (filter.where?.trim() ? ` WHERE ${filter.where.trim()}` : '');
		/** ORDER BY as typed; a bare property (the grid's header) is read as one of the element's. */
		function orderOf(filter: TableFilter, v: string): string {
			const order = filter.orderBy?.trim();
			// elementIds (`4:<db>:17`) in numeric order: shorter ones first, then as text.
			const byId = (dir: string = ''): string => (elementIds ? `size(elementId(${v}))${dir}, elementId(${v})${dir}` : `id(${v})${dir}`);
			// Without an order, by id: pages stay stable while paging (SKIP over an unordered match isn't).
			if (!order) return ` ORDER BY ${byId()}`;
			const bare = /^(`(?:[^`]|``)+`|[A-Za-z_][A-Za-z0-9_]*)\s+(asc|desc)$/i.exec(order);
			if (bare && bare[1] === '_id') return ` ORDER BY ${byId(` ${bare[2].toUpperCase()}`)}`;
			if (bare) return ` ORDER BY ${v}.${bare[1]} ${bare[2].toUpperCase()}`;
			return ` ORDER BY ${order}`;
		}

		const native: NativeTables = {
			async rows(database: string, table: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
				const started = Date.now();
				const type = relationshipType(table);
				const db = multiDb ? database : null;
				const page = { skip: neo4j.int(Math.max(0, Math.floor(offset))), limit: neo4j.int(Math.max(1, Math.floor(limit)) + 1) };
				const records = type
					? await read(`MATCH (a)-[r:${cypherName(type)}]->(b)${whereOf(filter)} RETURN r AS e, a, b${orderOf(filter, 'r')} SKIP $skip LIMIT $limit`, page, db)
					: await read(`MATCH (n:${cypherName(table)})${whereOf(filter)} RETURN n AS e${orderOf(filter, 'n')} SKIP $skip LIMIT $limit`, page, db);
				const shown = records.slice(0, limit);
				const keys = new Set<string>();
				for (const r of shown) for (const k of Object.keys((r.e as { properties: Record<string, unknown> }).properties)) keys.add(k);
				const columns = [...(type ? ['_id', '_start', '_end'] : ['_id']), ...[...keys].sort((a, b) => a.localeCompare(b))];
				const rows = shown.map(r => {
					const e = r.e as BoltNode & BoltRelationship;
					const fixed = type ? [idText(e.elementId, e.identity), nodeText(nodeOf(r.a)), nodeText(nodeOf(r.b))] : [idText(e.elementId, e.identity)];
					return [...fixed, ...[...keys].sort((a, b) => a.localeCompare(b)).map(k => (k in e.properties ? cell(e.properties[k]) : null))];
				});
				return { columns, rows, truncated: records.length > limit, durationMs: Date.now() - started };
			},
			async count(database: string, table: string, filter: TableFilter): Promise<number> {
				const type = relationshipType(table);
				const rows = type
					? await read(`MATCH ()-[r:${cypherName(type)}]->()${whereOf(filter)} RETURN count(r) AS c`, {}, multiDb ? database : null)
					: await read(`MATCH (n:${cypherName(table)})${whereOf(filter)} RETURN count(n) AS c`, {}, multiDb ? database : null);
				return num(rows[0]?.c);
			},
			preview(database: string, table: string, shape: TableShape, changes: TableChanges): string[] {
				return statements(table, shape, changes).map(s => s.preview);
			},
			...(readOnly
				? {}
				: {
						async apply(database: string, table: string, shape: TableShape, changes: TableChanges): Promise<void> {
							const list = statements(table, shape, changes);
							const session = open(multiDb ? database : null, true);
							const tx = session.beginTransaction({ metadata: { app: 'tystie' } });
							try {
								for (const s of list) {
									const result = await tx.run(s.cypher, s.params);
									const missing = s.check === 'returned' ? !result.records.length : s.check ? result.summary.counters.updates()[s.check] === 0 : false;
									if (missing) throw new Error('A node to change was not found (changed or deleted meanwhile?)');
								}
								await tx.commit();
							} catch (err) {
								await tx.rollback().catch(() => undefined);
								throw err;
							} finally {
								await session.close();
							}
						},
					}),
		};

		interface Edit {
			cypher: string;
			params: Record<string, unknown>;
			preview: string;
			/** How a node or relationship that is gone shows: nothing deleted, or no row returned. */
			check?: 'nodesDeleted' | 'relationshipsDeleted' | 'returned';
		}
		/** What saving edits runs: one statement per changed node, values bound (the preview shows them written out). */
		function statements(table: string, shape: TableShape, changes: TableChanges): Edit[] {
			const type = relationshipType(table);
			const typeOfColumn = (name: string): string => shape.columns.find(c => c.name === name)?.type ?? 'String';
			const fixed = new Set(['_id', '_start', '_end']);
			const show = (value: unknown, column: string): string => {
				if (value === null) return 'null';
				const t = typeOfColumn(column);
				const raw = String(value);
				const ctor = CONSTRUCTORS[t];
				if (ctor) return `${ctor}(${t === 'Point' ? raw : cypherString(raw)})`;
				return t === 'Integer' || t === 'Float' || t === 'Boolean' || t === 'List' ? raw : cypherString(raw);
			};
			const assign = (v: string, values: Record<string, CellValue>, params: Record<string, unknown>): { cypher: string[]; preview: string[] } => {
				const cypher: string[] = [];
				const preview: string[] = [];
				Object.entries(values).forEach(([column, value], i) => {
					if (fixed.has(column)) throw new Error(`${column} can't be changed`);
					const t = typeOfColumn(column);
					const ctor = CONSTRUCTORS[t];
					params[`v${i}`] = ctor && value !== null ? (t === 'Point' ? integers(JSON.parse(value)) : value) : storedValue(value, t, column);
					cypher.push(`${v}.${cypherName(column)} = ${ctor && value !== null ? `${ctor}($v${i})` : `$v${i}`}`);
					preview.push(`${v}.${cypherName(column)} = ${show(value, column)}`);
				});
				return { cypher, preview };
			};
			const match = (id: CellValue): { cypher: string; preview: string } => {
				const pattern = type ? `()-[e:${cypherName(type)}]->()` : `(e:${cypherName(table)})`;
				return { cypher: `MATCH ${pattern} WHERE ${idFn}(e) = $id`, preview: `MATCH ${pattern} WHERE ${idFn}(e) = ${elementIds ? cypherString(String(id)) : String(id)}` };
			};
			const out: Edit[] = [];
			for (const d of changes.deletes) {
				const m = match(d.key._id ?? null);
				// Without DETACH: a node that still has relationships is refused by the server, nothing is lost by surprise.
				out.push({ cypher: `${m.cypher} DELETE e`, params: { id: idParam(String(d.key._id)) }, preview: `${m.preview} DELETE e;`, check: type ? 'relationshipsDeleted' : 'nodesDeleted' });
			}
			for (const u of changes.updates) {
				const params: Record<string, unknown> = { id: idParam(String(u.key._id)) };
				const set = assign('e', u.values, params);
				if (!set.cypher.length) continue;
				const m = match(u.key._id ?? null);
				out.push({ cypher: `${m.cypher} SET ${set.cypher.join(', ')} RETURN ${idFn}(e) AS id`, params, preview: `${m.preview} SET ${set.preview.join(', ')};`, check: 'returned' });
			}
			if (changes.inserts.length && type) throw new Error('Relationships are created in the console (CREATE), not in the table');
			for (const ins of changes.inserts) {
				const params: Record<string, unknown> = {};
				const values = Object.fromEntries(Object.entries(ins.values).filter(([, v]) => v !== null && v !== ''));
				const set = assign('e', values, params);
				out.push({
					cypher: `CREATE (e:${cypherName(table)})${set.cypher.length ? ` SET ${set.cypher.join(', ')}` : ''}`,
					params,
					preview: `CREATE (e:${cypherName(table)})${set.preview.length ? ` SET ${set.preview.join(', ')}` : ''};`,
				});
			}
			return out;
		}

		// ---- console ----
		/** Runs of the console, tagged so that "Cancel" can terminate them on the server. */
		let running: { tag: string; stop: () => void } | null = null;
		let runCount = 0;

		/** Values of `$name` parameters: whole numbers as Cypher integers (the driver sends JS numbers as floats). */
		function paramsOf(bound: BoundStatement | undefined): Record<string, unknown> {
			if (!bound) return {};
			return Object.fromEntries(bound.keys.map((key, i) => [key, bound.types[i] === 'number' || bound.types[i] === 'list' ? integers(bound.values[i]) : bound.values[i]]));
		}

		async function query(cypher: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement): Promise<QueryResult> {
			const started = Date.now();
			const statement = cypher.trim().replace(/;\s*$/, '');
			const reads = isCypherRead(statement);
			if (readOnly && !reads) throw new Error('This connection is read-only. Only statements that read are allowed');
			const tag = `tystie-${process.pid}-${++runCount}`;
			const session = open(current, !reads);
			const graph = new GraphCollector();
			const records: Record<string, unknown>[] = [];
			const rows: CellValue[][] = [];
			let columns: string[] = [];
			let truncated = false;
			let stopped = false;
			running = { tag, stop: () => (stopped = true) };
			try {
				const result = session.run(statement, paramsOf(bound), { metadata: { app: 'tystie', run: tag } });
				for await (const record of result) {
					if (!columns.length) columns = [...record.keys].map(String);
					if (rows.length >= maxRows) {
						truncated = true;
						break;
					}
					rows.push(columns.map(c => cell(record.get(c))));
					records.push(Object.fromEntries(columns.map(c => [c, plain(record.get(c), graph)])));
					if (stopped) break;
				}
				const summary = truncated || stopped ? null : await result.summary();
				if (!columns.length) columns = ((await result.keys().catch(() => [])) as string[]).map(String);
				const counters = summary?.counters.updates();
				// Nodes and relationships created or deleted; for a SET or REMOVE alone, the properties and labels it changed.
				const elements = counters ? counters.nodesCreated + counters.nodesDeleted + counters.relationshipsCreated + counters.relationshipsDeleted : 0;
				const changed = elements || (counters ? counters.propertiesSet + counters.labelsAdded + counters.labelsRemoved : 0);
				const notices = (summary?.notifications ?? []).filter(n => n.severityLevel !== 'INFORMATION').map(n => `${n.title.replace(/\.$/, '')}${n.description ? `: ${n.description}` : ''}`);
				const graphResult = graph.result(records);
				return {
					columns,
					rows,
					truncated,
					durationMs: Date.now() - started,
					...(changed || (!columns.length && counters) ? { affected: changed } : {}),
					...(notices.length ? { notices } : {}),
					...(graphResult ? { graph: graphResult } : {}),
				};
			} finally {
				if (running?.tag === tag) running = null;
				await session.close().catch(() => undefined);
			}
		}

		if (!memgraph) {
			const info = await readOr('CALL db.info() YIELD name RETURN name', [], {}, null);
			if (info[0]?.name) home = text(info[0].name);
		}
		// Memgraph's agent string carries no version, SHOW VERSION does.
		const shownVersion = memgraph && !version ? text((await readOr('SHOW VERSION', [], {}, null))[0]?.version) : version;

		const session: DriverSession = {
			serverVersion: `${memgraph ? 'Memgraph' : 'Neo4j'} ${shownVersion}`.trim(),
			native,
			bindsParams: true,

			async ping() {
				await read('RETURN 1 AS ok');
			},

			async listSchemas(): Promise<SchemaInfo[]> {
				const names = await databases();
				definitions.clear();
				const out: SchemaInfo[] = [];
				for (const name of names) out.push(await schemaOf(name).catch(() => ({ name, tables: [] })));
				return out;
			},

			async listObjects(): Promise<ObjectGroup[]> {
				if (memgraph) return [];
				const users = await readOr('SHOW USERS', [], {}, 'system');
				const groups: ObjectGroup[] = [];
				if (users.length) groups.push({ kind: 'user', items: users.map(r => ({ name: text(r.user), ...(r.suspended === true ? { detail: 'suspended' } : {}) })) });
				const roles = await readOr('SHOW ROLES', [], {}, 'system');
				if (roles.length) groups.push({ kind: 'role', items: roles.map(r => ({ name: text(r.role) })) });
				return groups;
			},

			async objectDefinition(kind: ObjectKind, name: string, detail?: string): Promise<ObjectDefinition | null> {
				if (kind === 'index' || kind === 'constraint') {
					const found = definitions.get(definitionKey(kind, name, detail));
					return found ? { text: found, language: 'text' } : null;
				}
				if (kind === 'user') {
					const rows = await readOr('SHOW USERS YIELD * WHERE user = $name', [], { name }, 'system');
					// SHOW USERS never returns passwords; the fields it has are shown as they are.
					return rows[0] ? { text: JSON.stringify(Object.fromEntries(Object.entries(rows[0]).map(([k, v]) => [k, plain(v)])), null, 2), language: 'json' } : null;
				}
				if (kind === 'role') {
					const rows = await readOr('SHOW ROLE $name PRIVILEGES AS COMMANDS', [], { name }, 'system');
					return rows.length ? { text: rows.map(r => `${text(r.command)};`).join('\n'), language: 'text' } : null;
				}
				return null;
			},

			query,

			async cancel() {
				const run = running;
				if (!run) return;
				run.stop();
				// The statement may still be running on the server without sending rows: end it there.
				const found = await readOr('SHOW TRANSACTIONS YIELD transactionId, metaData WHERE metaData.run = $tag RETURN transactionId', [], { tag: run.tag }, null);
				// Ending one's own statement is no write, so read-only connections can cancel too (in a write session).
				for (const r of found) await (readOnly ? read('TERMINATE TRANSACTIONS $id', { id: text(r.transactionId) }, null) : command('TERMINATE TRANSACTIONS $id', { id: text(r.transactionId) })).catch(() => undefined);
			},

			async useSchema(database: string | null) {
				current = database ?? (connection.database?.trim() || null);
			},

			async tableInfo(database: string, table: string) {
				return shapeOf(database, table);
			},

			async diagram(database: string) {
				const schema = await schemaOf(database);
				const tables = await Promise.all(
					schema.tables
						.filter(t => t.kind === 'table')
						.slice(0, 100)
						.map(async t => ({ name: t.name, kind: 'table' as const, columns: (await shapeOf(database, t.name)).columns.map(c => ({ name: c.name, type: c.type, nullable: c.nullable, pk: c.name === '_id' })) })),
				);
				return { tables, relations: [] };
			},

			async tableDetails(database: string, table: string): Promise<TableDetails> {
				const type = relationshipType(table);
				const on = type ?? table;
				const { indexes, constraints } = await schemaObjects(multiDb ? database : null);
				const mine = (o: SchemaObject): boolean => o.on.includes(on);
				const tableIndexes: TableIndex[] = indexes.filter(mine).map(i => ({ name: i.item.name, columns: i.properties, unique: false, primary: false, definition: i.definition }));
				const tableConstraints = constraints.filter(mine);
				const ddl = [`// ${type ? `Relationship type ${type}` : `Label ${table}`}`, ...tableConstraints.map(c => c.definition.replace(/;?$/, ';')), ...indexes.filter(mine).map(i => i.definition.replace(/;?$/, ';'))].join('\n');
				return {
					foreignKeys: [],
					referencedBy: [],
					indexes: [...tableConstraints.filter(c => c.unique).map(c => ({ name: c.item.name, columns: c.properties, unique: true, primary: false, definition: c.definition })), ...tableIndexes],
					constraints: tableConstraints.map(c => ({ name: c.item.name, type: c.unique ? ('unique' as const) : ('check' as const), definition: c.definition })),
					triggers: [],
					ddl,
				};
			},

			async columnCatalog() {
				// Property keys per label, for completing `n.` in the console; Neo4j samples them itself.
				if (memgraph) return {};
				const catalog: Record<string, Record<string, [string, string, 0 | 1][]>> = {};
				const rows = await readOr('CALL db.schema.nodeTypeProperties() YIELD nodeLabels, propertyName, propertyTypes RETURN nodeLabels, propertyName, propertyTypes', []);
				const db = defaultName();
				for (const r of rows) {
					const labels = plain(r.nodeLabels);
					const property = text(r.propertyName);
					if (!property || !Array.isArray(labels)) continue;
					const types = plain(r.propertyTypes);
					for (const label of labels) {
						const columns = ((catalog[db] ??= {})[String(label)] ??= []);
						if (!columns.some(c => c[0] === property)) columns.push([property, Array.isArray(types) ? types.join(' | ') : '', 1]);
					}
				}
				return catalog;
			},

			activity: {
				// Transactions on the server (all databases); TERMINATE ends one.
				async sessions(): Promise<ActivitySession[]> {
					const rows = memgraph ? await read('SHOW TRANSACTIONS', {}, null) : await read('SHOW TRANSACTIONS YIELD transactionId, username, currentQuery, clientAddress, database, status, startTime, elapsedTime, metaData', {}, null);
					return rows
						.filter(r => !(memgraph ? /SHOW TRANSACTIONS/i.test(text(r.query)) : /^SHOW TRANSACTIONS/i.test(text(r.currentQuery).trim())))
						.map(r => {
							const elapsed = r.elapsedTime as { seconds?: unknown; nanoseconds?: unknown } | undefined;
							const ms = elapsed && elapsed.seconds !== undefined ? Math.round(num(elapsed.seconds) * 1000 + num(elapsed.nanoseconds) / 1e6) : null;
							const meta = plain(r.metaData) as Record<string, Plain> | null;
							return {
								id: text(r.transactionId ?? r.transaction_id),
								user: text(r.username),
								client: text(r.clientAddress),
								database: text(r.database),
								application: meta && typeof meta.app === 'string' ? meta.app : '',
								state: text(r.status),
								wait: '',
								startedAt: r.startTime ? new Date(text(r.startTime)).toISOString() : null,
								durationMs: ms,
								query: text(r.currentQuery ?? r.query).slice(0, 20_000),
								blockedBy: [],
							};
						});
				},
				async stop(id: string) {
					if (readOnly) throw new Error('This connection is read-only');
					if (!/^[\w.:-]{1,200}$/.test(id)) throw new Error('Invalid transaction id');
					await command('TERMINATE TRANSACTIONS $id', { id });
				},
			},

			async close() {
				await driver.close();
			},
		};
		return session;
	},
};
