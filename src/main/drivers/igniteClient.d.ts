// apache-ignite-client (the Ignite 2 thin client for Node.js) ships no type declarations: the parts
// main/drivers/ignite.ts uses.
declare module 'apache-ignite-client' {
	export interface Cursor<T> {
		hasMore(): boolean;
		getValue(): Promise<T | null>;
		getAll(): Promise<T[]>;
		close(): Promise<void>;
	}
	export interface SqlFieldsCursor extends Cursor<unknown[]> {
		getFieldNames(): string[];
	}
	export interface CacheEntry {
		getKey(): unknown;
		getValue(): unknown;
	}
	export class SqlFieldsQuery {
		constructor(sql: string);
		setArgs(...args: unknown[]): this;
		setSchema(schema: string): this;
		setPageSize(size: number): this;
		setMaxRows(rows: number): this;
		setIncludeFieldNames(include: boolean): this;
		setTimeout(ms: number): this;
	}
	export class ScanQuery {
		setPageSize(size: number): this;
	}
	export interface CacheClient {
		_cacheId: number;
		query(query: SqlFieldsQuery): Promise<SqlFieldsCursor>;
		query(query: ScanQuery): Promise<Cursor<CacheEntry>>;
		getSize(): Promise<number>;
		clear(): Promise<void>;
	}
	export class IgniteClientConfiguration {
		constructor(...endpoints: string[]);
		setUserName(user: string | null): this;
		setPassword(password: string | null): this;
		setConnectionOptions(useTLS: boolean, options?: object | null): this;
	}
	export class BinaryObject {
		getTypeName(): string;
		getFieldNames(): string[];
		getField(name: string): Promise<unknown>;
	}
	export class IgniteClient {
		constructor(onStateChanged?: ((state: number, reason?: string) => void) | null);
		connect(config: IgniteClientConfiguration): Promise<void>;
		disconnect(): void;
		cacheNames(): Promise<string[]>;
		getCache(name: string): CacheClient;
		destroyCache(name: string): Promise<void>;
		static IgniteClientConfiguration: typeof IgniteClientConfiguration;
		static SqlFieldsQuery: typeof SqlFieldsQuery;
		static ScanQuery: typeof ScanQuery;
		static BinaryObject: typeof BinaryObject;
	}
	export default IgniteClient;
}
