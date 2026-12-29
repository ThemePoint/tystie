import type { QueryResult } from '../../../shared/ipc';
import type { PlatformId } from '../../../shared/platforms';
import { literal, quoteIdent } from '../../../shared/sqlNames';

/**
 * Users and roles of MySQL/MariaDB, SQL Server, ClickHouse and Cassandra as the statements that would
 * set them up again, read with several read-only queries. Passwords and their hashes are cut out of what
 * the server prints (SHOW CREATE USER, MariaDB's SHOW GRANTS) and never asked for elsewhere.
 */

export type Ask = (sql: string) => Promise<QueryResult>;

const column = (r: QueryResult, name: string): number => r.columns.findIndex(c => c.toLowerCase() === name.toLowerCase());
const values = (r: QueryResult, name: string): (string | null)[] => {
	const i = column(r, name);
	return i < 0 ? [] : r.rows.map(row => row[i] ?? null);
};
const records = (r: QueryResult): Record<string, string | null>[] => r.rows.map(row => Object.fromEntries(r.columns.map((c, i) => [c.toLowerCase(), row[i] ?? null])));
const firstColumn = (r: QueryResult): string[] => r.rows.map(row => row[0] ?? '').filter(Boolean);
const section = (lines: string[]): string => lines.join('\n');
const statement = (s: string): string => (s.trim().endsWith(';') ? s.trim() : `${s.trim()};`);

/** A quoted string as MySQL and ClickHouse print it (backslash or doubled-quote escapes). */
const QUOTED = String.raw`'(?:[^'\\]|\\.|'')*'`;
const HIDDEN = '-- The password (or its hash) is not shown.';

/** MySQL/MariaDB: `IDENTIFIED WITH plugin AS 'hash'`, `IDENTIFIED BY PASSWORD 'hash'`, `VIA plugin USING 'hash'` lose their secret. */
export function stripMysqlSecrets(sql: string): { sql: string; stripped: boolean } {
	const out = sql.replace(new RegExp(String.raw`\s+IDENTIFIED\s+BY\s+(?:PASSWORD\s+)?${QUOTED}`, 'gi'), '').replace(new RegExp(String.raw`\s+(?:AS|USING)\s+(?:${QUOTED}|0x[0-9a-f]+|PASSWORD\s*\(\s*${QUOTED}\s*\))`, 'gi'), '');
	return { sql: out, stripped: out !== sql };
}

/** ClickHouse: `IDENTIFIED WITH sha256_hash BY 'hash' SALT 'salt'` keeps only the method. */
export function stripClickHouseSecrets(sql: string): { sql: string; stripped: boolean } {
	const out = sql.replace(new RegExp(String.raw`\s+(?:BY|SALT)\s+${QUOTED}`, 'gi'), '');
	return { sql: out, stripped: out !== sql };
}

/** `user@host` from the explorer (the user may hold an `@`, the host can not); MariaDB roles have no host. */
export function splitAccount(name: string): { user: string; host: string | null } {
	const at = name.lastIndexOf('@');
	return at > 0 ? { user: name.slice(0, at), host: name.slice(at + 1) } : { user: name, host: null };
}

export async function mysqlAccount(engine: PlatformId, kind: 'user' | 'role', name: string, ask: Ask): Promise<string | null> {
	const { user, host } = splitAccount(name);
	const lit = (s: string): string => literal(engine, s);
	const q = (s: string): string => quoteIdent(engine, s);
	const account = host === null ? lit(user) : `${lit(user)}@${lit(host)}`;
	const shown = host === null ? q(user) : `${q(user)}@${q(host)}`;
	let hidden = false;
	const parts: string[] = [];
	if (kind === 'user') {
		const create = stripMysqlSecrets(firstColumn(await ask(`SHOW CREATE USER ${account}`))[0] ?? '');
		if (!create.sql) return null;
		hidden ||= create.stripped;
		parts.push(statement(create.sql));
	} else parts.push(`CREATE ROLE ${shown};`);
	const grants = firstColumn(await ask(`SHOW GRANTS FOR ${account}`)).map(stripMysqlSecrets);
	hidden ||= grants.some(g => g.stripped);
	if (grants.length) parts.push(section(grants.map(g => statement(g.sql))));
	if (kind === 'role') {
		// Who has the role: MySQL 8 keeps it in role_edges, MariaDB in roles_mapping. Not every login may read either.
		const members = await ask(`SELECT to_user AS user, to_host AS host FROM mysql.role_edges WHERE from_user = ${lit(user)}${host === null ? '' : ` AND from_host = ${lit(host)}`}`)
			.catch(() => ask(`SELECT User AS user, Host AS host FROM mysql.roles_mapping WHERE Role = ${lit(user)} AND User <> ''`))
			.catch(() => null);
		const lines = members ? records(members).map(m => `GRANT ${shown} TO ${q(m.user ?? '')}@${q(m.host ?? '')};`) : [];
		if (lines.length) parts.push(section(['-- Granted to', ...lines]));
	}
	return [...(hidden ? [HIDDEN] : []), ...parts].join('\n\n');
}

export async function clickHouseAccount(engine: PlatformId, kind: 'user' | 'role', name: string, ask: Ask): Promise<string | null> {
	const q = quoteIdent(engine, name);
	// Gone in the meantime: no definition (the page says so) instead of the server's error.
	const shown = await ask(`SHOW CREATE ${kind === 'role' ? 'ROLE' : 'USER'} ${q}`).catch(err => (/UNKNOWN_(USER|ROLE)/.test(String(err instanceof Error ? err.message : err)) ? null : Promise.reject(err)));
	if (!shown) return null;
	const create = stripClickHouseSecrets(firstColumn(shown)[0] ?? '');
	if (!create.sql) return null;
	const grants = firstColumn(await ask(`SHOW GRANTS FOR ${q}`)).map(stripClickHouseSecrets);
	const parts = [statement(create.sql), ...(grants.length ? [section(grants.map(g => statement(g.sql)))] : [])];
	if (kind === 'role') {
		const members = await ask(`SELECT user_name, role_name FROM system.role_grants WHERE granted_role_name = ${literal(engine, name)}`).catch(() => null);
		const lines = members ? records(members).map(m => `GRANT ${q} TO ${quoteIdent(engine, m.user_name ?? m.role_name ?? '')};`) : [];
		if (lines.length) parts.push(section(['-- Granted to', ...lines]));
	}
	return [...(create.stripped || grants.some(g => g.stripped) ? [HIDDEN] : []), ...parts].join('\n\n');
}

/** SQL Server: the user's login (or how it logs in), role memberships, permissions in this database and owned schemas. */
export async function sqlServerPrincipal(engine: PlatformId, name: string, ask: Ask): Promise<string | null> {
	const n = `N${literal(engine, name)}`;
	const q = (s: string): string => quoteIdent(engine, s);
	const [principal, members, permissions, schemas] = await Promise.all([
		ask(`SELECT dp.type, dp.authentication_type_desc AS auth, dp.default_schema_name AS default_schema, sp.name AS login, USER_NAME(dp.owning_principal_id) AS owner
			FROM sys.database_principals dp LEFT JOIN sys.server_principals sp ON sp.sid = dp.sid WHERE dp.name = ${n}`),
		ask(`SELECT r.name AS role, m.name AS member FROM sys.database_role_members rm
			JOIN sys.database_principals r ON r.principal_id = rm.role_principal_id JOIN sys.database_principals m ON m.principal_id = rm.member_principal_id
			WHERE m.name = ${n} OR r.name = ${n} ORDER BY r.name, m.name`),
		ask(`SELECT p.state_desc AS state, p.permission_name AS permission, p.class, p.class_desc,
				CASE p.class
					WHEN 0 THEN ''
					WHEN 1 THEN QUOTENAME(OBJECT_SCHEMA_NAME(p.major_id)) + '.' + QUOTENAME(OBJECT_NAME(p.major_id)) + COALESCE(' (' + QUOTENAME(COL_NAME(p.major_id, p.minor_id)) + ')', '')
					WHEN 3 THEN 'SCHEMA::' + QUOTENAME(SCHEMA_NAME(p.major_id))
					WHEN 4 THEN (SELECT CASE d.type WHEN 'R' THEN 'ROLE::' WHEN 'A' THEN 'APPLICATION ROLE::' ELSE 'USER::' END + QUOTENAME(d.name) FROM sys.database_principals d WHERE d.principal_id = p.major_id)
					WHEN 6 THEN (SELECT 'TYPE::' + QUOTENAME(SCHEMA_NAME(t.schema_id)) + '.' + QUOTENAME(t.name) FROM sys.types t WHERE t.user_type_id = p.major_id)
				END AS target
			FROM sys.database_permissions p JOIN sys.database_principals g ON g.principal_id = p.grantee_principal_id
			WHERE g.name = ${n} ORDER BY p.class, target, p.permission_name`),
		ask(`SELECT name FROM sys.schemas WHERE principal_id = DATABASE_PRINCIPAL_ID(${n}) AND name <> ${n} ORDER BY name`),
	]);
	const p = records(principal)[0];
	if (!p) return null;
	const parts: string[] = [];
	const type = (p.type ?? '').trim();
	if (type === 'R') parts.push(`CREATE ROLE ${q(name)}${p.owner && p.owner !== 'dbo' ? ` AUTHORIZATION ${q(p.owner)}` : ''};`);
	else if (type === 'A') parts.push(`-- Application role, its password is not shown.\nCREATE APPLICATION ROLE ${q(name)}${p.default_schema ? ` WITH DEFAULT_SCHEMA = ${q(p.default_schema)}` : ''};`);
	else {
		const schema = p.default_schema ? ` WITH DEFAULT_SCHEMA = ${q(p.default_schema)}` : '';
		if (type === 'E' || type === 'X') parts.push(`CREATE USER ${q(name)} FROM EXTERNAL PROVIDER${schema};`);
		else if (p.auth === 'NONE') parts.push(`CREATE USER ${q(name)} WITHOUT LOGIN${schema};`);
		else if (p.auth === 'DATABASE') parts.push(`-- Contained database user, its password is not shown.\nCREATE USER ${q(name)}${schema};`);
		else if (p.login) parts.push(`CREATE USER ${q(name)} FOR LOGIN ${q(p.login)}${schema};`);
		else parts.push(`-- No login has this user's SID (an orphaned user, or no permission to see server logins).\nCREATE USER ${q(name)}${schema};`);
	}
	const membership = records(members);
	const memberOf = membership.filter(m => m.member === name).map(m => `ALTER ROLE ${q(m.role ?? '')} ADD MEMBER ${q(name)};`);
	const hasMembers = membership.filter(m => m.role === name && m.member !== name).map(m => `ALTER ROLE ${q(name)} ADD MEMBER ${q(m.member ?? '')};`);
	if (memberOf.length) parts.push(section(memberOf));
	if (hasMembers.length) parts.push(section(['-- Members', ...hasMembers]));
	// Permissions on the same target with the same state in one statement: GRANT SELECT, INSERT ON …
	const grouped = new Map<string, { state: string; target: string | null; classDesc: string; permissions: string[] }>();
	for (const r of records(permissions)) {
		const key = `${r.state}|${r.class}|${r.target ?? r.class_desc}`;
		const g = grouped.get(key) ?? { state: r.state ?? 'GRANT', target: r.target, classDesc: r.class_desc ?? '', permissions: [] };
		g.permissions.push(r.permission ?? '');
		grouped.set(key, g);
	}
	const grants = [...grouped.values()].map(g => {
		const verb = g.state === 'DENY' ? 'DENY' : g.state === 'REVOKE' ? 'REVOKE' : 'GRANT';
		const option = g.state === 'GRANT_WITH_GRANT_OPTION' ? ' WITH GRANT OPTION' : '';
		if (g.target === null) return `-- ${verb} ${g.permissions.join(', ')} on a ${g.classDesc.toLowerCase().replace(/_/g, ' ')}`;
		return `${verb} ${g.permissions.join(', ')}${g.target ? ` ON ${g.target}` : ''} ${verb === 'REVOKE' ? 'FROM' : 'TO'} ${q(name)}${option};`;
	});
	if (grants.length) parts.push(section(grants));
	const owned = values(schemas, 'name').map(s => `ALTER AUTHORIZATION ON SCHEMA::${q(s ?? '')} TO ${q(name)};`);
	if (owned.length) parts.push(section(owned));
	return parts.join('\n\n');
}

/** Cassandra `<keyspace shop>` / `<table shop.orders>` / `<all keyspaces>` as CQL resource names. */
export function cqlResource(resource: string): string {
	const inner = resource.replace(/^<|>$/g, '');
	const m = /^(all keyspaces|all roles|all functions|all mbeans|keyspace|table|role|function|functions in keyspace|mbean)\s*(.*)$/i.exec(inner);
	return m ? `${m[1].toUpperCase()}${m[2] ? ` ${m[2]}` : ''}` : inner;
}

export async function cassandraRole(engine: PlatformId, name: string, ask: Ask): Promise<string | null> {
	const [role, permissions] = await Promise.all([
		ask(`SELECT role, can_login, is_superuser, member_of FROM system_auth.roles WHERE role = ${literal(engine, name)}`),
		ask(`LIST ALL PERMISSIONS OF ${quoteIdent(engine, name)} NORECURSIVE`).catch(() => null),
	]);
	const r = records(role)[0];
	if (!r) return null;
	const q = quoteIdent(engine, name);
	const parts = [`${r.can_login === 'true' ? '-- The password is not shown.\n' : ''}CREATE ROLE ${q} WITH LOGIN = ${r.can_login ?? 'false'} AND SUPERUSER = ${r.is_superuser ?? 'false'};`];
	let memberOf: string[] = [];
	try {
		memberOf = r.member_of ? (JSON.parse(r.member_of) as string[]) : [];
	} catch {
		memberOf = [];
	}
	if (memberOf.length) parts.push(section(memberOf.map(m => `GRANT ${quoteIdent(engine, m)} TO ${q};`)));
	const grants = permissions ? records(permissions).map(p => `GRANT ${p.permission} ON ${cqlResource(p.resource ?? '')} TO ${q};`) : [];
	if (grants.length) parts.push(section(grants));
	else if (!permissions) parts.push('-- Permissions can not be listed (the server allows everything, or this login may not see them).');
	return parts.join('\n\n');
}
