import { Cassandra, MariaSQL, MSSQL, MySQL, PLSQL, PostgreSQL, SQLDialect, SQLite, StandardSQL } from '@codemirror/lang-sql';
import { formatterOf, highlightOf, type HighlightDialect, type PlatformId } from '../../../shared/platforms';

/** A dialect with the product's own words on top of its base (highlighted and completed as keywords). */
const extend = (base: SQLDialect, keywords: string, types: string = ''): SQLDialect =>
	SQLDialect.define({ ...base.spec, keywords: `${base.spec.keywords ?? ''} ${keywords}`, types: `${base.spec.types ?? ''} ${types}` });

/** QuestDB: time series (SAMPLE BY, LATEST ON, designated timestamps, partitions, WAL). */
const QuestDB = extend(
	PostgreSQL,
	'sample latest on fill align calendar prev linear none timestamp partition by day hour week month year wal bypass dedup upsert keys asof lt splice join ttl detach attach squash vacuum resume suspend dedup',
	'symbol geohash long256 ipv4 uuid',
);
/** Materialize and RisingWave: streaming objects and their commands. */
const Streaming = extend(PostgreSQL, 'source sink materialized subscribe cluster replica replicas connection secret webhook emit changes watermark tail flush recover background_ddl envelope upsert debezium format encode connector');
/** CrateDB: shards, partitions and the cluster commands. */
const CrateDB = extend(PostgreSQL, 'clustered shards replicas refresh optimize snapshot repository restore blob kill decommission reroute partitioned with fulltext analyzer match', 'object geo_point geo_shape float_vector');
/** StarRocks and Apache Doris: OLAP tables, buckets and loads. */
const StarRocks = extend(
	MySQL,
	'distributed buckets duplicate aggregate unique properties catalog catalogs external routine load broker stream refresh materialized async manual backends frontends compute nodes resource pipe submit task tasks rollup bitmap hll random',
	'bitmap hll largeint array map struct json variant',
);

const CODEMIRROR: Record<HighlightDialect, SQLDialect> = {
	postgresql: PostgreSQL,
	mysql: MySQL,
	mariadb: MariaSQL,
	mssql: MSSQL,
	sqlite: SQLite,
	plsql: PLSQL,
	cassandra: Cassandra,
	standard: StandardSQL,
	questdb: QuestDB,
	streaming: Streaming,
	cratedb: CrateDB,
	starrocks: StarRocks,
};

/** CodeMirror's SQL dialect for a platform's editor. */
export const editorDialect = (engine: PlatformId | undefined): SQLDialect => (engine ? CODEMIRROR[highlightOf(engine)] : PostgreSQL);
/** sql-formatter's language for a platform. */
export const formatLanguage = (engine: PlatformId): ReturnType<typeof formatterOf> => formatterOf(engine);
