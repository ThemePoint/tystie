import { DescribeTableCommand, DescribeTimeToLiveCommand, DynamoDBClient, ExecuteStatementCommand, ExecuteTransactionCommand, ListTablesCommand, type AttributeValue, type TableDescription } from '@aws-sdk/client-dynamodb';
import { fromIni, fromNodeProviderChain } from '@aws-sdk/credential-providers';
import type { CellValue, ColumnInfo, Connection, QueryResult, SchemaInfo, TableChanges, TableDetails, TableShape } from '../../shared/ipc';
import { quoteIdent, type TableFilter } from '../../shared/sqlNames';
import type { BindValue, BoundStatement } from '../../shared/sqlParams';
import { CONNECT_TIMEOUT_MS, MAX_QUERY_ROWS, param, type Driver, type DriverSession, type Endpoint, type NativeTables } from './types';

/**
 * Amazon DynamoDB (and DynamoDB Local) through the AWS SDK. The region is the only schema. Reads,
 * the console and saving all use PartiQL; edits are one ExecuteTransaction (all or nothing, up to
 * 100 rows), so the preview shows exactly the statements that run. Items have no fixed columns:
 * the columns are the key attributes plus what a sample of items holds.
 */

const ENGINE = 'dynamodb' as const;
const q = (name: string): string => quoteIdent(ENGINE, name);
/** Items read to guess a table's attributes and their types. */
const SAMPLE = 100;
/** Rows skipped at most to reach a page (PartiQL has no OFFSET). */
const MAX_OFFSET = 100_000;
/** Items counted at most for a filtered count. */
const MAX_COUNT = 100_000;
/** Statements in one transaction (DynamoDB's limit). */
const MAX_TRANSACTION = 100;
/** Tables described at most when listing (one call each). */
const MAX_DESCRIBE = 300;

/** A DynamoDB attribute as plain JSON: maps, lists and sets as objects and arrays, binary as 0x hex. */
function plain(av: AttributeValue): unknown {
	if (av.S !== undefined) return av.S;
	if (av.N !== undefined) return number(av.N);
	if (av.BOOL !== undefined) return av.BOOL;
	if (av.NULL !== undefined) return null;
	if (av.B !== undefined) return `0x${Buffer.from(av.B).toString('hex')}`;
	if (av.M !== undefined) return Object.fromEntries(Object.entries(av.M).map(([k, v]) => [k, plain(v)]));
	if (av.L !== undefined) return av.L.map(plain);
	if (av.SS !== undefined) return av.SS;
	if (av.NS !== undefined) return av.NS.map(number);
	if (av.BS !== undefined) return av.BS.map(b => `0x${Buffer.from(b).toString('hex')}`);
	return null;
}
/** A DynamoDB number as JSON number when exact, else as its text (38 digits fit there). */
const number = (n: string): number | string => (String(Number(n)) === n ? Number(n) : n);

/** The attribute's type as shown in the grid (and used to type edits). */
function typeOf(av: AttributeValue): string {
	if (av.S !== undefined) return 'string';
	if (av.N !== undefined) return 'number';
	if (av.BOOL !== undefined) return 'boolean';
	if (av.NULL !== undefined) return 'null';
	if (av.B !== undefined) return 'binary';
	if (av.M !== undefined) return 'map';
	if (av.L !== undefined) return 'list';
	if (av.SS !== undefined) return 'string set';
	if (av.NS !== undefined) return 'number set';
	if (av.BS !== undefined) return 'binary set';
	return 'unknown';
}

/** A grid cell: strings and numbers as text, everything nested as JSON. */
function cell(av: AttributeValue | undefined): CellValue {
	if (!av || av.NULL !== undefined) return null;
	if (av.S !== undefined) return av.S;
	if (av.N !== undefined) return av.N;
	if (av.BOOL !== undefined) return String(av.BOOL);
	const value = plain(av);
	return typeof value === 'string' ? value : JSON.stringify(value);
}

/** JSON (from a map or list cell) as an attribute: numbers stay numbers, nested values too. */
function fromJson(value: unknown): AttributeValue {
	if (value === null || value === undefined) return { NULL: true };
	if (typeof value === 'string') return { S: value };
	if (typeof value === 'number') return { N: String(value) };
	if (typeof value === 'boolean') return { BOOL: value };
	if (Array.isArray(value)) return { L: value.map(fromJson) };
	return { M: Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, fromJson(v)])) };
}

const hexBytes = (text: string): Uint8Array => {
	const hex = text.trim().replace(/^0x/i, '');
	if (!/^([0-9a-f]{2})*$/i.test(hex)) throw new Error(`"${text}" is not hex (binary values are written as 0x…)`);
	return Buffer.from(hex, 'hex');
};

/** A cell's text as the attribute to write, typed after the column (key types are fixed by the table). */
function typed(text: string, type: string, column: string): AttributeValue {
	const fail = (): never => {
		throw new Error(`${column}: "${text}" is not a valid ${type}`);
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
			return { S: text };
		case 'number':
			return /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(text.trim()) ? { N: text.trim() } : fail();
		case 'boolean':
			return /^(true|false)$/i.test(text.trim()) ? { BOOL: text.trim().toLowerCase() === 'true' } : fail();
		case 'binary':
			return { B: hexBytes(text) };
		case 'map': {
			const v = json();
			return v && typeof v === 'object' && !Array.isArray(v) ? fromJson(v) : fail();
		}
		case 'list': {
			const v = json();
			return Array.isArray(v) ? fromJson(v) : fail();
		}
		case 'string set': {
			const v = json();
			return Array.isArray(v) && v.length && v.every(x => typeof x === 'string') ? { SS: [...new Set(v as string[])] } : fail();
		}
		case 'number set': {
			const v = json();
			return Array.isArray(v) && v.length && v.every(x => typeof x === 'number' || (typeof x === 'string' && x.trim() !== '' && !Number.isNaN(Number(x)))) ? { NS: [...new Set(v.map(String))] } : fail();
		}
		case 'binary set': {
			const v = json();
			return Array.isArray(v) && v.length && v.every(x => typeof x === 'string') ? { BS: (v as string[]).map(hexBytes) } : fail();
		}
		default: {
			// Attributes of mixed or unknown type: JSON where it is JSON (numbers, true, {…}), else text.
			const t = text.trim();
			if (/^(-?\d+(\.\d+)?|true|false)$/.test(t) || /^[[{]/.test(t)) {
				try {
					return fromJson(JSON.parse(t));
				} catch {
					return { S: text };
				}
			}
			return { S: text };
		}
	}
}

/** An attribute written as a PartiQL literal (the preview; saving binds the values). */
function literal(av: AttributeValue): string {
	const str = (s: string): string => `'${s.replace(/'/g, "''")}'`;
	if (av.S !== undefined) return str(av.S);
	if (av.N !== undefined) return av.N;
	if (av.BOOL !== undefined) return String(av.BOOL);
	if (av.NULL !== undefined) return 'NULL';
	if (av.B !== undefined) return `'0x${Buffer.from(av.B).toString('hex')}'`;
	if (av.M !== undefined)
		return `{${Object.entries(av.M)
			.map(([k, v]) => `${str(k)}: ${literal(v)}`)
			.join(', ')}}`;
	if (av.L !== undefined) return `[${av.L.map(literal).join(', ')}]`;
	if (av.SS !== undefined) return `<<${av.SS.map(str).join(', ')}>>`;
	if (av.NS !== undefined) return `<<${av.NS.join(', ')}>>`;
	if (av.BS !== undefined) return `<<${av.BS.map(b => `'0x${Buffer.from(b).toString('hex')}'`).join(', ')}>>`;
	return 'NULL';
}

const KEY_TYPES: Record<string, string> = { S: 'string', N: 'number', B: 'binary' };

interface Table {
	description: TableDescription;
	/** Hash key, then range key. */
	key: string[];
	columns: ColumnInfo[];
}

/** A bound value as a DynamoDB attribute (`?` of PartiQL): text S, numbers N, lists L. */
function attributeOf(value: BindValue): AttributeValue {
	if (value === null) return { NULL: true };
	if (typeof value === 'boolean') return { BOOL: value };
	if (typeof value === 'number') return { N: String(value) };
	if (Array.isArray(value)) return { L: value.map(attributeOf) };
	return { S: value };
}

export const dynamodbDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = endpoint.host ?? connection.host ?? '';
		const port = endpoint.port ?? connection.port ?? 443;
		const region = connection.database?.trim() || /dynamodb[.-](?:fips\.)?([a-z0-9-]+)\.amazonaws\.com/.exec(host)?.[1] || 'us-east-1';
		const profile = param(connection, 'profile');
		const client = new DynamoDBClient({
			region,
			// AWS endpoints speak HTTPS on 443; DynamoDB Local and other ports plain HTTP.
			...(host ? { endpoint: `${port === 443 ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}${port === 443 ? '' : `:${port}`}` } : {}),
			credentials: connection.auth === 'password' ? { accessKeyId: connection.user ?? '', secretAccessKey: endpoint.password ?? '' } : profile ? fromIni({ profile }) : fromNodeProviderChain(),
			requestHandler: { connectionTimeout: CONNECT_TIMEOUT_MS, requestTimeout: 120_000 },
			maxAttempts: 2,
		});
		const readOnly = !!connection.readOnly;
		let running: AbortController | undefined;

		const tableNames = async (): Promise<string[]> => {
			const names: string[] = [];
			let start: string | undefined;
			do {
				const page = await client.send(new ListTablesCommand({ ExclusiveStartTableName: start }));
				names.push(...(page.TableNames ?? []));
				start = page.LastEvaluatedTableName;
			} while (start);
			return names.sort((a, b) => a.localeCompare(b));
		};
		// Proves the credentials and the endpoint.
		await tableNames();

		/** One page of a PartiQL statement; DynamoDB decides how many items fit in it. */
		const statement = (sql: string, next?: string, params?: AttributeValue[], signal?: AbortSignal) =>
			client.send(new ExecuteStatementCommand({ Statement: sql, NextToken: next, Parameters: params?.length ? params : undefined }), { abortSignal: signal });

		const describe = async (table: string): Promise<TableDescription> => {
			const { Table: d } = await client.send(new DescribeTableCommand({ TableName: table }));
			if (!d) throw new Error(`Table ${table} not found`);
			return d;
		};

		const cache = new Map<string, { at: number; table: Table }>();
		/** Key attributes from the table, the others (and their types) from a sample of items. */
		async function tableOf(name: string): Promise<Table> {
			const hit = cache.get(name);
			if (hit && Date.now() - hit.at < 30_000) return hit.table;
			const description = await describe(name);
			const key = [...(description.KeySchema ?? [])].sort((a, b) => (a.KeyType === 'HASH' ? -1 : b.KeyType === 'HASH' ? 1 : 0)).map(k => k.AttributeName ?? '');
			const keyTypes = new Map((description.AttributeDefinitions ?? []).map(a => [a.AttributeName ?? '', KEY_TYPES[a.AttributeType ?? 'S'] ?? 'string']));
			const types = new Map<string, Set<string>>();
			const sample = await statement(`select * from ${q(name)}`).catch(() => ({ Items: [] as Record<string, AttributeValue>[] }));
			for (const item of (sample.Items ?? []).slice(0, SAMPLE)) for (const [attr, av] of Object.entries(item)) if (av.NULL === undefined) (types.get(attr) ?? types.set(attr, new Set()).get(attr)!).add(typeOf(av));
			const others = [...types.keys()].filter(a => !key.includes(a)).sort((a, b) => a.localeCompare(b));
			const typeName = (attr: string): string => {
				const seen = [...(types.get(attr) ?? [])];
				return seen.length === 1 ? seen[0] : seen.length ? 'mixed' : 'unknown';
			};
			const table: Table = {
				description,
				key,
				columns: [
					...key.map(k => ({ name: k, type: keyTypes.get(k) ?? 'string', nullable: false, hasDefault: false, generated: false })),
					...others.map(a => ({ name: a, type: typeName(a), nullable: true, hasDefault: false, generated: false })),
				],
			};
			cache.set(name, { at: Date.now(), table });
			return table;
		}

		const selectFor = (table: string, filter: TableFilter): string => {
			const where = filter.where?.trim();
			const orderBy = filter.orderBy?.trim();
			return `select * from ${q(table)}${where ? ` where ${where}` : ''}${orderBy ? ` order by ${orderBy}` : ''}`;
		};

		/** Items of a statement as a grid: the given columns first, attributes no column has after them. */
		function grid(items: Record<string, AttributeValue>[], known: string[]): { columns: string[]; rows: CellValue[][] } {
			const columns = [...known];
			const seen = new Set(columns);
			for (const item of items)
				for (const attr of Object.keys(item).sort())
					if (!seen.has(attr)) {
						seen.add(attr);
						columns.push(attr);
					}
			return { columns, rows: items.map(item => columns.map(c => cell(item[c]))) };
		}

		/** The edits as PartiQL with bound values (preview and save). */
		async function statementsFor(name: string, changes: TableChanges): Promise<{ sql: string; params: AttributeValue[] }[]> {
			const table = await tableOf(name);
			const types = new Map(table.columns.map(c => [c.name, c.type]));
			const value = (column: string, text: string): AttributeValue => typed(text, types.get(column) ?? 'unknown', column);
			const where = (key: Record<string, CellValue>, params: AttributeValue[]): string =>
				table.key
					.map(k => {
						const v = key?.[k];
						if (v === undefined || v === null) throw new Error('A row is not identified by its key');
						params.push(value(k, v));
						return `${q(k)} = ?`;
					})
					.join(' and ');
			const out: { sql: string; params: AttributeValue[] }[] = [];
			for (const d of changes.deletes ?? []) {
				const params: AttributeValue[] = [];
				out.push({ sql: `delete from ${q(name)} where ${where(d.key, params)}`, params });
			}
			for (const u of changes.updates ?? []) {
				const entries = Object.entries(u.values ?? {});
				if (!entries.length) continue;
				if (entries.some(([c]) => table.key.includes(c))) throw new Error("Key attributes can't be changed in DynamoDB; add a new item instead");
				const params: AttributeValue[] = [];
				// Empty cells remove the attribute (items have no NULL columns).
				const set = entries.filter(([, v]) => v !== null).map(([c, v]) => (params.push(value(c, v as string)), `set ${q(c)} = ?`));
				const remove = entries.filter(([, v]) => v === null).map(([c]) => `remove ${q(c)}`);
				out.push({ sql: `update ${q(name)} ${[...set, ...remove].join(' ')} where ${where(u.key, params)}`, params });
			}
			for (const i of changes.inserts ?? []) {
				const entries = Object.entries(i.values ?? {}).filter((e): e is [string, string] => e[1] !== null && e[1] !== undefined);
				for (const k of table.key) if (!entries.some(([c]) => c === k)) throw new Error(`A new item needs ${k} (part of the key)`);
				const params = entries.map(([c, v]) => value(c, v));
				out.push({ sql: `insert into ${q(name)} value {${entries.map(([c]) => `'${c.replace(/'/g, "''")}': ?`).join(', ')}}`, params });
			}
			return out;
		}

		const native: NativeTables = {
			async rows(_region: string, name: string, filter: TableFilter, limit: number, offset: number): Promise<QueryResult> {
				const started = Date.now();
				if (offset > MAX_OFFSET) throw new Error(`DynamoDB can't skip more than ${MAX_OFFSET.toLocaleString('en')} items; narrow the filter`);
				const table = await tableOf(name);
				const items: Record<string, AttributeValue>[] = [];
				let skipped = 0;
				let next: string | undefined;
				do {
					const page = await statement(selectFor(name, filter), next);
					for (const item of page.Items ?? []) {
						if (skipped < offset) skipped++;
						else items.push(item);
					}
					next = page.NextToken;
				} while (next && items.length <= limit);
				const { columns, rows } = grid(
					items.slice(0, limit),
					table.columns.map(c => c.name),
				);
				return { columns, rows, truncated: items.length > limit || !!next, durationMs: Date.now() - started };
			},
			async count(_region: string, name: string, filter: TableFilter): Promise<number> {
				// Unfiltered: DynamoDB's own count (refreshed about every six hours). Filtered: counted, up to a limit.
				if (!filter.where?.trim()) return Number((await describe(name)).ItemCount ?? 0);
				let total = 0;
				let next: string | undefined;
				do {
					const page = await statement(selectFor(name, { where: filter.where }), next);
					total += page.Items?.length ?? 0;
					next = page.NextToken;
				} while (next && total < MAX_COUNT);
				return total;
			},
			async preview(_region: string, name: string, _shape: TableShape, changes: TableChanges): Promise<string[]> {
				return (await statementsFor(name, changes)).map(s => {
					let i = 0;
					return `${s.sql.replace(/\?/g, () => literal(s.params[i++]))};`;
				});
			},
			...(readOnly
				? {}
				: {
						async apply(_region: string, name: string, _shape: TableShape, changes: TableChanges): Promise<void> {
							const statements = await statementsFor(name, changes);
							if (!statements.length) return;
							if (statements.length > MAX_TRANSACTION) throw new Error(`DynamoDB saves at most ${MAX_TRANSACTION} changes at once; save in parts`);
							try {
								await client.send(new ExecuteTransactionCommand({ TransactStatements: statements.map(s => ({ Statement: s.sql, Parameters: s.params.length ? s.params : undefined })) }));
							} catch (err) {
								// The reasons are per statement; name the first that failed.
								const reasons = (err as { CancellationReasons?: { Code?: string; Message?: string }[] }).CancellationReasons ?? [];
								const at = reasons.findIndex(r => r.Code && r.Code !== 'None');
								if (at >= 0) {
									const why =
										reasons[at].Code === 'ConditionalCheckFailed' ? 'the item does not exist (any more)' : reasons[at].Code === 'DuplicateItem' ? 'an item with this key exists already' : (reasons[at].Message ?? reasons[at].Code);
									throw new Error(`Nothing was saved: ${statements[at].sql.split(' where ')[0]} failed, ${why}`);
								}
								throw err;
							}
							cache.delete(name);
						},
					}),
		};

		const session: DriverSession = {
			serverVersion: host && !/amazonaws\.com$/.test(host) ? `DynamoDB (${host}:${port}) · ${region}` : `Amazon DynamoDB · ${region}`,
			native,

			async ping() {
				await client.send(new ListTablesCommand({ Limit: 1 }));
			},

			async listSchemas(): Promise<SchemaInfo[]> {
				const names = await tableNames();
				const sizes = new Map<string, { rows: number; bytes: number }>();
				const queue = names.slice(0, MAX_DESCRIBE);
				await Promise.all(
					Array.from({ length: 8 }, async () => {
						for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
							const d = await describe(n).catch(() => undefined);
							if (d) sizes.set(n, { rows: Number(d.ItemCount ?? 0), bytes: Number(d.TableSizeBytes ?? 0) });
						}
					}),
				);
				return [{ name: region, tables: names.map(name => ({ name, kind: 'table' as const, rowEstimate: sizes.get(name)?.rows ?? 0, sizeBytes: sizes.get(name)?.bytes ?? 0 })) }];
			},

			async listObjects() {
				return [];
			},

			bindsParams: true,
			async query(sql: string, maxRows: number = MAX_QUERY_ROWS, bound?: BoundStatement): Promise<QueryResult> {
				const started = Date.now();
				const text = sql.trim().replace(/;\s*$/, '');
				if (readOnly && !/^\s*select\b/i.test(text)) throw new Error('This connection is read-only');
				running = new AbortController();
				try {
					const items: Record<string, AttributeValue>[] = [];
					let next: string | undefined;
					do {
						const page = await statement(text, next, bound ? bound.values.map((v, i) => (bound.types[i] === 'number' && typeof v === 'string' ? { N: v } : attributeOf(v))) : undefined, running.signal);
						items.push(...(page.Items ?? []));
						next = page.NextToken;
					} while (next && items.length <= maxRows);
					if (!/^\s*select\b/i.test(text)) return { columns: [], rows: [], truncated: false, affected: 1, durationMs: Date.now() - started };
					// Key attributes first, when the statement reads one table.
					const from = /\bfrom\s+"((?:[^"]|"")+)"|\bfrom\s+([\w.-]+)/i.exec(text);
					const name = from ? (from[1]?.replace(/""/g, '"') ?? from[2]).split('.')[0] : undefined;
					const key = name
						? await tableOf(name)
								.then(t => t.key)
								.catch(() => [])
						: [];
					const { columns, rows } = grid(
						items.slice(0, maxRows),
						key.filter(k => items.some(item => k in item)),
					);
					return { columns, rows, truncated: items.length > maxRows || !!next, durationMs: Date.now() - started };
				} finally {
					running = undefined;
				}
			},

			async cancel() {
				running?.abort();
			},

			async tableInfo(_region: string, name: string) {
				const table = await tableOf(name);
				return { kind: 'table' as const, columns: table.columns, primaryKey: table.key };
			},

			async diagram() {
				const names = await tableNames();
				const tables = await Promise.all(names.slice(0, 100).map(async name => ({ name, kind: 'table' as const, columns: (await tableOf(name)).columns.map(c => ({ name: c.name, type: c.type, nullable: c.nullable, pk: !c.nullable })) })));
				return { tables, relations: [] };
			},

			async tableDetails(_region: string, name: string): Promise<TableDetails> {
				const d = await describe(name);
				const ttl = await client
					.send(new DescribeTimeToLiveCommand({ TableName: name }))
					.then(r => (r.TimeToLiveDescription?.TimeToLiveStatus === 'ENABLED' ? r.TimeToLiveDescription.AttributeName : undefined))
					.catch(() => undefined);
				const keyOf = (schema: { AttributeName?: string; KeyType?: string }[] = []): string[] => [...schema].sort((a, b) => (a.KeyType === 'HASH' ? -1 : b.KeyType === 'HASH' ? 1 : 0)).map(k => k.AttributeName ?? '');
				const describeKey = (schema: { AttributeName?: string; KeyType?: string }[] = []): string => schema.map(k => `${k.AttributeName} (${k.KeyType === 'HASH' ? 'partition' : 'sort'})`).join(', ');
				const indexes = [
					{ name: 'primary key', columns: keyOf(d.KeySchema), unique: true, primary: true, definition: describeKey(d.KeySchema) },
					...(d.GlobalSecondaryIndexes ?? []).map(i => ({ name: i.IndexName ?? '', columns: keyOf(i.KeySchema), unique: false, primary: false, definition: `global · ${describeKey(i.KeySchema)} · ${i.Projection?.ProjectionType ?? ''}` })),
					...(d.LocalSecondaryIndexes ?? []).map(i => ({ name: i.IndexName ?? '', columns: keyOf(i.KeySchema), unique: false, primary: false, definition: `local · ${describeKey(i.KeySchema)} · ${i.Projection?.ProjectionType ?? ''}` })),
				];
				// What it takes to create the table again (CreateTable input; the AWS CLI's --cli-input-json).
				const strip = (index: { IndexName?: string; KeySchema?: unknown; Projection?: unknown; ProvisionedThroughput?: { ReadCapacityUnits?: number; WriteCapacityUnits?: number } }) => ({
					IndexName: index.IndexName,
					KeySchema: index.KeySchema,
					Projection: index.Projection,
				});
				const definition = {
					TableName: d.TableName,
					AttributeDefinitions: d.AttributeDefinitions,
					KeySchema: d.KeySchema,
					BillingMode: d.BillingModeSummary?.BillingMode ?? (d.ProvisionedThroughput?.ReadCapacityUnits ? 'PROVISIONED' : 'PAY_PER_REQUEST'),
					...(d.BillingModeSummary?.BillingMode === 'PAY_PER_REQUEST' || !d.ProvisionedThroughput?.ReadCapacityUnits
						? {}
						: { ProvisionedThroughput: { ReadCapacityUnits: d.ProvisionedThroughput.ReadCapacityUnits, WriteCapacityUnits: d.ProvisionedThroughput.WriteCapacityUnits } }),
					...(d.GlobalSecondaryIndexes?.length ? { GlobalSecondaryIndexes: d.GlobalSecondaryIndexes.map(strip) } : {}),
					...(d.LocalSecondaryIndexes?.length ? { LocalSecondaryIndexes: d.LocalSecondaryIndexes.map(strip) } : {}),
					...(d.StreamSpecification?.StreamEnabled ? { StreamSpecification: d.StreamSpecification } : {}),
					...(d.TableClassSummary?.TableClass ? { TableClass: d.TableClassSummary.TableClass } : {}),
					...(d.DeletionProtectionEnabled ? { DeletionProtectionEnabled: true } : {}),
				};
				return {
					foreignKeys: [],
					referencedBy: [],
					indexes,
					constraints: [{ name: 'primary key', type: 'primary', definition: describeKey(d.KeySchema) }],
					triggers: [],
					ddl: `${JSON.stringify(definition, null, 2)}${ttl ? `\n\n// Time to live: attribute "${ttl}"` : ''}`,
				};
			},

			async columnCatalog() {
				const names = (await tableNames()).slice(0, 100);
				const tables: Record<string, [string, string, 0 | 1][]> = {};
				for (const name of names) tables[name] = (await tableOf(name).catch(() => undefined))?.columns.map(c => [c.name, c.type, c.nullable ? 1 : 0]) ?? [];
				return { [region]: tables };
			},

			async close() {
				client.destroy();
			},
		};
		return session;
	},
};
