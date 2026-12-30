import type { PlatformId } from './platforms';
import { dialectOf } from './platforms';
import { COSMOS_ALIAS, cosmosContainer, cosmosProperty } from './cosmosQuery';

/** Identifier quoting per platform, for statements tystie writes itself. */
export function quoteIdent(engine: PlatformId, name: string): string {
	const dialect = dialectOf(engine);
	if (dialect === 'couchbase') return `\`${name.replace(/`/g, '')}\``;
	// Cypher (Neo4j): a property name, bare when it can be.
	if (dialect === 'cypher') return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name.replace(/`/g, '``')}\``;
	// Cosmos DB SQL: a property of the data view's alias (`c["total"]`).
	if (dialect === 'cosmos') return cosmosProperty(name);
	// OpenSearch SQL reads double quotes as part of the name; both SQL engines take backticks.
	if (dialect === 'opensearch' || dialect === 'databricks' || dialect === 'rest') return `\`${name.replace(/`/g, '``')}\``;
	if (dialect === 'mysql' || dialect === 'bigquery' || dialect === 'clickhouse') return `\`${name.replace(/`/g, dialect === 'mysql' ? '``' : '\\`')}\``;
	if (dialectOf(engine) === 'sqlserver') return `[${name.replace(/]/g, ']]')}]`;
	return `"${name.replace(/"/g, '""')}"`;
}

/** `schema.table`, or just the table where schemas do not exist (SQLite). */
export function qualifiedName(engine: PlatformId, schema: string, table: string): string {
	// SQLite has no schemas; DynamoDB's schema is the region, OpenSearch's the cluster, not part of a table's name.
	if (dialectOf(engine) === 'sqlite' || dialectOf(engine) === 'dynamodb' || dialectOf(engine) === 'opensearch' || dialectOf(engine) === 'rest') return quoteIdent(engine, table);
	// Cosmos DB: the container, with the alias the data view's filter uses.
	if (dialectOf(engine) === 'cosmos') return `${cosmosContainer(table)} ${COSMOS_ALIAS}`;
	// Couchbase: the schema is `bucket.scope` (scope names have no dots, bucket names may).
	if (dialectOf(engine) === 'couchbase') {
		const dot = schema.lastIndexOf('.');
		return `${quoteIdent(engine, schema.slice(0, dot))}.${quoteIdent(engine, schema.slice(dot + 1))}.${quoteIdent(engine, table)}`;
	}
	// Spanner: the schema is `instance.database` (plus `.schema` for a named one); only the named schema is part of the name.
	if (engine === 'spanner') {
		const named = schema.split('.').slice(2).join('.');
		return named ? `${quoteIdent(engine, named)}.${quoteIdent(engine, table)}` : quoteIdent(engine, table);
	}
	// Databricks, Trino, Presto and Athena: the schema is `catalog.schema` (catalog names have no dots).
	if ((dialectOf(engine) === 'databricks' || dialectOf(engine) === 'trino') && schema.includes('.')) {
		const dot = schema.indexOf('.');
		return `${quoteIdent(engine, schema.slice(0, dot))}.${quoteIdent(engine, schema.slice(dot + 1))}.${quoteIdent(engine, table)}`;
	}
	return `${quoteIdent(engine, schema)}.${quoteIdent(engine, table)}`;
}

/** SQL literal for display (the SQL preview); statements that run use bind parameters instead. */
export function literal(engine: PlatformId, value: string | null): string {
	if (value === null) return 'NULL';
	const escaped = value.replace(/'/g, "''");
	// Backslash escapes inside strings: MySQL (default mode), ClickHouse, BigQuery and Databricks.
	return `'${['mysql', 'clickhouse', 'bigquery', 'databricks'].includes(dialectOf(engine)) ? escaped.replace(/\\/g, '\\\\') : escaped}'`;
}

/** Puts parameters into a statement for display. */
export function inlineParams(engine: PlatformId, sql: string, params: (string | null)[]): string {
	if (dialectOf(engine) === 'postgres') return sql.replace(/\$(\d+)/g, (_m, n: string) => literal(engine, params[Number(n) - 1] ?? null));
	if (dialectOf(engine) === 'sqlserver') return sql.replace(/@p(\d+)/g, (_m, n: string) => literal(engine, params[Number(n) - 1] ?? null));
	if (dialectOf(engine) === 'oracle') return sql.replace(/:(\d+)/g, (_m, n: string) => literal(engine, params[Number(n) - 1] ?? null));
	let i = 0;
	return sql.replace(/\?/g, () => literal(engine, params[i++] ?? null));
}

/** Bind parameter number `n` (1-based) in the platform's driver syntax. */
export function placeholder(engine: PlatformId, n: number): string {
	if (dialectOf(engine) === 'postgres') return '$' + n;
	if (dialectOf(engine) === 'sqlserver') return '@p' + n;
	if (dialectOf(engine) === 'oracle') return ':' + n;
	return '?';
}

/** WHERE and ORDER BY of the data view, typed by the user as SQL. */
export interface TableFilter {
	where?: string;
	orderBy?: string;
}

/** `select * from …` with optional filter and row limit in the platform's syntax. */
export function selectAll(engine: PlatformId, schema: string, table: string, limit?: number, filter: TableFilter = {}, offset: number = 0): string {
	const name = qualifiedName(engine, schema, table);
	const where = filter.where?.trim() ? ` where ${filter.where.trim()}` : '';
	const orderBy = filter.orderBy?.trim() ? ` order by ${filter.orderBy.trim()}` : '';
	if (limit === undefined) return `select * from ${name}${where}${orderBy}`;
	const skip = Math.max(0, Math.floor(offset));
	// PartiQL has no LIMIT: DynamoDB pages itself (the console keeps the first rows).
	if (dialectOf(engine) === 'dynamodb') return `select * from ${name}${where}${orderBy}`;
	if (dialectOf(engine) === 'cosmos') return `select * from ${name}${where}${orderBy} offset ${skip} limit ${limit}`;
	// SQL++: the document's fields as columns and its key as `_id` (see main/drivers/couchbase).
	if (dialectOf(engine) === 'couchbase') return `select meta(d).id as \`_id\`, d.* from ${name} as d${where}${orderBy} limit ${limit}${skip ? ` offset ${skip}` : ''}`;
	if (dialectOf(engine) === 'sqlserver') {
		// OFFSET needs an ORDER BY; without one the server's order is kept.
		if (skip === 0) return `select top ${limit} * from ${name}${where}${orderBy}`;
		return `select * from ${name}${where}${orderBy || ' order by (select null)'} offset ${skip} rows fetch next ${limit} rows only`;
	}
	// Trino, Presto and Athena: OFFSET comes before LIMIT.
	if (dialectOf(engine) === 'trino') return `select * from ${name}${where}${orderBy}${skip ? ` offset ${skip}` : ''} limit ${limit}`;
	// Oracle (12c+) knows only the standard OFFSET / FETCH.
	if (dialectOf(engine) === 'oracle') return `select * from ${name}${where}${orderBy}${skip ? ` offset ${skip} rows` : ''} fetch next ${limit} rows only`;
	return `select * from ${name}${where}${orderBy} limit ${limit}${skip ? ` offset ${skip}` : ''}`;
}

/** Number of rows a table filter matches (the pager's total). */
export function selectCount(engine: PlatformId, schema: string, table: string, filter: TableFilter = {}): string {
	const where = filter.where?.trim() ? ` where ${filter.where.trim()}` : '';
	return `select count(*) as total from ${qualifiedName(engine, schema, table)}${where}`;
}
