import { getPlatform, type PlatformId } from '../../../shared/platforms';

/**
 * Platforms whose driver makes a console's schema the session default (useSchema in main): PostgreSQL
 * and its relatives set search_path, MySQL USE, Oracle current_schema, DuckDB USE. Elsewhere the schema
 * only guides completion.
 */
const SWITCHABLE: PlatformId[] = ['postgres', 'cockroachdb', 'redshift', 'greenplum', 'mysql', 'oracle', 'duckdb', 'neo4j', 'milvus', 'chroma'];

/** TimescaleDB, YugabyteDB, TiDB, …: PostgreSQL's or MySQL's driver, which switches the same way. */
const SWITCHING_DRIVERS: readonly string[] = ['postgres', 'mysql'];

export const schemaSwitchable = (engine: PlatformId): boolean => SWITCHABLE.includes(engine) || SWITCHING_DRIVERS.includes(getPlatform(engine).variantOf ?? '');
