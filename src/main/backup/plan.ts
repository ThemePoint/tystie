import net from 'node:net';
import type { BackupFileInfo, BackupIssue, BackupRequest, RestoreRequest, ToolInfo } from '../../shared/backup';
import { majorOf } from '../../shared/backup';
import { tlsFromParams } from '../../shared/connectionSecurity';
import type { Connection, TlsMode } from '../../shared/ipc';
import { expandHome } from '../drivers/tls';
import type { Endpoint } from '../drivers/types';

/**
 * Command lines for the dump tools. Everything is an argument array (never a shell string); passwords go
 * through the environment or a temporary file only main can read, never onto the command line.
 * Secret files are written when the job starts (run.ts); here they are placeholders.
 */

/** A file with secrets, written with mode 0600 into a private folder and deleted after the job. */
export interface SecretFile {
	id: string;
	content: string;
	/** What the shown command line says instead of the path and content. */
	shown: string;
}

export interface Plan {
	tool: ToolInfo;
	args: string[];
	env: Record<string, string>;
	/** Environment shown in the command line (values masked where secret). */
	shownEnv: Record<string, string>;
	secrets: SecretFile[];
	/** The tool writes to this file itself (an argument names it). */
	outputArg?: boolean;
	/** The tool writes the backup to stdout; main writes it to the file (gzip optional). */
	stdoutTo?: { gzip: boolean };
	/** The file is fed to the tool's stdin (gunzipped when needed). */
	stdinFrom?: { file: string; gunzip: boolean };
	/** A line of the tool's output that marks one object done (table, collection). */
	doneLine?: RegExp;
}

/** Placeholder for the output file and for secret files in `args`, replaced when the job starts. */
export const OUTPUT = '\u0000output\u0000';
export const secretRef = (id: string): string => `\u0000secret:${id}\u0000`;

/** Where to connect, as a tool sees it: the session's endpoint (tunnel and cloud login included). */
export interface Target {
	connection: Connection;
	endpoint: Endpoint;
	serverVersion: string;
}

interface ToolTls {
	mode: TlsMode;
	caFile?: string;
	certFile?: string;
	keyFile?: string;
	passphrase?: string;
	/** Cloud logins: verify against the system's CAs (no CA file). */
	systemCa?: boolean;
	/** PEM of certificate and key, for MongoDB's combined file. */
	cert?: Buffer;
	key?: Buffer;
}

/** The TLS the tool has to do: what a cloud login forces, else the connection's settings, else its URL options. */
function toolTls(t: Target, fromParams: boolean): ToolTls | null {
	const { endpoint, connection } = t;
	if (endpoint.tls) return endpoint.tls === 'verify' ? { mode: 'verify-full', systemCa: true } : { mode: 'require' };
	const own = connection.tls;
	if (own) {
		const loaded = endpoint.tlsSettings;
		return {
			mode: own.mode,
			...(own.caFile ? { caFile: expandHome(own.caFile) } : {}),
			...(own.certFile ? { certFile: expandHome(own.certFile) } : {}),
			...(own.keyFile ? { keyFile: expandHome(own.keyFile) } : {}),
			...(loaded?.passphrase ? { passphrase: loaded.passphrase } : {}),
			...(loaded?.cert ? { cert: loaded.cert } : {}),
			...(loaded?.key ? { key: loaded.key } : {}),
		};
	}
	if (!fromParams) return null;
	const legacy = tlsFromParams(connection.engine, connection.params)?.tls;
	return legacy
		? { mode: legacy.mode, ...(legacy.caFile ? { caFile: expandHome(legacy.caFile) } : {}), ...(legacy.certFile ? { certFile: expandHome(legacy.certFile) } : {}), ...(legacy.keyFile ? { keyFile: expandHome(legacy.keyFile) } : {}) }
		: null;
}

const hostOf = (t: Target): string => t.endpoint.host ?? t.connection.host ?? '127.0.0.1';
const portOf = (t: Target, fallback: number): number => t.endpoint.port ?? t.connection.port ?? fallback;
const userOf = (t: Target): string => t.endpoint.user ?? t.connection.user ?? '';
/** Through a tunnel the certificate is for the database's own name. */
const certName = (t: Target): string | undefined => (t.endpoint.tunneled && t.endpoint.servername && !net.isIP(t.endpoint.servername) ? t.endpoint.servername : undefined);

/** Things every plan checks: the tool is there, the login is one a tool can use. */
function common(t: Target, tool: ToolInfo, problems: BackupIssue[]): void {
	if (!tool.path) problems.push({ code: 'toolMissing', params: { tool: tool.tool } });
	if (t.endpoint.stream || t.endpoint.driver || t.endpoint.accessToken) problems.push({ code: 'cloudUnsupported' });
}

// ---- PostgreSQL ----

/** pg_dump's -n / -t take patterns; double quotes make every character literal. */
const pgQuote = (name: string): string => `"${name.replace(/"/g, '""')}"`;

function pgConnection(t: Target, tool: ToolInfo, database: string, notes: BackupIssue[]): { args: string[]; env: Record<string, string>; shownEnv: Record<string, string>; secrets: SecretFile[] } {
	const env: Record<string, string> = { PGCONNECT_TIMEOUT: '10', PGAPPNAME: 'tystie backup' };
	const shownEnv: Record<string, string> = {};
	const secrets: SecretFile[] = [];
	const set = (key: string, value: string, shown = value): void => {
		env[key] = value;
		shownEnv[key] = shown;
	};
	if (t.endpoint.password !== undefined && t.endpoint.password !== '') set('PGPASSWORD', t.endpoint.password, '••••');
	const tls = toolTls(t, true);
	let host = hostOf(t);
	if (tls) {
		set('PGSSLMODE', tls.mode);
		if (tls.caFile) set('PGSSLROOTCERT', tls.caFile);
		else if (tls.systemCa) {
			// sslrootcert=system needs libpq 16; older ones can only encrypt without checking.
			if ((tool.major ?? 0) >= 16) set('PGSSLROOTCERT', 'system');
			else {
				set('PGSSLMODE', 'require');
				notes.push({ code: 'pgNoSystemCa' });
			}
		}
		if (tls.certFile) set('PGSSLCERT', tls.certFile);
		if (tls.keyFile) set('PGSSLKEY', tls.keyFile);
		// libpq has no variable for the key's password: a service file (mode 0600) carries it.
		if (tls.passphrase) {
			secrets.push({ id: 'pg_service.conf', content: `[tystie]\nsslpassword=${tls.passphrase.replace(/\n/g, '')}\n`, shown: '<temp file: sslpassword>' });
			set('PGSERVICEFILE', secretRef('pg_service.conf'), '<temp file: sslpassword>');
			set('PGSERVICE', 'tystie');
		}
		// Through a tunnel: connect to its end (hostaddr), check the certificate against the real name (host).
		const name = certName(t);
		if (name && tls.mode === 'verify-full') {
			set('PGHOSTADDR', host);
			host = name;
		}
	}
	const user = userOf(t);
	const args = [`--host=${host}`, `--port=${portOf(t, 5432)}`, ...(user ? [`--username=${user}`] : []), '--no-password', `--dbname=${database}`];
	return { args, env, shownEnv, secrets };
}

export function pgBackupPlan(t: Target, tool: ToolInfo, r: BackupRequest, problems: BackupIssue[], notes: BackupIssue[]): Plan {
	common(t, tool, problems);
	const server = majorOf(t.serverVersion);
	// pg_dump refuses servers newer than itself.
	if (tool.path && tool.major !== null && server !== null && tool.major < server) problems.push({ code: 'pgDumpTooOld', params: { tool: tool.major, server } });
	const conn = pgConnection(t, tool, t.connection.database || 'postgres', notes);
	const args = [...conn.args, `--format=${r.format === 'plain' ? 'p' : 'c'}`, '--verbose', `--file=${OUTPUT}`];
	if (r.content === 'schema') args.push('--schema-only');
	if (r.content === 'data') args.push('--data-only');
	if (r.options.noOwner) args.push('--no-owner');
	if (r.options.noPrivileges) args.push('--no-privileges');
	if (r.options.clean && r.format === 'plain' && r.content !== 'data') args.push('--clean', '--if-exists');
	if (r.scope === 'schemas') for (const s of r.schemas) args.push(`--schema=${pgQuote(s)}`);
	if (r.scope === 'tables') for (const x of r.tables) args.push(`--table=${pgQuote(x.schema)}.${pgQuote(x.table)}`);
	if (r.scope !== 'database') args.push('--strict-names');
	return { tool, args, env: conn.env, shownEnv: conn.shownEnv, secrets: conn.secrets, outputArg: true, doneLine: /dumping contents of table/ };
}

export function pgRestorePlan(t: Target, tool: ToolInfo, r: RestoreRequest, info: BackupFileInfo, problems: BackupIssue[], notes: BackupIssue[]): Plan {
	common(t, tool, problems);
	const conn = pgConnection(t, tool, r.database, notes);
	if (info.kind === 'pg-custom' || info.kind === 'pg-directory') {
		const dumped = majorOf(info.dumpedBy);
		if (tool.path && tool.major !== null && dumped !== null && tool.major < dumped) problems.push({ code: 'pgRestoreTooOld', params: { tool: tool.major, dumped } });
		const args = [...conn.args, '--verbose'];
		if (r.clean) args.push('--clean', '--if-exists');
		if (r.singleTransaction) args.push('--single-transaction', '--exit-on-error');
		if (r.noOwner) args.push('--no-owner', '--no-privileges');
		args.push(r.file);
		return { tool, args, env: conn.env, shownEnv: conn.shownEnv, secrets: conn.secrets, doneLine: /processing data for table/ };
	}
	// Plain SQL: psql reads it from stdin and stops at the first error.
	if (r.clean) notes.push({ code: 'cleanIgnoredPlain' });
	const args = [...conn.args, '--no-psqlrc', '--set=ON_ERROR_STOP=1', '--quiet'];
	if (r.singleTransaction) args.push('--single-transaction');
	return { tool, args, env: conn.env, shownEnv: conn.shownEnv, secrets: conn.secrets, stdinFrom: { file: r.file, gunzip: info.gzip } };
}

// ---- MySQL / MariaDB ----

/** Values in a MySQL option file: double quotes, backslash escapes. */
const cnfValue = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;

const MYSQL_MODES = { disable: 'DISABLED', prefer: 'PREFERRED', require: 'REQUIRED', 'verify-ca': 'VERIFY_CA', 'verify-full': 'VERIFY_IDENTITY' } as const;

function mysqlConnection(t: Target, tool: ToolInfo, problems: BackupIssue[], notes: BackupIssue[]): { args: string[]; secrets: SecretFile[] } {
	const lines = ['[client]'];
	if (t.endpoint.password !== undefined && t.endpoint.password !== '') lines.push(`password=${cnfValue(t.endpoint.password)}`);
	// The option file must be the first argument.
	const secrets: SecretFile[] = [{ id: 'my.cnf', content: `${lines.join('\n')}\n`, shown: '<temp file: password>' }];
	const user = userOf(t);
	const args = [`--defaults-extra-file=${secretRef('my.cnf')}`, `--host=${hostOf(t)}`, `--port=${portOf(t, 3306)}`, '--protocol=TCP', ...(user ? [`--user=${user}`] : []), '--default-character-set=utf8mb4'];
	const tls = toolTls(t, true);
	if (tls) {
		let mode: TlsMode = tls.mode;
		// The mysql clients can not check a certificate against another name than the one they connect to.
		if (mode === 'verify-full' && certName(t)) {
			mode = 'verify-ca';
			notes.push({ code: 'tunnelHostNotChecked' });
		}
		if (tls.passphrase) problems.push({ code: 'mysqlKeyPassphrase' });
		if (tool.mariadb) {
			if (mode === 'disable') args.push('--skip-ssl');
			else if (mode !== 'prefer') args.push('--ssl', mode === 'require' ? '--skip-ssl-verify-server-cert' : '--ssl-verify-server-cert');
		} else args.push(`--ssl-mode=${MYSQL_MODES[mode]}`);
		if (mode !== 'disable') {
			if (tls.caFile) args.push(`--ssl-ca=${tls.caFile}`);
			if (tls.certFile) args.push(`--ssl-cert=${tls.certFile}`);
			if (tls.keyFile) args.push(`--ssl-key=${tls.keyFile}`);
		}
		if (tls.systemCa && !tls.caFile) notes.push({ code: 'mysqlSystemCa' });
	}
	// IAM / Entra tokens go as clear-text password (inside TLS).
	if (t.endpoint.cleartextPassword && !tool.mariadb) args.push('--enable-cleartext-plugin');
	return { args, secrets };
}

/** Positional names must not look like options. */
const positional = (name: string, problems: BackupIssue[]): string => {
	if (name.startsWith('-')) problems.push({ code: 'badName', params: { name } });
	return name;
};

export function mysqlBackupPlan(t: Target, tool: ToolInfo, r: BackupRequest, problems: BackupIssue[], notes: BackupIssue[]): Plan {
	common(t, tool, problems);
	const conn = mysqlConnection(t, tool, problems, notes);
	const serverMaria = /mariadb/i.test(t.serverVersion);
	const args = [...conn.args, '--verbose'];
	if (r.options.singleTransaction) args.push('--single-transaction');
	if (r.options.routines) args.push('--routines');
	if (r.options.events) args.push('--events');
	if (!r.options.triggers) args.push('--skip-triggers');
	if (r.options.noTablespaces) args.push('--no-tablespaces');
	// GTIDs only exist in MySQL's dump tool; MariaDB's does not know the option.
	if (r.options.gtidOff && !tool.mariadb && !serverMaria) args.push('--set-gtid-purged=OFF');
	// MySQL 8's mysqldump asks for column statistics MariaDB does not have.
	if (!tool.mariadb && serverMaria && (tool.major ?? 0) >= 8) args.push('--column-statistics=0');
	if (r.content === 'schema') args.push('--no-data');
	if (r.content === 'data') args.push('--no-create-info');
	if (r.scope === 'database') {
		if (!t.connection.database) problems.push({ code: 'noDatabase' });
		else args.push(positional(t.connection.database, problems));
	} else if (r.scope === 'schemas') args.push('--databases', ...r.schemas.map(s => positional(s, problems)));
	else {
		const schemas = [...new Set(r.tables.map(x => x.schema))];
		if (schemas.length !== 1) problems.push({ code: 'tablesOneDatabase' });
		args.push(positional(schemas[0] ?? '', problems), ...r.tables.map(x => positional(x.table, problems)));
	}
	if (serverMaria !== !!tool.mariadb) notes.push({ code: 'mysqlFlavor', params: { tool: tool.mariadb ? 'MariaDB' : 'MySQL', server: serverMaria ? 'MariaDB' : 'MySQL' } });
	return { tool, args, env: {}, shownEnv: {}, secrets: conn.secrets, stdoutTo: { gzip: !!r.options.gzip }, doneLine: /Retrieving table structure for table/ };
}

export function mysqlRestorePlan(t: Target, tool: ToolInfo, r: RestoreRequest, info: BackupFileInfo, problems: BackupIssue[], notes: BackupIssue[]): Plan {
	common(t, tool, problems);
	const conn = mysqlConnection(t, tool, problems, notes);
	if (r.singleTransaction) notes.push({ code: 'mysqlNoTransaction' });
	const args = [...conn.args];
	if (r.database) args.push(positional(r.database, problems));
	return { tool, args, env: {}, shownEnv: {}, secrets: conn.secrets, stdinFrom: { file: r.file, gunzip: info.gzip } };
}

// ---- MongoDB ----

/** pattern characters of --nsInclude taken literally. */
const nsEscape = (name: string): string => name.replace(/\\/g, '\\\\').replace(/\*/g, '\\*');

/** The connection as a mongodb:// URI (with the password), for the tool's config file. */
function mongoUri(t: Target, notes: BackupIssue[], secrets: SecretFile[], masked: boolean): { uri: string; keyPassword?: string } {
	const { connection: c, endpoint } = t;
	const srv = /^(1|true|yes)$/i.test(Object.entries(c.params ?? {}).find(([k]) => k.toLowerCase() === 'srv')?.[1] ?? '');
	const tls = toolTls(t, false);
	const legacy = new Set(['srv', 'authsource', 'tls', 'ssl', 'tlsallowinvalidcertificates', 'tlsallowinvalidhostnames', 'tlsinsecure', 'tlscafile', 'tlscertificatekeyfile', 'tlscertificatekeyfilepassword']);
	const skipped = tls ? legacy : new Set(['srv', 'authsource']);
	const query = new URLSearchParams(Object.entries(c.params ?? {}).filter(([k]) => !skipped.has(k.toLowerCase())));
	const user = userOf(t);
	const login = c.auth !== 'none' && !!user;
	if (login) query.set('authSource', Object.entries(c.params ?? {}).find(([k]) => k.toLowerCase() === 'authsource')?.[1] || 'admin');
	let keyPassword: string | undefined;
	if (tls) {
		if (tls.mode === 'disable') query.set('tls', 'false');
		else {
			query.set('tls', 'true');
			let mode = tls.mode;
			if (mode === 'verify-full' && certName(t)) {
				mode = 'verify-ca';
				notes.push({ code: 'tunnelHostNotChecked' });
			}
			if (mode === 'require' || mode === 'prefer') query.set('tlsInsecure', 'true');
			if (mode === 'verify-ca') query.set('tlsAllowInvalidHostnames', 'true');
			if (tls.caFile) query.set('tlsCAFile', tls.caFile);
			// mongodump wants certificate and key in one file.
			if (tls.cert && tls.key) {
				secrets.push({ id: 'client.pem', content: `${tls.cert.toString('utf8').trim()}\n${tls.key.toString('utf8').trim()}\n`, shown: '<temp file: client certificate>' });
				query.set('tlsCertificateKeyFile', masked ? '<temp file>' : secretRef('client.pem'));
			}
			keyPassword = tls.passphrase;
		}
	} else if (c.engine === 'documentdb') query.set('tls', 'true');
	// Through a tunnel only the one server is reachable, not the members a replica set names.
	if (endpoint.tunneled && !srv && !query.has('directConnection') && !query.has('replicaSet')) query.set('directConnection', 'true');
	const host = hostOf(t);
	const hostPart = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
	const password = endpoint.password ?? '';
	const auth = login ? `${encodeURIComponent(user)}${password ? `:${masked ? '****' : encodeURIComponent(password)}` : ''}@` : '';
	const qs = query.toString();
	return { uri: `${srv ? 'mongodb+srv' : 'mongodb'}://${auth}${srv ? hostPart : `${hostPart}:${portOf(t, 27017)}`}/${qs ? `?${qs}` : ''}`, ...(keyPassword ? { keyPassword } : {}) };
}

/** YAML double-quoted scalars take JSON string syntax. */
const yaml = (entries: Record<string, string | undefined>): string =>
	Object.entries(entries)
		.filter(([, v]) => v !== undefined)
		.map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
		.join('\n') + '\n';

function mongoConnection(t: Target, notes: BackupIssue[]): { args: string[]; secrets: SecretFile[] } {
	const secrets: SecretFile[] = [];
	const real = mongoUri(t, notes, secrets, false);
	const shown = mongoUri(t, [], [], true);
	secrets.push({ id: 'mongo.yaml', content: yaml({ uri: real.uri, sslPEMKeyPassword: real.keyPassword }), shown: `<temp file: uri ${shown.uri}>` });
	return { args: [`--config=${secretRef('mongo.yaml')}`], secrets };
}

/**
 * mongodump takes one database (--db) and in it one collection (--collection) or all but some
 * (--excludeCollection); `collections`: all collections of that database, to leave out the others.
 */
export function mongoBackupPlan(t: Target, tool: ToolInfo, r: BackupRequest, problems: BackupIssue[], notes: BackupIssue[], collections: string[] = []): Plan {
	common(t, tool, problems);
	const conn = mongoConnection(t, notes);
	const args = [...conn.args, `--archive=${OUTPUT}`];
	if (r.options.gzip) args.push('--gzip');
	if (r.scope === 'schemas') {
		if (r.schemas.length !== 1) problems.push({ code: 'mongoOneDatabase' });
		else args.push(`--db=${r.schemas[0]}`);
	}
	if (r.scope === 'tables') {
		const dbs = [...new Set(r.tables.map(x => x.schema))];
		if (dbs.length !== 1) problems.push({ code: 'tablesOneDatabase' });
		else {
			args.push(`--db=${dbs[0]}`);
			const wanted = new Set(r.tables.map(x => x.table));
			if (wanted.size === 1) args.push(`--collection=${[...wanted][0]}`);
			else for (const c of collections.filter(c => !wanted.has(c))) args.push(`--excludeCollection=${c}`);
		}
	}
	if (r.content !== 'both') notes.push({ code: 'mongoContentIgnored' });
	return { tool, args, env: {}, shownEnv: {}, secrets: conn.secrets, outputArg: true, doneLine: /done dumping/ };
}

export function mongoRestorePlan(t: Target, tool: ToolInfo, r: RestoreRequest, info: BackupFileInfo, problems: BackupIssue[], notes: BackupIssue[]): Plan {
	common(t, tool, problems);
	const conn = mongoConnection(t, notes);
	const args = [...conn.args, `--archive=${r.file}`];
	if (info.gzip) args.push('--gzip');
	if (r.clean) args.push('--drop');
	// Everything in the archive into one database.
	if (r.database) args.push('--nsFrom=$db$.$coll$', `--nsTo=${nsEscape(r.database)}.$coll$`);
	if (r.singleTransaction) notes.push({ code: 'mongoNoTransaction' });
	return { tool, args, env: {}, shownEnv: {}, secrets: conn.secrets, doneLine: /finished restoring/ };
}

// ---- shown command line ----

/** Quotes for a POSIX shell, only where needed. */
const shq = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** The command as it would be typed: masked environment, temp files named, the output file in place. */
export function showCommand(plan: Plan, output: string): string {
	const secretShown = new Map(plan.secrets.map(s => [secretRef(s.id), s.shown]));
	const arg = (a: string): string => {
		let out = a.split(OUTPUT).join(output);
		for (const [ref, shown] of secretShown) out = out.split(ref).join(shown);
		// A temp file's description is shown as is, not quoted.
		return [...secretShown.values()].some(s => out.includes(s)) ? out : shq(out);
	};
	const env = Object.entries(plan.shownEnv).map(([k, v]) => `${k}=${[...secretShown.values()].includes(v) || v === '••••' ? v : shq(v)}`);
	const tail = plan.stdinFrom ? [`< ${shq(plan.stdinFrom.file)}`] : plan.stdoutTo ? [`> ${shq(output)}`] : [];
	const head = plan.stdinFrom?.gunzip ? [`gunzip -c ${shq(plan.stdinFrom.file)} |`] : [];
	const gz = plan.stdoutTo?.gzip ? ['| gzip', `> ${shq(output)}`] : tail;
	return [...head, ...env, shq(plan.tool.path ?? plan.tool.tool), ...plan.args.map(arg), ...(plan.stdinFrom?.gunzip ? [] : plan.stdoutTo?.gzip ? gz : tail)].join(' ');
}
