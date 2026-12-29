import { Cassandra, MariaSQL, MSSQL, MySQL, PLSQL, PostgreSQL, SQLite, StandardSQL, type SQLDialect } from '@codemirror/lang-sql';
import { formatterOf, highlightOf, type HighlightDialect, type PlatformId } from '../../../shared/platforms';

const CODEMIRROR: Record<HighlightDialect, SQLDialect> = { postgresql: PostgreSQL, mysql: MySQL, mariadb: MariaSQL, mssql: MSSQL, sqlite: SQLite, plsql: PLSQL, cassandra: Cassandra, standard: StandardSQL };

/** CodeMirror's SQL dialect for a platform's editor. */
export const editorDialect = (engine: PlatformId | undefined): SQLDialect => (engine ? CODEMIRROR[highlightOf(engine)] : PostgreSQL);
/** sql-formatter's language for a platform. */
export const formatLanguage = (engine: PlatformId): ReturnType<typeof formatterOf> => formatterOf(engine);
