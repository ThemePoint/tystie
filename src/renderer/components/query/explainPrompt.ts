import type { Connection } from '../../../shared/ipc';
import { getPlatform, isSqlPlatform } from '../../../shared/platforms';
import { paramLabel, paramNames } from '../../../shared/sqlParams';
import i18n from '../../i18n';

const SQL_MAX = 8000;
const ERROR_MAX = 4000;

/**
 * The question a console's "Explain with Copilot" asks: where it runs (engine, console, schema), the
 * statement, the names of its parameters (never their values), and for a failed run the error. The
 * copilot may look things up with its read-only tools but is asked to change nothing.
 */
export function explainPrompt(options: { connection: Connection; consoleName: string; schema?: string; sql: string; error?: string }): string {
	const t = i18n.global.t;
	const { connection, sql } = options;
	const fence = '```';
	const names = paramNames(sql, connection.engine);
	const lang = isSqlPlatform(connection.engine) ? 'sql' : '';
	return [
		[
			t('queryTools.explain.intro', { connection: connection.name, engine: getPlatform(connection.engine).label, console: options.consoleName }),
			options.schema ? t('queryTools.explain.schema', { schema: options.schema }) : t('queryTools.explain.schemaDefault'),
		].join(' '),
		options.error ? t('queryTools.explain.errorTask') : t('queryTools.explain.task'),
		`${fence}${lang}\n${sql.trim().slice(0, SQL_MAX)}\n${fence}`,
		names.length ? t('queryTools.explain.params', { names: names.map(paramLabel).join(', ') }) : '',
		options.error ? `${t('queryTools.explain.errorLabel')}\n${fence}\n${options.error.trim().slice(0, ERROR_MAX)}\n${fence}` : '',
		t('queryTools.explain.readOnly'),
	]
		.filter(Boolean)
		.join('\n\n');
}
