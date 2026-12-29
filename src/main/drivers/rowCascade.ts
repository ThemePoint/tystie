import type { CellValue } from '../../shared/ipc';
import { dialectOf, type PlatformId } from '../../shared/platforms';
import { inlineParams, placeholder, qualifiedName, quoteIdent } from '../../shared/sqlNames';
import {
	MAX_CASCADE_DEPTH,
	MAX_CASCADE_KEYS,
	MAX_CASCADE_ROWS,
	type CascadeGroup,
	type CascadePlan,
	type CascadeRefusal,
	type CascadeRequest,
	type DeleteChoice,
	type FkEdge,
	type GroupAction,
	type KeyStrategy,
	type RowKey,
} from '../../shared/rowCascade';
import { matchCondition } from './fkGraph';

/**
 * Plans "delete with dependent rows" and "update a key everywhere" (see shared/rowCascade). Pure apart
 * from `CascadeIo`, which reads the database, so the plans can be tested without one.
 *
 * Deleting: the rows reached over incoming foreign keys are read level by level (key lists, at most
 * MAX_CASCADE_DEPTH levels and MAX_CASCADE_ROWS rows). tystie deletes them itself, children before
 * parents (also where ON DELETE CASCADE would), so every statement can be checked against the count
 * of the preview. Rows that reference each other (a cycle in the data) go in one statement when they
 * are in one table.
 *
 * Key updates: one row's primary key. The referencing rows get the new value, recursively where their
 * changed columns are referenced again. ON UPDATE CASCADE is used where it covers everything, deferred
 * constraints where the database has them (SQLite always, PostgreSQL when DEFERRABLE), else the row
 * is copied with the new key, the children are moved over and the old row is deleted.
 */

export interface TableMeta {
	schema: string;
	table: string;
	primaryKey: string[];
	columns: { name: string; type: string; generated: boolean; identity?: 'always' | 'default' | 'yes' }[];
	/** Unique constraints and indexes besides the primary key. */
	uniques: { name: string; columns: string[] }[];
}

/** Rows whose `columns` equal one of `tuples`. */
export interface Match {
	columns: string[];
	tuples: CellValue[][];
}

export interface CascadeIo {
	engine: PlatformId;
	/** Every foreign key of the database. */
	edges: FkEdge[];
	meta(schema: string, table: string): Promise<TableMeta>;
	/** At most `limit` rows matching `match`, `columns` of them (`*`: all); `more`: there were more. */
	rows(schema: string, table: string, columns: string[] | '*', match: Match, limit: number): Promise<{ columns: string[]; rows: CellValue[][]; more: boolean }>;
}

/** A statement as it runs: bind parameters, and the rows it must change (null: not checked). */
export interface RunStatement {
	sql: string;
	params: CellValue[];
	rows: number | null;
}

export interface BuiltPlan {
	plan: CascadePlan;
	run: RunStatement[];
}

/** Bind parameters per statement (SQL Server takes at most 2100). */
const CHUNK_PARAMS = 900;
const SAMPLE_ROWS = 5;
const SEP = String.fromCharCode(31);

class Refused extends Error {
	constructor(readonly refusal: CascadeRefusal) {
		super(refusal.code);
	}
}
const refuse = (code: CascadeRefusal['code'], values: CascadeRefusal['values'] = {}): never => {
	throw new Refused({ code, values });
};

const tk = (schema: string, table: string): string => `${schema}${SEP}${table}`;
const json = (values: CellValue[]): string => JSON.stringify(values);
const unique = <T>(items: T[]): T[] => [...new Set(items)];
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function chunks<T>(items: T[], width: number): T[][] {
	const size = Math.max(1, Math.floor(CHUNK_PARAMS / Math.max(1, width)));
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

/** Distinct tuples without NULLs (a key with a NULL references nothing), in a stable order. */
function distinctTuples(tuples: CellValue[][]): CellValue[][] {
	const map = new Map<string, CellValue[]>();
	for (const t of tuples) if (t.every(v => v !== null && v !== undefined)) map.set(json(t), t);
	return [...map.entries()].sort(([a], [b]) => byText(a, b)).map(([, t]) => t);
}

function planner(io: CascadeIo) {
	const { engine } = io;
	const edges = [...io.edges].sort((a, b) => byText(a.id, b.id));
	const label = (schema: string, table: string): string => (dialectOf(engine) === 'sqlite' ? table : `${schema}.${table}`);
	const metas = new Map<string, Promise<TableMeta>>();
	const meta = (schema: string, table: string): Promise<TableMeta> => {
		const key = tk(schema, table);
		if (!metas.has(key)) metas.set(key, io.meta(schema, table));
		return metas.get(key)!;
	};
	const incoming = (m: { schema: string; table: string }): FkEdge[] => edges.filter(e => e.parentSchema === m.schema && e.parentTable === m.table);
	const outgoing = (m: { schema: string; table: string }): FkEdge[] => edges.filter(e => e.childSchema === m.schema && e.childTable === m.table);
	/** Columns read of a table's rows: its key and every column of a foreign key in or out. */
	const needed = (m: TableMeta): string[] => unique([...m.primaryKey, ...incoming(m).flatMap(e => e.parentColumns), ...outgoing(m).flatMap(e => e.childColumns)]);
	let fetched = 0;
	/** All rows matching the tuples, read in chunks; refused beyond the row limit. */
	async function fetchAll(m: TableMeta, columns: string[], matchColumns: string[], tuples: CellValue[][]): Promise<CellValue[][]> {
		const out: CellValue[][] = [];
		for (const chunk of chunks(tuples, matchColumns.length)) {
			const read = await io.rows(m.schema, m.table, columns, { columns: matchColumns, tuples: chunk }, MAX_CASCADE_ROWS);
			if (read.more || fetched + read.rows.length > MAX_CASCADE_ROWS * 2) refuse('tooManyRows', { n: MAX_CASCADE_ROWS });
			fetched += read.rows.length;
			out.push(...read.rows);
		}
		return out;
	}
	async function sample(m: TableMeta, match: Match): Promise<CascadeGroup['sample']> {
		const first = match.tuples.slice(0, 50);
		if (!first.length) return { columns: [], rows: [] };
		const read = await io.rows(m.schema, m.table, '*', { columns: match.columns, tuples: first }, SAMPLE_ROWS);
		return { columns: read.columns, rows: read.rows };
	}
	const q = (c: string): string => quoteIdent(engine, c);
	const name = (m: { schema: string; table: string }): string => qualifiedName(engine, m.schema, m.table);
	const where = (match: Match, params: CellValue[]): string => matchCondition(engine, match, params);
	const pick = (columns: string[], row: CellValue[], wanted: string[]): CellValue[] => wanted.map(c => row[columns.indexOf(c)] ?? null);

	return { engine, edges, label, meta, incoming, needed, fetchAll, sample, q, name, where, pick };
}

const choicesOf = (e: FkEdge): DeleteChoice[] => ['delete', ...(e.nullable ? (['null'] as const) : []), ...(e.onDelete === 'setDefault' ? (['default'] as const) : [])];
const defaultChoice = (e: FkEdge): DeleteChoice => (e.onDelete === 'setNull' && e.nullable ? 'null' : e.onDelete === 'setDefault' ? 'default' : 'delete');
const edgeInfo = (e: FkEdge): CascadeGroup['edge'] => ({
	id: e.id,
	name: e.name,
	childColumns: e.childColumns,
	parentSchema: e.parentSchema,
	parentTable: e.parentTable,
	parentColumns: e.parentColumns,
	onDelete: e.onDelete,
	onUpdate: e.onUpdate,
	nullable: e.nullable,
});

/** Strongly connected parts of `graph` (node → nodes it waits for), each after the parts it waits for. */
function components(nodes: string[], graph: Map<string, Set<string>>): string[][] {
	const index = new Map<string, number>();
	const low = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const out: string[][] = [];
	let counter = 0;
	for (const start of nodes) {
		if (index.has(start)) continue;
		const work: { node: string; next: string[]; i: number }[] = [];
		const enter = (node: string): void => {
			index.set(node, counter);
			low.set(node, counter++);
			stack.push(node);
			onStack.add(node);
			work.push({ node, next: [...(graph.get(node) ?? [])].filter(n => n !== node), i: 0 });
		};
		enter(start);
		while (work.length) {
			const frame = work[work.length - 1];
			if (frame.i < frame.next.length) {
				const next = frame.next[frame.i++];
				if (!index.has(next)) enter(next);
				else if (onStack.has(next)) low.set(frame.node, Math.min(low.get(frame.node)!, index.get(next)!));
				continue;
			}
			work.pop();
			const parent = work[work.length - 1];
			if (parent) low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!));
			if (low.get(frame.node) === index.get(frame.node)) {
				const part: string[] = [];
				let n: string;
				do {
					n = stack.pop()!;
					onStack.delete(n);
					part.push(n);
				} while (n !== frame.node);
				out.push(part);
			}
		}
	}
	return out;
}

interface TableRows {
	meta: TableMeta;
	columns: string[];
	/** Row id (key as JSON) → values in `columns` order. */
	rows: Map<string, CellValue[]>;
}

/** Deleting rows of a table with everything that references them. */
export async function planDelete(io: CascadeIo, request: { schema: string; table: string; keys: RowKey[]; choices: Record<string, DeleteChoice> }): Promise<BuiltPlan> {
	const p = planner(io);
	const root = await p.meta(request.schema, request.table);
	if (!root.primaryKey.length) refuse('noPrimaryKey', { table: p.label(root.schema, root.table) });
	if (!request.keys.length) refuse('noRows');
	if (request.keys.length > MAX_CASCADE_KEYS) refuse('tooManyKeys', { n: MAX_CASCADE_KEYS });
	const rootTuples = request.keys.map(k => root.primaryKey.map(c => k[c] ?? null));
	if (rootTuples.some(t => t.some(v => v === null))) refuse('nullKey');
	const keys = distinctTuples(rootTuples);

	const tables = new Map<string, TableRows>();
	const tableOf = (m: TableMeta): TableRows => {
		const key = tk(m.schema, m.table);
		if (!tables.has(key)) tables.set(key, { meta: m, columns: p.needed(m), rows: new Map() });
		return tables.get(key)!;
	};
	const rowId = (t: TableRows, values: CellValue[]): string => json(t.meta.primaryKey.length ? p.pick(t.columns, values, t.meta.primaryKey) : values);
	const node = (t: TableRows, id: string): string => `${tk(t.meta.schema, t.meta.table)}${SEP}${id}`;

	const rootRows = tableOf(root);
	const found = await p.fetchAll(root, rootRows.columns, root.primaryKey, keys);
	for (const values of found) rootRows.rows.set(rowId(rootRows, values), values);
	if (rootRows.rows.size < keys.length) refuse('rowMissing', { n: keys.length - rootRows.rows.size });

	/** Rows that go: node → { table, row id }. */
	const deleting = new Map<string, { table: TableRows; id: string }>();
	/** Node → nodes that must be deleted before it (the rows referencing it). */
	const waits = new Map<string, Set<string>>();
	const groups = new Map<string, { edge: FkEdge; depth: number; ids: Set<string>; action: GroupAction; choice: DeleteChoice; match: Match; child: TableRows }>();
	/** Tables without a primary key are deleted by the key they were reached over. */
	const keyless: { table: TableRows; match: Match; action: 'delete' | 'null'; edge: FkEdge }[] = [];

	let frontier = new Map<string, string[]>([[tk(root.schema, root.table), [...rootRows.rows.keys()]]]);
	for (const id of rootRows.rows.keys()) deleting.set(node(rootRows, id), { table: rootRows, id });
	let depth = 0;
	while (frontier.size) {
		const next = new Map<string, Set<string>>();
		for (const [key, ids] of [...frontier.entries()].sort(([a], [b]) => byText(a, b))) {
			const parent = tables.get(key)!;
			for (const edge of p.incoming(parent.meta)) {
				const byTuple = new Map<string, string>();
				for (const id of ids) byTuple.set(json(p.pick(parent.columns, parent.rows.get(id)!, edge.parentColumns)), id);
				const tuples = distinctTuples(ids.map(id => p.pick(parent.columns, parent.rows.get(id)!, edge.parentColumns)));
				if (!tuples.length) continue;
				const childMeta = await p.meta(edge.childSchema, edge.childTable);
				const child = tableOf(childMeta);
				const rows = await p.fetchAll(childMeta, child.columns, edge.childColumns, tuples);
				if (!rows.length) continue;
				const requested = request.choices[edge.id];
				const choice = requested && choicesOf(edge).includes(requested) ? requested : defaultChoice(edge);
				const action: GroupAction = choice === 'delete' ? 'delete' : choice === 'default' ? 'dbDefault' : edge.onDelete === 'setNull' ? 'dbNull' : 'null';
				const keyed = childMeta.primaryKey.length > 0;
				if (!keyed && (action === 'delete' || action === 'null')) {
					// Followed further, a row would have to be told apart from others; leaves are deleted by the key.
					if (action === 'delete' && p.incoming(childMeta).length) refuse('noPrimaryKey', { table: p.label(childMeta.schema, childMeta.table) });
					keyless.push({ table: child, match: { columns: edge.childColumns, tuples }, action, edge });
				}
				const group = groups.get(edge.id) ?? { edge, depth: depth + 1, ids: new Set<string>(), action, choice, match: { columns: edge.childColumns, tuples }, child };
				groups.set(edge.id, group);
				for (const values of rows) {
					const id = rowId(child, values);
					const isNew = !child.rows.has(id);
					if (isNew) child.rows.set(id, values);
					group.ids.add(id);
					if (action !== 'delete' || !keyed) continue;
					const target = byTuple.get(json(p.pick(child.columns, values, edge.childColumns)));
					const childNode = node(child, id);
					if (target !== undefined) {
						const parentNode = node(parent, target);
						if (!waits.has(parentNode)) waits.set(parentNode, new Set());
						waits.get(parentNode)!.add(childNode);
					}
					if (!deleting.has(childNode)) {
						if (depth + 1 > MAX_CASCADE_DEPTH) refuse('tooDeep', { n: MAX_CASCADE_DEPTH, table: p.label(childMeta.schema, childMeta.table) });
						deleting.set(childNode, { table: child, id });
						const childKey = tk(childMeta.schema, childMeta.table);
						if (!next.has(childKey)) next.set(childKey, new Set());
						next.get(childKey)!.add(id);
					}
				}
				const total = [...tables.values()].reduce((n, t) => n + t.rows.size, 0);
				if (total > MAX_CASCADE_ROWS) refuse('tooManyRows', { n: MAX_CASCADE_ROWS });
			}
		}
		frontier = new Map([...next.entries()].map(([k, ids]) => [k, [...ids].sort(byText)]));
		depth++;
	}

	const run: RunStatement[] = [];
	const notes: CascadePlan['notes'] = [];
	// Detaching first: those rows stay, their references are set to NULL.
	for (const group of [...groups.values()].filter(g => g.action === 'null')) {
		const { edge, child } = group;
		if (!child.meta.primaryKey.length) continue;
		const ids = [...group.ids].filter(id => !deleting.has(node(child, id))).sort(byText);
		const set = edge.childColumns.map(c => `${p.q(c)} = NULL`).join(', ');
		for (const part of chunks(ids, child.meta.primaryKey.length)) {
			const params: CellValue[] = [];
			const tuples = part.map(id => JSON.parse(id) as CellValue[]);
			run.push({ sql: `update ${p.name(child.meta)} set ${set} where ${p.where({ columns: child.meta.primaryKey, tuples }, params)}`, params, rows: part.length });
		}
	}
	for (const k of keyless.filter(k => k.action === 'null')) {
		for (const part of chunks(k.match.tuples, k.match.columns.length)) {
			const params: CellValue[] = [];
			run.push({ sql: `update ${p.name(k.table.meta)} set ${k.edge.childColumns.map(c => `${p.q(c)} = NULL`).join(', ')} where ${p.where({ columns: k.match.columns, tuples: part }, params)}`, params, rows: null });
		}
	}
	for (const k of keyless.filter(k => k.action === 'delete')) {
		for (const part of chunks(k.match.tuples, k.match.columns.length)) {
			const params: CellValue[] = [];
			run.push({ sql: `delete from ${p.name(k.table.meta)} where ${p.where({ columns: k.match.columns, tuples: part }, params)}`, params, rows: null });
		}
	}

	// Children before parents: tables in the order of their keys; inside a table that references itself
	// (or tables referencing each other) layers of the rows, and rows referencing each other share one.
	const nodes = [...deleting.keys()].sort(byText);
	const tableKeyOf = (n: string): string => tk(deleting.get(n)!.table.meta.schema, deleting.get(n)!.table.meta.table);
	const tableWaits = new Map<string, Set<string>>();
	for (const [parent, children] of waits) for (const c of children) tableWaits.set(tableKeyOf(parent), (tableWaits.get(tableKeyOf(parent)) ?? new Set()).add(tableKeyOf(c)));
	const tableParts = components(unique(nodes.map(tableKeyOf)).sort(byText), tableWaits);
	let deferAll = false;
	const deletes: RunStatement[] = [];
	for (const tablePart of tableParts) {
		const inPart = new Set(tablePart);
		const partNodes = nodes.filter(n => inPart.has(tableKeyOf(n)));
		const local = new Map([...waits].filter(([n]) => inPart.has(tableKeyOf(n))).map(([n, cs]) => [n, new Set([...cs].filter(c => inPart.has(tableKeyOf(c))))]));
		const parts = components(partNodes, local);
		const layerOf = new Map<string, number>();
		const partOf = new Map<string, number>();
		parts.forEach((part, i) => part.forEach(n => partOf.set(n, i)));
		parts.forEach((part, i) => {
			let layer = 0;
			for (const n of part) for (const c of local.get(n) ?? []) if (partOf.get(c) !== i) layer = Math.max(layer, (layerOf.get(c) ?? 0) + 1);
			for (const n of part) layerOf.set(n, layer);
			if (part.length > 1 && new Set(part.map(tableKeyOf)).size > 1) {
				if (dialectOf(p.engine) !== 'sqlite') refuse('dataCycle', { tables: unique(part.map(n => p.label(deleting.get(n)!.table.meta.schema, deleting.get(n)!.table.meta.table))).join(', ') });
				deferAll = true;
			}
		});
		const layers = new Map<number, Map<string, { table: TableRows; ids: string[] }>>();
		for (const n of partNodes) {
			const { table, id } = deleting.get(n)!;
			const layer = layerOf.get(n) ?? 0;
			if (!layers.has(layer)) layers.set(layer, new Map());
			const byTable = layers.get(layer)!;
			const key = tableKeyOf(n);
			if (!byTable.has(key)) byTable.set(key, { table, ids: [] });
			byTable.get(key)!.ids.push(id);
		}
		for (const layer of [...layers.keys()].sort((a, b) => a - b)) {
			for (const [, { table, ids }] of [...layers.get(layer)!.entries()].sort(([a], [b]) => byText(a, b))) {
				for (const part of chunks(ids.sort(byText), table.meta.primaryKey.length)) {
					const params: CellValue[] = [];
					const tuples = part.map(id => JSON.parse(id) as CellValue[]);
					deletes.push({ sql: `delete from ${p.name(table.meta)} where ${p.where({ columns: table.meta.primaryKey, tuples }, params)}`, params, rows: part.length });
				}
			}
		}
	}
	if (deferAll) {
		run.unshift({ sql: 'pragma defer_foreign_keys = on', params: [], rows: null });
		notes.push({ code: 'sqliteDefer' });
	}
	run.push(...deletes);
	if ([...groups.values()].some(g => g.action === 'delete' && g.edge.onDelete === 'cascade')) notes.push({ code: 'cascadeExplicit' });

	const cascadeGroups: CascadeGroup[] = [{ schema: root.schema, table: root.table, depth: 0, rows: rootRows.rows.size, action: 'delete', sample: await p.sample(root, { columns: root.primaryKey, tuples: keys }) }];
	for (const g of [...groups.values()].sort((a, b) => a.depth - b.depth || byText(a.edge.id, b.edge.id))) {
		cascadeGroups.push({ schema: g.child.meta.schema, table: g.child.meta.table, depth: g.depth, edge: edgeInfo(g.edge), rows: g.ids.size, action: g.action, choices: choicesOf(g.edge), sample: await p.sample(g.child.meta, g.match) });
	}
	const totals: CascadePlan['totals'] = [];
	for (const t of tables.values()) {
		const deleted = [...t.rows.keys()].filter(id => deleting.has(node(t, id))).length + keyless.filter(k => k.table === t && k.action === 'delete').reduce((n, k) => n + (groups.get(k.edge.id)?.ids.size ?? 0), 0);
		const detached = new Set([...groups.values()].filter(g => g.child === t && g.action !== 'delete').flatMap(g => [...g.ids].filter(id => !deleting.has(node(t, id)))));
		if (deleted) totals.push({ schema: t.meta.schema, table: t.meta.table, rows: deleted, action: 'delete' });
		if (detached.size) totals.push({ schema: t.meta.schema, table: t.meta.table, rows: detached.size, action: 'null' });
	}
	return { plan: { kind: 'delete', groups: cascadeGroups, statements: [], totals, transactional: true, notes }, run };
}

interface KeyNode {
	meta: TableMeta;
	depth: number;
	edge?: FkEdge;
	columns: string[];
	rows: CellValue[][];
	/** How its rows are found by their old values. */
	match: Match;
	changed: Map<string, { from: CellValue; to: CellValue }>;
	children: KeyNode[];
	handling?: GroupAction;
}

/** A new primary key for one row, carried into every row that references it. */
export async function planKeyUpdate(io: CascadeIo, request: { schema: string; table: string; key: RowKey; values: RowKey }): Promise<BuiltPlan> {
	const p = planner(io);
	const dialect = dialectOf(p.engine);
	const root = await p.meta(request.schema, request.table);
	const pk = root.primaryKey;
	if (!pk.length) refuse('noPrimaryKey', { table: p.label(root.schema, root.table) });
	const before = pk.map(c => request.key[c] ?? null);
	const after = pk.map(c => (c in request.values ? (request.values[c] ?? null) : (request.key[c] ?? null)));
	if (before.some(v => v === null) || after.some(v => v === null)) refuse('nullKey');
	const changed = new Map(pk.flatMap((c, i) => (before[i] !== after[i] ? [[c, { from: before[i], to: after[i] }] as const] : [])));
	if (!changed.size) refuse('nothingChanged');

	const rootColumns = p.needed(root);
	const rootRows = await p.fetchAll(root, rootColumns, pk, [before]);
	if (rootRows.length !== 1) refuse('rowMissing', { n: 1 });
	if ((await p.fetchAll(root, pk, pk, [after])).length) refuse('keyExists', { table: p.label(root.schema, root.table) });

	const top: KeyNode = { meta: root, depth: 0, columns: rootColumns, rows: rootRows, match: { columns: pk, tuples: [before] }, changed, children: [] };
	const queue: KeyNode[] = [top];
	let total = 1;
	while (queue.length) {
		const n = queue.shift()!;
		for (const edge of p.incoming(n.meta)) {
			if (!edge.parentColumns.some(c => n.changed.has(c))) continue;
			const tuples = distinctTuples(n.rows.map(r => p.pick(n.columns, r, edge.parentColumns)));
			if (!tuples.length) continue;
			const childMeta = await p.meta(edge.childSchema, edge.childTable);
			const columns = p.needed(childMeta);
			const rows = await p.fetchAll(childMeta, columns, edge.childColumns, tuples);
			if (!rows.length) continue;
			if (n.depth + 1 > MAX_CASCADE_DEPTH) refuse('tooDeep', { n: MAX_CASCADE_DEPTH, table: p.label(childMeta.schema, childMeta.table) });
			total += rows.length;
			if (total > MAX_CASCADE_ROWS) refuse('tooManyRows', { n: MAX_CASCADE_ROWS });
			const childChanged = new Map<string, { from: CellValue; to: CellValue }>();
			edge.parentColumns.forEach((c, i) => {
				const change = n.changed.get(c);
				if (change) childChanged.set(edge.childColumns[i], change);
			});
			const child: KeyNode = { meta: childMeta, depth: n.depth + 1, edge, columns, rows: [...rows].sort((a, b) => byText(json(a), json(b))), match: { columns: edge.childColumns, tuples }, changed: childChanged, children: [] };
			n.children.push(child);
			queue.push(child);
		}
	}
	const all: KeyNode[] = [];
	const walk = (n: KeyNode): void => void (all.push(n), n.children.forEach(walk));
	walk(top);

	// An identity column can't be updated in place (SQL Server never, PostgreSQL GENERATED ALWAYS).
	const fixedIdentity = (n: KeyNode): string | undefined => n.meta.columns.find(c => n.changed.has(c.name) && (c.identity === 'yes' || c.identity === 'always'))?.name;
	for (const n of all.slice(1)) if (fixedIdentity(n)) refuse('identity', { table: p.label(n.meta.schema, n.meta.table), column: fixedIdentity(n)! });
	const forced = !!fixedIdentity(top);
	const copyMemo = new Map<KeyNode, boolean>();
	/** Updating its rows in place would break a reference the database does not carry along itself. */
	const needsCopy = (n: KeyNode): boolean => {
		if (!copyMemo.has(n))
			copyMemo.set(
				n,
				n.children.some(c => c.edge!.onUpdate !== 'cascade' || needsCopy(c)),
			);
		return copyMemo.get(n)!;
	};
	// RESTRICT is checked right away, also where the other checks wait for the commit.
	const deferrable = all.slice(1).every(n => n.edge!.onUpdate === 'cascade' || (n.edge!.onUpdate !== 'restrict' && (dialect === 'sqlite' || n.edge!.deferrable)));
	let strategy: KeyStrategy;
	if (!forced && !needsCopy(top)) strategy = 'cascade';
	else if (!forced && (dialect === 'sqlite' || dialect === 'postgres') && deferrable) strategy = 'deferred';
	else strategy = 'copy';

	const handle = (n: KeyNode, parent: GroupAction | null): void => {
		if (strategy === 'copy') n.handling = parent === null || parent === 'copy' ? (parent === null || needsCopy(n) ? 'copy' : 'update') : 'cascaded';
		else n.handling = parent === null ? 'update' : n.edge!.onUpdate === 'cascade' ? 'cascaded' : 'update';
		n.children.forEach(c => handle(c, n.handling!));
	};
	handle(top, null);

	const notes: CascadePlan['notes'] = [];
	const run: RunStatement[] = [];
	if (strategy === 'deferred') {
		const explicit = all.slice(1).filter(n => n.handling === 'update');
		if (dialect === 'sqlite') {
			run.push({ sql: 'pragma defer_foreign_keys = on', params: [], rows: null });
			notes.push({ code: 'sqliteDefer' });
		} else if (explicit.length) {
			const names = unique(explicit.map(n => `${p.q(n.edge!.childSchema)}.${p.q(n.edge!.name)}`));
			run.push({ sql: `set constraints ${names.join(', ')} deferred`, params: [], rows: null });
			notes.push({ code: 'deferred', values: { n: names.length } });
		}
	}
	if (strategy === 'copy') {
		const copies = all.filter(n => n.handling === 'copy');
		const seen = new Set<string>();
		for (const n of copies) {
			const key = tk(n.meta.schema, n.meta.table);
			if (seen.has(key)) refuse('manyPaths', { table: p.label(n.meta.schema, n.meta.table) });
			seen.add(key);
			// The copy exists next to the old row for a moment: no unique key may stay the same.
			const keys = [...(n.meta.primaryKey.length ? [{ name: 'PRIMARY KEY', columns: n.meta.primaryKey }] : []), ...n.meta.uniques];
			const clash = keys.find(u => !u.columns.some(c => n.changed.has(c)));
			if (clash) refuse('uniqueConflict', { table: p.label(n.meta.schema, n.meta.table), constraint: clash.name, columns: clash.columns.join(', ') });
		}
		notes.push({ code: 'copyTriggers' });
		if (dialect === 'sqlserver' && copies.some(n => n.meta.columns.some(c => c.identity))) notes.push({ code: 'identityInsert' });
	}

	const set = (n: KeyNode, params: CellValue[]): string =>
		[...n.changed.entries()]
			.sort(([a], [b]) => byText(a, b))
			.map(([c, v]) => {
				params.push(v.to);
				return `${p.q(c)} = ${placeholder(p.engine, params.length)}`;
			})
			.join(', ');
	const emit = (n: KeyNode): void => {
		if (n.handling === 'update') {
			for (const part of chunks(n.match.tuples, n.match.columns.length + n.changed.size)) {
				const params: CellValue[] = [];
				const assignments = set(n, params);
				const count = n.rows.filter(r => part.some(t => json(t) === json(p.pick(n.columns, r, n.match.columns)))).length;
				run.push({ sql: `update ${p.name(n.meta)} set ${assignments} where ${p.where({ columns: n.match.columns, tuples: part }, params)}`, params, rows: count });
			}
		}
		if (n.handling === 'copy') {
			// Identity columns count as generated for editing rows, but the copy keeps their values.
			const columns = n.meta.columns.filter(c => !c.generated || c.identity);
			// SQL Server: IDENTITY_INSERT in the same batch, so it ends with it (also when the insert fails).
			const identity = dialect === 'sqlserver' && n.meta.columns.some(c => c.identity);
			const [before, after] = identity ? [`set identity_insert ${p.name(n.meta)} on; `, `; set identity_insert ${p.name(n.meta)} off`] : ['', ''];
			for (const part of chunks(n.match.tuples, n.match.columns.length + n.changed.size)) {
				const params: CellValue[] = [];
				const values = columns
					.map(c => {
						const change = n.changed.get(c.name);
						if (!change) return p.q(c.name);
						params.push(change.to);
						const ph = placeholder(p.engine, params.length);
						return dialect === 'postgres' ? `cast(${ph} as ${c.type})` : ph;
					})
					.join(', ');
				const overriding = dialect === 'postgres' && n.meta.columns.some(c => c.identity === 'always') ? ' overriding system value' : '';
				const count = n.rows.filter(r => part.some(t => json(t) === json(p.pick(n.columns, r, n.match.columns)))).length;
				run.push({
					sql: `${before}insert into ${p.name(n.meta)} (${columns.map(c => p.q(c.name)).join(', ')})${overriding} select ${values} from ${p.name(n.meta)} where ${p.where({ columns: n.match.columns, tuples: part }, params)}${after}`,
					params,
					rows: count,
				});
			}
		}
		n.children.forEach(emit);
		if (n.handling === 'copy') {
			for (const part of chunks(n.match.tuples, n.match.columns.length)) {
				const params: CellValue[] = [];
				const count = n.rows.filter(r => part.some(t => json(t) === json(p.pick(n.columns, r, n.match.columns)))).length;
				run.push({ sql: `delete from ${p.name(n.meta)} where ${p.where({ columns: n.match.columns, tuples: part }, params)}`, params, rows: count });
			}
		}
	};
	emit(top);

	const groups: CascadeGroup[] = [];
	for (const n of all) {
		groups.push({
			schema: n.meta.schema,
			table: n.meta.table,
			depth: n.depth,
			...(n.edge ? { edge: edgeInfo(n.edge) } : {}),
			rows: n.rows.length,
			action: n.handling!,
			changes: [...n.changed.entries()].map(([column, v]) => ({ column, ...v })),
			sample: await p.sample(n.meta, n.match),
		});
	}
	const totals = new Map<string, CascadePlan['totals'][number]>();
	for (const n of all) {
		const key = tk(n.meta.schema, n.meta.table);
		const t = totals.get(key) ?? { schema: n.meta.schema, table: n.meta.table, rows: 0, action: 'update' as const };
		t.rows += n.rows.length;
		totals.set(key, t);
	}
	return { plan: { kind: 'updateKey', groups, statements: [], totals: [...totals.values()], strategy, transactional: true, notes }, run };
}

/** The plan for a request, or why there is none; `statements` with their values written in. */
export async function buildPlan(io: CascadeIo, request: CascadeRequest): Promise<BuiltPlan> {
	try {
		const built = request.kind === 'delete' ? await planDelete(io, request) : await planKeyUpdate(io, request);
		built.plan.statements = built.run.map(s => ({ sql: `${inlineParams(io.engine, s.sql, s.params)};`, rows: s.rows }));
		return built;
	} catch (err) {
		if (!(err instanceof Refused)) throw err;
		return { plan: { kind: request.kind, groups: [], statements: [], totals: [], transactional: true, notes: [], refusal: err.refusal }, run: [] };
	}
}
