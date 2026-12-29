import type { ObjectDefinition, ObjectKind, QueryResult } from '../../../shared/ipc';
import { dialectOf, type PlatformId } from '../../../shared/platforms';
import { literal, quoteIdent } from '../../../shared/sqlNames';
import { cassandraRole, clickHouseAccount, mysqlAccount, sqlServerPrincipal, type Ask } from './userDefinitions';

/**
 * The definition of a function, sequence, type, trigger, … as SQL, read with ordinary read-only queries
 * (catalog functions, SHOW CREATE, OBJECT_DEFINITION). Only for what the database can describe.
 */

export interface DefinitionTarget {
	engine: PlatformId;
	/** Empty for objects outside the schemas (extensions, roles, …). */
	schema: string;
	kind: ObjectKind;
	name: string;
	/** What the explorer shows next to the name: a function's arguments, a trigger's table. */
	detail?: string;
}

type Plan =
	| {
			sql: string;
			/** Picks the definition out of the result (default: first value). */
			read?: (result: QueryResult) => string | null;
	  }
	/** Several queries put together (users and roles). */
	| { run: (ask: Ask) => Promise<string | null> }
	/** Read by the driver in main: platforms without SQL (see DriverSession.objectDefinition). */
	| { native: true };

/** What the definition is written in, for highlighting. */
export type DefinitionLanguage = 'sql' | ObjectDefinition['language'];
export interface Definition {
	text: string;
	language: DefinitionLanguage;
}

const first = (r: QueryResult): string | null => r.rows[0]?.[0] ?? null;
/** SHOW CREATE … answers with several columns, the statement is in the one named "Create …" or "SQL Original Statement". */
const createColumn = (r: QueryResult): string | null => {
	const i = r.columns.findIndex(c => /^create (function|procedure|event|trigger|table|view)$|^sql original statement$/i.test(c));
	return i >= 0 ? (r.rows[0]?.[i] ?? null) : null;
};

function postgres(t: DefinitionTarget): Plan | null {
	const s = literal(t.engine, t.schema);
	const n = literal(t.engine, t.name);
	const ns = `join pg_namespace n on n.oid = %s where n.nspname = ${s}`;
	switch (t.kind) {
		case 'function':
		case 'procedure':
			return {
				sql: `select pg_get_functiondef(p.oid) from pg_proc p ${ns.replace('%s', 'p.pronamespace')} and p.proname = ${n}${t.detail !== undefined ? ` and pg_get_function_identity_arguments(p.oid) = ${literal(t.engine, t.detail)}` : ''} limit 1`,
			};
		case 'sequence':
			return {
				sql: `select format(E'CREATE SEQUENCE %I.%I\\n\\tAS %s\\n\\tINCREMENT BY %s\\n\\tMINVALUE %s\\n\\tMAXVALUE %s\\n\\tSTART WITH %s\\n\\tCACHE %s%s;', schemaname, sequencename, data_type, increment_by, min_value, max_value, start_value, cache_size, case when cycle then E'\\n\\tCYCLE' else '' end)
					|| coalesce(E'\\n\\n-- Last value: ' || last_value, E'\\n\\n-- Not used yet') from pg_sequences where schemaname = ${s} and sequencename = ${n}`,
			};
		case 'type':
			// Enums, domains and composite types: the three kinds the explorer lists.
			return {
				sql: `select case t.typtype
					when 'e' then format(E'CREATE TYPE %I.%I AS ENUM (\\n\\t%s\\n);', n.nspname, t.typname, (select string_agg(quote_literal(e.enumlabel), E',\\n\\t' order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid))
					when 'd' then format('CREATE DOMAIN %I.%I AS %s%s%s;', n.nspname, t.typname, format_type(t.typbasetype, t.typtypmod), case when t.typnotnull then ' NOT NULL' else '' end,
						coalesce((select string_agg(E'\\n\\t' || pg_get_constraintdef(c.oid), '') from pg_constraint c where c.contypid = t.oid), ''))
					else format(E'CREATE TYPE %I.%I AS (\\n\\t%s\\n);', n.nspname, t.typname, (select string_agg(format('%I %s', a.attname, format_type(a.atttypid, a.atttypmod)), E',\\n\\t' order by a.attnum) from pg_attribute a where a.attrelid = t.typrelid and a.attnum > 0 and not a.attisdropped))
					end from pg_type t ${ns.replace('%s', 't.typnamespace')} and t.typname = ${n}`,
			};
		case 'trigger':
			return {
				sql: `select pg_get_triggerdef(tg.oid, true) || ';' from pg_trigger tg join pg_class c on c.oid = tg.tgrelid ${ns.replace('%s', 'c.relnamespace')} and tg.tgname = ${n}${t.detail ? ` and c.relname = ${literal(t.engine, t.detail)}` : ''} limit 1`,
			};
		case 'extension':
			return { sql: `select format('CREATE EXTENSION %I VERSION %L SCHEMA %I;', e.extname, e.extversion, n.nspname) from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = ${n}` };
		case 'role':
		case 'user':
			// CockroachDB has no aclexplode, Greenplum (PostgreSQL 9.4) no rolbypassrls.
			if (t.engine === 'cockroachdb' || t.engine === 'greenplum') return null;
			// Attributes, memberships, settings, grants in this database (an owner's own rights left out) and owned schemas,
			// as statements. No password: pg_roles masks it.
			return {
				sql: `select concat_ws(E'\\n\\n',
					format('CREATE ROLE %I WITH %s;', r.rolname, concat_ws(' ',
						case when r.rolcanlogin then 'LOGIN' else 'NOLOGIN' end,
						case when r.rolsuper then 'SUPERUSER' else 'NOSUPERUSER' end,
						case when r.rolcreatedb then 'CREATEDB' else 'NOCREATEDB' end,
						case when r.rolcreaterole then 'CREATEROLE' else 'NOCREATEROLE' end,
						case when r.rolinherit then 'INHERIT' else 'NOINHERIT' end,
						case when r.rolreplication then 'REPLICATION' else 'NOREPLICATION' end,
						case when r.rolbypassrls then 'BYPASSRLS' end,
						case when r.rolconnlimit >= 0 then 'CONNECTION LIMIT ' || r.rolconnlimit end,
						case when r.rolvaliduntil is not null then 'VALID UNTIL ' || quote_literal(r.rolvaliduntil::text) end)),
					(select string_agg(format('GRANT %I TO %I%s;', g.rolname, r.rolname, case when m.admin_option then ' WITH ADMIN OPTION' else '' end), E'\\n' order by g.rolname)
						from pg_auth_members m join pg_roles g on g.oid = m.roleid where m.member = r.oid),
					(select string_agg(format('GRANT %I TO %I;', r.rolname, u.rolname), E'\\n' order by u.rolname)
						from pg_auth_members m join pg_roles u on u.oid = m.member where m.roleid = r.oid),
					(select string_agg(format('ALTER ROLE %I SET %s = %L;', r.rolname, split_part(c, '=', 1), substr(c, strpos(c, '=') + 1)), E'\\n') from unnest(r.rolconfig) c),
					(select string_agg(format('GRANT %s ON DATABASE %I TO %I;', p.privs, current_database(), r.rolname), E'\\n') from (
						select string_agg(a.privilege_type, ', ' order by a.privilege_type) as privs
						from pg_database d, aclexplode(d.datacl) a where d.datname = current_database() and a.grantee = r.oid and a.grantee <> d.datdba) p where p.privs is not null),
					(select string_agg(format('GRANT %s ON SCHEMA %I TO %I;', p.privs, p.nspname, r.rolname), E'\\n' order by p.nspname) from (
						select n.nspname, string_agg(a.privilege_type, ', ' order by a.privilege_type) as privs
						from pg_namespace n, aclexplode(n.nspacl) a
						where a.grantee = r.oid and a.grantee <> n.nspowner and n.nspname !~ '^pg_' and n.nspname <> 'information_schema' group by n.nspname) p),
					(select string_agg(format('GRANT %s ON %I.%I TO %I;', p.privs, p.nspname, p.relname, r.rolname), E'\\n' order by p.nspname, p.relname) from (
						select n.nspname, c.relname, string_agg(a.privilege_type, ', ' order by a.privilege_type) as privs
						from pg_class c join pg_namespace n on n.oid = c.relnamespace, aclexplode(c.relacl) a
						where a.grantee = r.oid and a.grantee <> c.relowner and c.relkind in ('r', 'v', 'm', 'p', 'f', 'S') and n.nspname not in ('pg_catalog', 'information_schema')
						group by n.nspname, c.relname limit 1000) p),
					(select string_agg(format('ALTER SCHEMA %I OWNER TO %I;', n.nspname, r.rolname), E'\\n' order by n.nspname)
						from pg_namespace n where n.nspowner = r.oid and n.nspname !~ '^pg_' and n.nspname <> 'information_schema'))
					from pg_roles r where r.rolname = ${n}`,
			};
		case 'eventTrigger':
			return {
				sql: `select format(E'CREATE EVENT TRIGGER %I ON %s%s\\n\\tEXECUTE FUNCTION %s();', evtname, evtevent, coalesce(E'\\n\\tWHEN TAG IN (' || (select string_agg(quote_literal(x), ', ') from unnest(evttags) x) || ')', ''), evtfoid::regproc) from pg_event_trigger where evtname = ${n}`,
			};
		default:
			return null;
	}
}

function mysql(t: DefinitionTarget): Plan | null {
	if (t.kind === 'user' || t.kind === 'role') {
		const kind = t.kind;
		return { run: ask => mysqlAccount(t.engine, kind, t.name, ask) };
	}
	const q = (x: string): string => quoteIdent(t.engine, x);
	const what = { function: 'FUNCTION', procedure: 'PROCEDURE', trigger: 'TRIGGER', event: 'EVENT' }[t.kind as string];
	return what ? { sql: `SHOW CREATE ${what} ${q(t.schema)}.${q(t.name)}`, read: createColumn } : null;
}

function sqlserver(t: DefinitionTarget): Plan | null {
	if (t.kind === 'user' || t.kind === 'role') return { run: ask => sqlServerPrincipal(t.engine, t.name, ask) };
	const full = literal(t.engine, `${quoteIdent(t.engine, t.schema)}.${quoteIdent(t.engine, t.name)}`);
	if (t.kind === 'function' || t.kind === 'procedure' || t.kind === 'trigger') return { sql: `SELECT OBJECT_DEFINITION(OBJECT_ID(${full}))` };
	if (t.kind === 'sequence')
		return {
			sql: `SELECT CONCAT('CREATE SEQUENCE ', ${literal(t.engine, `${quoteIdent(t.engine, t.schema)}.${quoteIdent(t.engine, t.name)}`)}, CHAR(10), CHAR(9), 'AS ', TYPE_NAME(user_type_id), CHAR(10), CHAR(9), 'START WITH ', CAST(start_value AS varchar(40)), CHAR(10), CHAR(9), 'INCREMENT BY ', CAST(increment AS varchar(40)), CHAR(10), CHAR(9), 'MINVALUE ', CAST(minimum_value AS varchar(40)), CHAR(10), CHAR(9), 'MAXVALUE ', CAST(maximum_value AS varchar(40)), CASE WHEN is_cycling = 1 THEN CONCAT(CHAR(10), CHAR(9), 'CYCLE') ELSE '' END, ';', CHAR(10), CHAR(10), '-- Current value: ', CAST(current_value AS varchar(40))) FROM sys.sequences WHERE object_id = OBJECT_ID(${full})`,
		};
	return null;
}

function plan(t: DefinitionTarget): Plan | null {
	switch (dialectOf(t.engine)) {
		case 'postgres':
			// Redshift has no pg_get_functiondef or pg_sequences.
			return t.engine === 'redshift' ? null : postgres(t);
		case 'mysql':
			return mysql(t);
		case 'sqlserver':
			return sqlserver(t);
		case 'clickhouse':
			return t.kind === 'user' || t.kind === 'role' ? { run: ask => clickHouseAccount(t.engine, t.kind as 'user' | 'role', t.name, ask) } : null;
		case 'cassandra':
			return t.kind === 'role' ? { run: ask => cassandraRole(t.engine, t.name, ask) } : null;
		// Users (and MongoDB's roles) read by the driver; BullMQ shares Redis' dialect but has no users.
		case 'broker':
		case 'mongodb':
			return t.kind === 'user' || t.kind === 'role' ? { native: true } : null;
		case 'redis':
			return t.kind === 'user' && t.engine !== 'bullmq' ? { native: true } : null;
		default:
			return null;
	}
}

/** Whether the definition of this kind of object can be shown for the engine. */
export const canShowDefinition = (t: Omit<DefinitionTarget, 'name'>): boolean => plan({ ...t, name: 'x' }) !== null;

/** Reads the definition; null when the database did not return one (e.g. no rights to see it). */
export async function readDefinition(connectionId: string, t: DefinitionTarget): Promise<Definition | null> {
	const p = plan(t);
	if (!p) return null;
	const clean = (text: string | null | undefined): string | null => (text?.trim() ? text.trim() : null);
	if ('native' in p) {
		const found = await window.api.connections.objectDefinition(connectionId, t.kind, t.name, t.detail);
		const text = clean(found?.text);
		return found && text ? { text, language: found.language } : null;
	}
	if ('run' in p) {
		const text = clean(await p.run(sql => window.api.connections.query(connectionId, sql, 1000)));
		return text ? { text, language: 'sql' } : null;
	}
	const result = await window.api.connections.query(connectionId, p.sql, 5);
	const text = clean((p.read ?? first)(result));
	return text ? { text, language: 'sql' } : null;
}
