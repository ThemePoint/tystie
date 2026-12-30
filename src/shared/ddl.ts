import type { PlatformId } from './platforms';
import { dialectOf, isSqlPlatform } from './platforms';
import { mongoCollection } from './mongoNames';
import { literal, qualifiedName, quoteIdent } from './sqlNames';
import { HAZELCAST_KINDS, IGNITE_CACHES, gridCommand, isHazelcastSchema } from './gridCommands';
import { isVectorEngine, vectorDdl } from './vectorRequests';

/** A change to a table or view's existence or name, chosen in the explorer. */
export interface DdlAction {
	action: 'rename' | 'truncate' | 'drop';
	schema: string;
	table: string;
	/** `materialized` exists only in PostgreSQL (the explorer lists it as a view). */
	kind: 'table' | 'view' | 'materialized';
	newName?: string;
	/** PostgreSQL: also truncate / drop what depends on it. */
	cascade?: boolean;
}

/** Which actions a database offers for an object kind. */
export function ddlAvailable(engine: PlatformId, kind: DdlAction['kind'], action: DdlAction['action']): boolean {
	// Redis key groups are patterns, not objects: deleting them is a job for the console.
	if (dialectOf(engine) === 'redis' || dialectOf(engine) === 'dynamodb') return false;
	// Cosmos DB containers and Firestore collections are created and dropped outside their query languages.
	if (dialectOf(engine) === 'cosmos' || dialectOf(engine) === 'firestore') return false;
	// Neo4j labels and relationship types exist through their elements: nothing to rename or drop.
	if (dialectOf(engine) === 'cypher') return false;
	// OpenSearch indices can be emptied and deleted. Aliases and data streams, and renaming, are left to the console.
	if (dialectOf(engine) === 'opensearch') return kind === 'table' && action !== 'rename';
	// Vector collections (and Weaviate tenants) can be emptied and deleted, not renamed. Qdrant aliases are left to the console.
	if (dialectOf(engine) === 'vector') return kind === 'table' && action !== 'rename';
	// Meilisearch, Typesense, Solr, CouchDB: emptied and dropped through their small SQL. Typesense aliases can be removed.
	if (dialectOf(engine) === 'rest') return (kind === 'table' && action !== 'rename') || (engine === 'typesense' && kind === 'view' && action === 'drop');
	// Hazelcast structures and Ignite caches: emptied and destroyed through their API (see gridCommands), never renamed.
	if (dialectOf(engine) === 'hazelcast') return action !== 'rename';
	if (dialectOf(engine) === 'ignite') return action !== 'rename' && kind === 'table';
	// Couchbase collections can be emptied and dropped, not renamed.
	if (dialectOf(engine) === 'couchbase' && action === 'rename') return false;
	// CQL can't rename tables.
	if (dialectOf(engine) === 'cassandra' && action === 'rename') return false;
	if (action === 'truncate') return kind === 'table';
	if (action === 'rename') return !(dialectOf(engine) === 'sqlite' && kind !== 'table');
	return true;
}

/** The statement tystie runs for an action; names are quoted, never pasted in raw. */
export function ddlStatement(engine: PlatformId, a: DdlAction): string {
	if (!ddlAvailable(engine, a.kind, a.action)) throw new Error('This action is not available for this object');
	if (dialectOf(engine) === 'hazelcast') {
		if (!isHazelcastSchema(a.schema)) throw new Error('This action is not available for this object');
		return gridCommand(HAZELCAST_KINDS[a.schema], a.table, a.action === 'truncate' ? 'clear' : 'destroy');
	}
	// Ignite: caches without a table through the cache API, tables with SQL (Ignite 2 has no TRUNCATE).
	if (dialectOf(engine) === 'ignite' && a.schema === IGNITE_CACHES) return gridCommand('cache', a.table, a.action === 'truncate' ? 'clear' : 'destroy');
	if (dialectOf(engine) === 'ignite' && a.action === 'truncate') return `DELETE FROM ${qualifiedName(engine, a.schema, a.table)};`;
	if (isVectorEngine(engine)) return vectorDdl(engine, a.schema, a.table, a.action === 'truncate' ? 'truncate' : 'drop');
	if (dialectOf(engine) === 'rest') {
		if (a.kind === 'view') return `DELETE aliases/${encodeURIComponent(a.table)}`;
		return a.action === 'truncate' ? `delete from ${quoteIdent(engine, a.table)}` : `drop table ${quoteIdent(engine, a.table)}`;
	}
	if (dialectOf(engine) === 'opensearch') {
		const index = encodeURIComponent(a.table);
		return a.action === 'truncate' ? `POST ${index}/_delete_by_query?refresh=true\n{ "query": { "match_all": {} } }` : `DELETE ${index}`;
	}
	if (!isSqlPlatform(engine)) {
		const collection = mongoCollection(a.table, a.schema);
		if (a.action === 'truncate') return `${collection}.deleteMany({})`;
		if (a.action === 'drop') return `${collection}.drop()`;
		if (a.action === 'rename') return `${collection}.renameCollection(${JSON.stringify(a.newName ?? '')})`;
	}
	const target = qualifiedName(engine, a.schema, a.table);
	const cascade = dialectOf(engine) === 'postgres' && a.cascade ? ' CASCADE' : '';
	const noun = a.kind === 'table' ? 'TABLE' : a.kind === 'view' ? 'VIEW' : 'MATERIALIZED VIEW';
	switch (a.action) {
		case 'truncate':
			return dialectOf(engine) === 'sqlite' || dialectOf(engine) === 'couchbase' ? `DELETE FROM ${target};` : `TRUNCATE TABLE ${target}${cascade};`;
		case 'drop':
			if (dialectOf(engine) === 'couchbase') return `DROP COLLECTION ${target};`;
			return `DROP ${dialectOf(engine) === 'postgres' || dialectOf(engine) === 'snowflake' ? noun : a.kind === 'table' ? 'TABLE' : dialectOf(engine) === 'cassandra' ? 'MATERIALIZED VIEW' : 'VIEW'} ${target}${cascade}${dialectOf(engine) === 'oracle' && a.kind === 'table' && a.cascade ? ' CASCADE CONSTRAINTS' : ''};`;
		case 'rename': {
			const name = (a.newName ?? '').trim();
			if (!name || name.length > 128) throw new Error('A new name is needed');
			if (name === a.table) throw new Error('The new name is the same as the old one');
			if (dialectOf(engine) === 'mysql' || dialectOf(engine) === 'clickhouse') return `RENAME TABLE ${target} TO ${qualifiedName(engine, a.schema, name)};`;
			// BigQuery and Oracle take the bare new name.
			if (dialectOf(engine) === 'sqlserver') return `EXEC sp_rename N${literal(engine, `${quoteIdent(engine, a.schema)}.${quoteIdent(engine, a.table)}`)}, N${literal(engine, name)};`;
			return `ALTER ${dialectOf(engine) === 'sqlite' ? 'TABLE' : noun} ${target} RENAME TO ${quoteIdent(engine, name)};`;
		}
	}
}
