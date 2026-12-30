import { v2 } from '@google-cloud/bigtable-api';
import { grpc } from 'google-gax';
import type { Connection, SchemaInfo, TableDetails } from '../../shared/ipc';
import {
	BT_COUNT_MAX,
	BT_LIST_MAX,
	BT_ROW_CELLS_MAX,
	BT_VALUE_MAX,
	btBytes,
	btText,
	type BigtableRequest,
	type BigtableResponse,
	type BtAttention,
	type BtCell,
	type BtCluster,
	type BtFamily,
	type BtInstanceInfo,
	type BtRange,
	type BtRow,
	type BtRowSummary,
} from '../../shared/bigtable';
import { param, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Google Cloud Bigtable through its generated gRPC clients (@google-cloud/bigtable-api, only google-gax
 * underneath: no OpenTelemetry or monitoring like the full @google-cloud/bigtable). Instances are the
 * explorer's schemas, tables its tables; rows are read with ReadRows (chunks merged here), written
 * with MutateRow, prefixes deleted with DropRowRange after counting. Bigtable has no query language
 * in tystie: the browser (shared/bigtable) is the way to the data.
 *
 * Logs in with the Google account (application default credentials), a service account key (JSON,
 * kept in the vault) or not at all for the emulator (its host in a field or BIGTABLE_EMULATOR_HOST).
 * The emulator has no instance admin API: there the instance comes from the connection.
 */

const DEFAULT_EMULATOR = 'localhost:8086';
const DEFAULT_EMULATOR_INSTANCE = 'tystie';
/** Tables whose families are read one by one at most, where the list leaves them out. */
const FAMILY_LOOKUPS = 100;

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

/** gRPC errors as one line, with the hints that help most. */
function explain(err: unknown): Error {
	const e = err as { code?: number; details?: string; message?: string };
	const message = (e.details || e.message || String(err)).replace(/^\d+ [A-Z_]+: /, '');
	if (e.code === 5) return new Error(`Not found: ${message}`);
	if (e.code === 7) return new Error(`Permission denied: ${message}`);
	if (e.code === 16) return new Error('The login was not accepted. Check the service account key or run gcloud auth application-default login');
	if (e.code === 14) return new Error(`Bigtable could not be reached: ${message}`);
	if (e.code === 4) return new Error('Bigtable did not answer in time');
	return new Error(message);
}

const bytesOf = (v: unknown): Buffer => (Buffer.isBuffer(v) ? v : v instanceof Uint8Array ? Buffer.from(v) : typeof v === 'string' ? Buffer.from(v, 'base64') : Buffer.alloc(0));
const numberOf = (v: unknown): number => {
	const n = Number(typeof v === 'object' && v !== null && 'toString' in v ? String(v) : v);
	return Number.isFinite(n) ? n : 0;
};
/** The id at the end of a resource name (`projects/p/instances/i` → `i`). */
const lastPart = (name: string | null | undefined): string => (name ?? '').split('/').pop() ?? '';

interface Duration {
	seconds?: unknown;
	nanos?: number;
}
interface GcRule {
	maxNumVersions?: number;
	maxAge?: Duration | null;
	intersection?: { rules?: GcRule[] } | null;
	union?: { rules?: GcRule[] } | null;
	rule?: string;
}
function durationText(d: Duration | null | undefined): string {
	const s = numberOf(d?.seconds);
	if (s % 86400 === 0 && s) return `${s / 86400}d`;
	if (s % 3600 === 0 && s) return `${s / 3600}h`;
	return `${s}s`;
}
/** A garbage collection rule in words. */
export function gcRuleText(rule: GcRule | null | undefined): string {
	if (!rule) return 'never';
	const kind = rule.rule ?? (rule.maxNumVersions ? 'maxNumVersions' : rule.maxAge ? 'maxAge' : rule.intersection ? 'intersection' : rule.union ? 'union' : '');
	if (kind === 'maxNumVersions') return `max ${rule.maxNumVersions} version${rule.maxNumVersions === 1 ? '' : 's'}`;
	if (kind === 'maxAge') return `max age ${durationText(rule.maxAge)}`;
	if (kind === 'intersection') return (rule.intersection?.rules ?? []).map(gcRuleText).join(' and ') || 'never';
	if (kind === 'union') return (rule.union?.rules ?? []).map(gcRuleText).join(' or ') || 'never';
	return 'never';
}

/** A rule's parts for the UI (see BtFamily.gc): one level of intersection or union, deeper nesting is `complex`. */
export function gcParts(rule: GcRule | null | undefined): BtFamily['gc'] {
	const out: BtFamily['gc'] = { versions: null, ageSeconds: null, join: null, complex: false };
	const one = (r: GcRule): boolean => {
		if (r.maxNumVersions) out.versions = r.maxNumVersions;
		else if (r.maxAge) out.ageSeconds = numberOf(r.maxAge.seconds);
		else return false;
		return true;
	};
	if (!rule) return out;
	const nested = rule.intersection?.rules ?? rule.union?.rules;
	if (nested && (rule.rule === 'intersection' || rule.rule === 'union' || (!rule.rule && !rule.maxNumVersions && !rule.maxAge))) {
		out.join = rule.intersection ? 'and' : 'or';
		for (const r of nested) if (!one(r)) out.complex = true;
		if (nested.length > 2) out.complex = true;
		return out;
	}
	one(rule);
	return out;
}

/** The keys after `key` in byte order start here: the key itself with a 0 byte added. */
const after = (key: Buffer): Buffer => Buffer.concat([key, Buffer.from([0])]);
/** The first key that no longer starts with `prefix` (empty: none, the prefix is all 0xff). */
export function prefixEnd(prefix: Buffer): Buffer {
	const end = Buffer.from(prefix);
	for (let i = end.length - 1; i >= 0; i--) {
		if (end[i] < 0xff) {
			end[i]++;
			return end.subarray(0, i + 1);
		}
	}
	return Buffer.alloc(0);
}

/** A range of the browser as ReadRows' row set; `from` moves the start past a key already read. */
function rowSet(range: BtRange, from: Buffer | null): { rowRanges: Record<string, Buffer>[] } {
	let start: Buffer;
	let end: Buffer;
	if (range.prefix) {
		start = Buffer.from(btBytes(range.prefix));
		end = prefixEnd(start);
	} else {
		start = Buffer.from(btBytes(range.start));
		end = Buffer.from(btBytes(range.end));
	}
	if (from && Buffer.compare(from, start) >= 0) start = from;
	return { rowRanges: [{ ...(start.length ? { startKeyClosed: start } : {}), ...(end.length ? { endKeyOpen: end } : {}) }] };
}

interface RawCell {
	family: string;
	qualifier: Buffer;
	timestamp: number;
	value: Buffer[];
	size: number;
	labels: string[];
}
interface RawRow {
	key: Buffer;
	cells: RawCell[];
}

interface CellChunk {
	rowKey?: Buffer | Uint8Array | null;
	familyName?: { value?: string } | null;
	qualifier?: { value?: Buffer | Uint8Array } | null;
	timestampMicros?: unknown;
	labels?: string[];
	value?: Buffer | Uint8Array | null;
	valueSize?: number;
	resetRow?: boolean;
	commitRow?: boolean;
}

/**
 * Merges ReadRows' cell chunks into rows (the protocol splits rows and large values over chunks; a
 * chunk without family or qualifier continues the previous cell's). `keep` decides how much of a value
 * is kept (counting keeps nothing); `onRow` returns false to stop reading.
 */
class ChunkMerger {
	private row: RawRow | null = null;
	private cell: RawCell | null = null;
	private family: string = '';
	private qualifier: Buffer = Buffer.alloc(0);
	private inValue: boolean = false;

	constructor(
		private readonly onRow: (row: RawRow) => boolean,
		private readonly keepBytes: number,
	) {}

	/** False once onRow asked to stop. */
	push(chunk: CellChunk): boolean {
		if (chunk.resetRow) {
			this.row = null;
			this.cell = null;
			this.inValue = false;
			return true;
		}
		const key = chunk.rowKey ? bytesOf(chunk.rowKey) : Buffer.alloc(0);
		// The key comes with a row's first chunk (some servers, the emulator among them, repeat it on every chunk).
		if (key.length && (!this.row || !key.equals(this.row.key))) {
			this.row = { key, cells: [] };
			this.family = '';
			this.qualifier = Buffer.alloc(0);
		}
		if (!this.row) return true;
		if (!this.inValue) {
			if (chunk.familyName?.value) this.family = chunk.familyName.value;
			if (chunk.qualifier?.value) this.qualifier = bytesOf(chunk.qualifier.value);
			else if (chunk.familyName?.value) this.qualifier = Buffer.alloc(0);
			this.cell = { family: this.family, qualifier: this.qualifier, timestamp: numberOf(chunk.timestampMicros), value: [], size: 0, labels: chunk.labels ?? [] };
			if (this.family) this.row.cells.push(this.cell);
		}
		const piece = chunk.value ? bytesOf(chunk.value) : Buffer.alloc(0);
		if (this.cell) {
			const kept = this.cell.value.reduce((n, b) => n + b.length, 0);
			if (kept < this.keepBytes) this.cell.value.push(piece.subarray(0, this.keepBytes - kept));
			this.cell.size += piece.length;
		}
		this.inValue = (chunk.valueSize ?? 0) > 0;
		if (chunk.commitRow) {
			const done = this.row;
			this.row = null;
			this.cell = null;
			this.inValue = false;
			return this.onRow(done);
		}
		return true;
	}
}

type Filter = Record<string, unknown>;
const chain = (...filters: Filter[]): Filter => (filters.length === 1 ? filters[0] : { chain: { filters } });

export const bigtableDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const emulator = connection.auth === 'none';
		const key = connection.auth === 'password' ? serviceAccount(endpoint.password) : null;
		const emulatorHost = (param(connection, 'emulatorHost')?.trim() || process.env.BIGTABLE_EMULATOR_HOST?.trim() || DEFAULT_EMULATOR).replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
		const fixedInstance = param(connection, 'instance')?.trim() || (emulator ? DEFAULT_EMULATOR_INSTANCE : '');
		const appProfileId = param(connection, 'appProfile')?.trim() || undefined;
		const [emuHost, emuPort] = (() => {
			const m = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(emulatorHost);
			return [m?.[1] ?? 'localhost', Number(m?.[2] ?? 8086)];
		})();
		const options = {
			...(key ? { credentials: { client_email: key.client_email, private_key: key.private_key } } : {}),
			...(emulator ? { servicePath: emuHost, apiEndpoint: emuHost, port: emuPort, sslCreds: grpc.credentials.createInsecure() } : {}),
			...(key?.project_id ? { projectId: key.project_id } : {}),
		};
		const data = new v2.BigtableClient(options);
		const tableAdmin = new v2.BigtableTableAdminClient(options);
		const instanceAdmin = emulator ? null : new v2.BigtableInstanceAdminClient(options);
		const closeAll = async (): Promise<void> => {
			await Promise.allSettled([data.close(), tableAdmin.close(), instanceAdmin?.close()]);
		};

		let project = connection.database?.trim() || key?.project_id || (emulator ? 'tystie-test' : '');
		try {
			if (!project) project = await data.getProjectId();
		} catch {
			await closeAll();
			throw new Error('Enter the project, or set one for the Google login (gcloud config set project)');
		}
		const where = emulator ? `the emulator at ${emulatorHost}` : `project ${project}`;
		const instancePath = (instance: string): string => `projects/${project}/instances/${instance}`;
		const tablePath = (instance: string, table: string): string => `${instancePath(instance)}/tables/${table}`;
		const timeout = <T>(work: Promise<T>, ms: number = 20_000): Promise<T> =>
			Promise.race([work, new Promise<never>((_r, reject) => setTimeout(() => reject(new Error(`Bigtable did not answer within ${Math.round(ms / 1000)} seconds (${where})`)), ms))]);
		const call = async <T>(work: () => Promise<T>): Promise<T> => {
			try {
				return await timeout(work());
			} catch (err) {
				throw explain(err);
			}
		};

		/** The instances the explorer shows: the connection's one, or every instance of the project. */
		async function instances(): Promise<{ id: string; raw: Record<string, unknown> | null }[]> {
			if (fixedInstance || !instanceAdmin) return [{ id: fixedInstance, raw: null }];
			const [response] = await call(() => instanceAdmin.listInstances({ parent: `projects/${project}` }));
			const list = (response.instances ?? []) as Record<string, unknown>[];
			return list.map(i => ({ id: lastPart(i.name as string), raw: i })).sort((a, b) => a.id.localeCompare(b.id));
		}
		async function tablesOf(instance: string): Promise<{ name: string; families: BtFamily[] }[]> {
			const [tables] = await call(() => tableAdmin.listTables({ parent: instancePath(instance), view: 'SCHEMA_VIEW' }));
			const list = tables.map(t => ({ name: lastPart(t.name), families: familiesOf(t.columnFamilies as Record<string, { gcRule?: GcRule }> | null) })).sort((a, b) => a.name.localeCompare(b.name));
			// The emulator lists tables without their families: read from each table then (the first ones).
			if (list.length && list.every(t => !t.families.length)) await Promise.all(list.slice(0, FAMILY_LOOKUPS).map(async t => (t.families = await families(instance, t.name).catch(() => []))));
			return list;
		}
		const familiesOf = (map: Record<string, { gcRule?: GcRule | null }> | null | undefined): BtFamily[] =>
			Object.entries(map ?? {})
				.map(([name, f]) => ({ name, gcRule: gcRuleText(f?.gcRule), gc: gcParts(f?.gcRule) }))
				.sort((a, b) => a.name.localeCompare(b.name));
		async function families(instance: string, table: string): Promise<BtFamily[]> {
			const [t] = await call(() => tableAdmin.getTable({ name: tablePath(instance, table), view: 'SCHEMA_VIEW' }));
			return familiesOf(t.columnFamilies as Record<string, { gcRule?: GcRule }> | null);
		}

		/** Reads rows; `onRow` returns false to stop (the stream is cancelled then). */
		function readRows(instance: string, table: string, request: { rows: unknown; rowsLimit?: number; filter?: Filter }, keepBytes: number, onRow: (row: RawRow) => boolean, ms: number = 60_000): Promise<void> {
			return new Promise<void>((resolve, reject) => {
				let settled = false;
				const finish = (err?: unknown): void => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					if (err) reject(explain(err));
					else resolve();
				};
				const stream = data.readRows({
					tableName: tablePath(instance, table),
					...(appProfileId ? { appProfileId } : {}),
					rows: request.rows,
					...(request.rowsLimit ? { rowsLimit: request.rowsLimit } : {}),
					...(request.filter ? { filter: request.filter } : {}),
				} as never);
				const timer = setTimeout(() => {
					stream.cancel?.();
					finish(new Error(`Reading took longer than ${Math.round(ms / 1000)} seconds`));
				}, ms);
				const merger = new ChunkMerger(onRow, keepBytes);
				stream.on('data', (response: { chunks?: CellChunk[] }) => {
					if (settled) return;
					for (const chunk of response.chunks ?? []) {
						if (!merger.push(chunk)) {
							finish();
							stream.cancel?.();
							return;
						}
					}
				});
				stream.on('error', (err: { code?: number }) => (err?.code === 1 ? finish() : finish(err)));
				stream.on('end', () => finish());
			});
		}

		const cellOf = (c: RawCell): BtCell => {
			const value = Buffer.concat(c.value);
			return { family: c.family, qualifier: btText(c.qualifier), timestamp: c.timestamp, value: btText(value), bytes: c.size, truncated: c.size > value.length, ...(c.labels.length ? { labels: c.labels } : {}) };
		};

		async function listRows(instance: string, table: string, range: BtRange, from: string | null, limit: number): Promise<{ rows: BtRowSummary[]; more: boolean }> {
			const rows: BtRowSummary[] = [];
			const max = Math.max(1, Math.min(limit, BT_LIST_MAX));
			let more = false;
			// The latest version of each column, without values: keys and what they hold, cheaply.
			await readRows(instance, table, { rows: rowSet(range, from === null ? null : after(Buffer.from(btBytes(from)))), rowsLimit: max + 1, filter: chain({ cellsPerColumnLimitFilter: 1 }, { stripValueTransformer: true }) }, 0, row => {
				if (rows.length >= max) {
					more = true;
					return false;
				}
				rows.push({ key: btText(row.key), columns: row.cells.length, families: [...new Set(row.cells.map(c => c.family))], latest: row.cells.length ? Math.max(...row.cells.map(c => c.timestamp)) : null });
				return true;
			});
			return { rows, more };
		}

		async function readRow(instance: string, table: string, keyText: string, versions: number): Promise<BtRow | null> {
			const keyBytes = Buffer.from(btBytes(keyText));
			let found: BtRow | null = null;
			await readRows(instance, table, { rows: { rowKeys: [keyBytes] }, filter: chain({ cellsPerColumnLimitFilter: Math.max(1, Math.min(100, versions)) }, { cellsPerRowLimitFilter: BT_ROW_CELLS_MAX + 1 }) }, BT_VALUE_MAX, row => {
				const capped = row.cells.length > BT_ROW_CELLS_MAX;
				found = { key: btText(row.key), cells: row.cells.slice(0, BT_ROW_CELLS_MAX).map(cellOf), capped };
				return false;
			});
			return found;
		}

		async function count(instance: string, table: string, prefix: string, max: number = BT_COUNT_MAX): Promise<{ count: number; capped: boolean; keys?: Buffer[] }> {
			let n = 0;
			let capped = false;
			await readRows(
				instance,
				table,
				{ rows: rowSet({ prefix, start: '', end: '' }, null), filter: chain({ cellsPerRowLimitFilter: 1 }, { stripValueTransformer: true }) },
				0,
				() => {
					if (n >= max) {
						capped = true;
						return false;
					}
					n++;
					return true;
				},
				5 * 60_000,
			);
			return { count: n, capped };
		}

		async function mutate(instance: string, table: string, keyText: string, mutations: Record<string, unknown>[]): Promise<void> {
			await call(() => data.mutateRow({ tableName: tablePath(instance, table), ...(appProfileId ? { appProfileId } : {}), rowKey: Buffer.from(btBytes(keyText)), mutations } as never));
		}

		/** Deletes the rows of a prefix one by one (where DropRowRange is not allowed, e.g. without admin rights). */
		async function deleteRowByRow(instance: string, table: string, prefix: string, expected: number): Promise<number> {
			const keys: Buffer[] = [];
			await readRows(instance, table, { rows: rowSet({ prefix, start: '', end: '' }, null), filter: chain({ cellsPerRowLimitFilter: 1 }, { stripValueTransformer: true }) }, 0, row => {
				keys.push(row.key);
				return keys.length <= expected;
			});
			if (keys.length > expected) throw new Error('More rows than counted are there now. Count again before deleting');
			for (let i = 0; i < keys.length; i += 100) {
				const stream = data.mutateRows({ tableName: tablePath(instance, table), ...(appProfileId ? { appProfileId } : {}), entries: keys.slice(i, i + 100).map(rowKey => ({ rowKey, mutations: [{ deleteFromRow: {} }] })) } as never);
				await new Promise<void>((resolve, reject) => {
					stream.on('data', () => undefined);
					stream.on('end', () => resolve());
					stream.on('error', (err: unknown) => reject(explain(err)));
				});
			}
			return keys.length;
		}

		async function overview(): Promise<BigtableResponse> {
			const list = await instances();
			const attention: BtAttention[] = [];
			const infos: BtInstanceInfo[] = await Promise.all(
				list.map(async ({ id, raw }): Promise<BtInstanceInfo> => {
					const info: BtInstanceInfo = { id, displayName: id, state: '', type: '', clusters: [], tables: 0 };
					try {
						const tables = await tablesOf(id);
						info.tables = tables.length;
						for (const t of tables) if (!t.families.length) attention.push({ kind: 'noFamilies', tone: 'quiet', detail: `${id}/${t.name}` });
					} catch (err) {
						info.error = (err as Error).message;
						attention.push({ kind: 'unreadable', tone: 'quiet', detail: id });
					}
					if (!instanceAdmin) return info;
					try {
						const instance = raw ?? ((await call(() => instanceAdmin.getInstance({ name: instancePath(id) })))[0] as unknown as Record<string, unknown>);
						info.displayName = String(instance.displayName ?? id);
						info.state = String(instance.state ?? '');
						info.type = String(instance.type ?? '');
						const [clusters] = await call(() => instanceAdmin.listClusters({ parent: instancePath(id) }));
						info.clusters = ((clusters.clusters ?? []) as Record<string, unknown>[]).map((c): BtCluster => {
							const scaling = (c.clusterConfig as { clusterAutoscalingConfig?: { autoscalingLimits?: { minServeNodes?: number; maxServeNodes?: number }; autoscalingTargets?: { cpuUtilizationPercent?: number } } } | null)
								?.clusterAutoscalingConfig;
							return {
								id: lastPart(c.name as string),
								location: lastPart(c.location as string),
								state: String(c.state ?? ''),
								nodes: numberOf(c.serveNodes),
								storage: String(c.defaultStorageType ?? ''),
								autoscaling: scaling?.autoscalingLimits?.maxServeNodes
									? { min: numberOf(scaling.autoscalingLimits.minServeNodes), max: numberOf(scaling.autoscalingLimits.maxServeNodes), cpuTarget: scaling.autoscalingTargets?.cpuUtilizationPercent ?? null }
									: null,
							};
						});
						if (info.state && info.state !== 'READY') attention.push({ kind: 'instanceNotReady', tone: 'warn', detail: `${id} (${info.state})` });
						if (info.type === 'DEVELOPMENT') attention.push({ kind: 'development', tone: 'quiet', detail: id });
						for (const c of info.clusters) {
							if (c.state && c.state !== 'READY') attention.push({ kind: 'clusterNotReady', tone: c.state === 'DISABLED' ? 'danger' : 'warn', detail: `${id}/${c.id} (${c.state})` });
							if (c.autoscaling && c.nodes >= c.autoscaling.max) attention.push({ kind: 'atMaxNodes', tone: 'warn', detail: `${id}/${c.id} (${c.nodes})` });
						}
					} catch (err) {
						info.error = info.error ?? (err as Error).message;
					}
					return info;
				}),
			);
			return { op: 'overview', overview: { emulator, project, instances: infos, attention } };
		}

		// Proves the endpoint, the login and the instance (or the instance list) right away.
		try {
			const first = await instances();
			if (first[0]?.id) await tablesOf(first[0].id);
		} catch (err) {
			await closeAll();
			throw err;
		}

		const noSql = (): never => {
			throw new Error('Bigtable has no query language here. Open a table to browse its rows');
		};
		return {
			serverVersion: emulator ? `Bigtable emulator (${emulatorHost})` : `Cloud Bigtable · ${project}`,
			async ping() {
				const instance = fixedInstance || (await instances())[0]?.id;
				if (instance) await call(() => tableAdmin.listTables({ parent: instancePath(instance), view: 'NAME_ONLY', pageSize: 1 }, { autoPaginate: false }));
			},
			async listSchemas(): Promise<SchemaInfo[]> {
				const list = await instances();
				return Promise.all(
					list.map(async ({ id }) => {
						const tables = await tablesOf(id).catch(() => []);
						return { name: id, tables: tables.map(t => ({ name: t.name, kind: 'table' as const, rowEstimate: 0, sizeBytes: 0, note: t.families.map(f => f.name).join(', ') })) };
					}),
				);
			},
			listObjects: async () => [],
			async tableInfo(schema: string, table: string) {
				const list = await families(schema, table);
				return {
					kind: 'table',
					columns: [{ name: 'row_key', type: 'BYTES', nullable: false, hasDefault: false, generated: false }, ...list.map(f => ({ name: f.name, type: `family · ${f.gcRule}`, nullable: true, hasDefault: false, generated: false }))],
					primaryKey: ['row_key'],
				};
			},
			async diagram() {
				return { tables: [], relations: [] };
			},
			async tableDetails(schema: string, table: string): Promise<TableDetails> {
				const list = await families(schema, table);
				const ddl = [`# ${tablePath(schema, table)}`, ...list.map(f => `cbt createfamily ${table} ${f.name}  # gc: ${f.gcRule}`)].join('\n');
				return { foreignKeys: [], referencedBy: [], indexes: [{ name: 'row key', columns: ['row_key'], unique: true, primary: true, definition: 'lexicographic' }], constraints: [], triggers: [], ddl };
			},
			async columnCatalog() {
				return {};
			},
			query: async () => noSql(),
			async bigtable(request: BigtableRequest): Promise<BigtableResponse> {
				switch (request.op) {
					case 'rows': {
						const [listed, fams] = await Promise.all([listRows(request.instance, request.table, request.range, request.after, request.limit), request.after === null ? families(request.instance, request.table) : Promise.resolve([])]);
						return { op: 'rows', rows: listed.rows, more: listed.more, families: fams };
					}
					case 'row':
						return { op: 'row', row: await readRow(request.instance, request.table, request.key, request.versions) };
					case 'families':
						return { op: 'families', families: await families(request.instance, request.table) };
					case 'count': {
						const counted = await count(request.instance, request.table, request.prefix);
						return { op: 'count', count: counted.count, capped: counted.capped };
					}
					case 'setCell':
						await mutate(request.instance, request.table, request.key, [
							{
								setCell: {
									familyName: request.family,
									columnQualifier: Buffer.from(btBytes(request.qualifier)),
									timestampMicros: request.timestamp === null ? -1 : Math.floor(request.timestamp / 1000) * 1000,
									value: Buffer.from(btBytes(request.value)),
								},
							},
						]);
						return { op: 'done' };
					case 'deleteCells':
						await mutate(request.instance, request.table, request.key, [
							{
								deleteFromColumn: {
									familyName: request.family,
									columnQualifier: Buffer.from(btBytes(request.qualifier)),
									...(request.timestamp === null ? {} : { timeRange: { startTimestampMicros: request.timestamp, endTimestampMicros: request.timestamp + 1000 } }),
								},
							},
						]);
						return { op: 'done' };
					case 'deleteRow':
						await mutate(request.instance, request.table, request.key, [{ deleteFromRow: {} }]);
						return { op: 'done' };
					case 'deletePrefix': {
						// Counted again: more rows than the user agreed to delete are not deleted.
						const counted = await count(request.instance, request.table, request.prefix, request.expected + 1);
						if (counted.capped || counted.count > request.expected) throw new Error(`More rows than counted are there now (${counted.capped ? `over ${request.expected}` : counted.count}). Count again before deleting`);
						if (counted.count === 0) return { op: 'deletePrefix', deleted: 0 };
						try {
							const name = tablePath(request.instance, request.table);
							await call(() => tableAdmin.dropRowRange(request.prefix ? { name, rowKeyPrefix: Buffer.from(btBytes(request.prefix)) } : { name, deleteAllDataFromTable: true }));
							return { op: 'deletePrefix', deleted: counted.count };
						} catch (err) {
							// No admin rights on the table: row by row through the data API.
							if (!/^Permission denied/.test((err as Error).message)) throw err;
							return { op: 'deletePrefix', deleted: await deleteRowByRow(request.instance, request.table, request.prefix, request.expected) };
						}
					}
					case 'overview':
						return overview();
				}
			},
			close: closeAll,
		};
	},
};
