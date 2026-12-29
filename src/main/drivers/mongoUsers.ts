import { BSON, type Document, type MongoClient } from 'mongodb';
import type { ObjectDefinition, ObjectGroup, ObjectInfo } from '../../shared/ipc';

/**
 * MongoDB users and custom roles for the explorer, named `name@db` the way MongoDB writes role
 * references. A definition is the mongosh call that would create it, without the password, followed by
 * the roles and privileges it ends up with. `usersInfo` never returns credentials, and they are not
 * asked for either.
 */

const { EJSON } = BSON;

/** `name@db`: the name may hold an `@` itself, the database can not. */
export function splitName(full: string, fallbackDb: string): { name: string; db: string } {
	const at = full.lastIndexOf('@');
	return at > 0 ? { name: full.slice(0, at), db: full.slice(at + 1) } : { name: full, db: fallbackDb };
}

const roleRef = (r: Document): string => `${String(r.role)}@${String(r.db)}`;

/** Users and custom roles of the connection's database and, where the login may see them, of admin. */
export async function listUsersAndRoles(client: MongoClient, database: string): Promise<ObjectGroup[]> {
	const dbs = [...new Set([database || 'admin', 'admin'])];
	const users: ObjectInfo[] = [];
	const roles: ObjectInfo[] = [];
	for (const db of dbs) {
		const found = await client
			.db(db)
			.command({ usersInfo: 1 })
			.catch(() => null);
		for (const u of (found?.users as Document[] | undefined) ?? []) users.push({ name: `${String(u.user)}@${String(u.db)}`, detail: ((u.roles as Document[] | undefined) ?? []).map(roleRef).join(', ') || undefined });
		const own = await client
			.db(db)
			.command({ rolesInfo: 1, showBuiltinRoles: false })
			.catch(() => null);
		for (const r of (own?.roles as Document[] | undefined) ?? []) roles.push({ name: `${String(r.role)}@${String(r.db)}`, detail: ((r.roles as Document[] | undefined) ?? []).map(roleRef).join(', ') || undefined });
	}
	// Without viewUser the list is empty, but the login may still read itself.
	const status = await client
		.db(database || 'admin')
		.command({ connectionStatus: 1 })
		.catch(() => null);
	for (const u of ((status?.authInfo as Document | undefined)?.authenticatedUsers as Document[] | undefined) ?? []) {
		const name = `${String(u.user)}@${String(u.db)}`;
		if (!users.some(x => x.name === name)) users.push({ name });
	}
	const byName = (a: ObjectInfo, b: ObjectInfo): number => a.name.localeCompare(b.name);
	return [...(users.length ? [{ kind: 'user' as const, items: users.sort(byName) }] : []), ...(roles.length ? [{ kind: 'role' as const, items: roles.sort(byName) }] : [])];
}

/** A value as mongosh source: JSON-like with unquoted keys where they are identifiers. */
function js(value: unknown, indent: string = ''): string {
	const inner = `${indent}  `;
	if (Array.isArray(value)) {
		if (!value.length) return '[]';
		const items = value.map(v => js(v, inner));
		const flat = `[${items.join(', ')}]`;
		return flat.length <= 80 && !flat.includes('\n') ? flat : `[\n${items.map(i => inner + i).join(',\n')}\n${indent}]`;
	}
	if (value && typeof value === 'object') {
		const plain = EJSON.serialize(value, { relaxed: true }) as Record<string, unknown>;
		const entries = Object.entries(plain);
		if (!entries.length) return '{}';
		const items = entries.map(([k, v]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${js(v, inner)}`);
		const flat = `{ ${items.join(', ')} }`;
		return flat.length <= 80 && !flat.includes('\n') ? flat : `{\n${items.map(i => inner + i).join(',\n')}\n${indent}}`;
	}
	return JSON.stringify(value) ?? 'null';
}

/** Privileges as comment lines: one per resource with its actions. */
function privilegeLines(privileges: Document[] | undefined): string[] {
	return (privileges ?? []).map(p => {
		const r = (p.resource ?? {}) as Document;
		const where = r.cluster
			? 'cluster'
			: r.anyResource
				? 'any resource'
				: 'db' in r && 'collection' in r
					? `${r.db === '' ? '<every db>' : String(r.db)}.${r.collection === '' ? '<every collection>' : String(r.collection)}`
					: JSON.stringify(EJSON.serialize(r, { relaxed: true }));
		return `//   ${where}: ${((p.actions as string[] | undefined) ?? []).join(', ')}`;
	});
}

const notAllowed = (err: unknown): boolean => /not authori[sz]ed|unauthorized|requires authentication/i.test(err instanceof Error ? err.message : String(err));

export async function mongoDefinition(client: MongoClient, kind: string, full: string, database: string): Promise<ObjectDefinition | null> {
	const { name, db } = splitName(full, database || 'admin');
	const ask = (command: Document): Promise<Document> =>
		client
			.db(db)
			.command(command)
			.catch(err => Promise.reject(notAllowed(err) ? new Error(`Not allowed: reading ${kind === 'role' ? 'roles' : 'users'} of ${db} needs the ${kind === 'role' ? 'viewRole' : 'viewUser'} action there`) : err));
	if (kind === 'user') {
		const [withPrivileges, withRestrictions] = await Promise.all([
			ask({ usersInfo: { user: name, db }, showPrivileges: true }),
			// Restrictions and privileges can not be asked for in one call.
			ask({ usersInfo: { user: name, db }, showAuthenticationRestrictions: true }).catch(() => null),
		]);
		const u = (withPrivileges.users as Document[] | undefined)?.[0];
		if (!u) return null;
		const restrictions = ((withRestrictions?.users as Document[] | undefined)?.[0]?.authenticationRestrictions as Document[] | undefined) ?? [];
		const spec: Document = {
			user: name,
			pwd: '<password>',
			...(u.customData && Object.keys(u.customData as Document).length ? { customData: u.customData } : {}),
			roles: ((u.roles as Document[] | undefined) ?? []).map(r => ({ role: r.role, db: r.db })),
			...(restrictions.length ? { authenticationRestrictions: restrictions } : {}),
			...(Array.isArray(u.mechanisms) ? { mechanisms: u.mechanisms } : {}),
		};
		const inherited = ((u.inheritedRoles as Document[] | undefined) ?? []).map(roleRef).sort();
		return {
			language: 'javascript',
			text: [
				'// The password is not shown: passwordPrompt() asks for one.',
				`use ${db}`,
				// mongosh asks for it when this runs.
				`db.createUser(${js(spec).replace('pwd: "<password>"', 'pwd: passwordPrompt()')})`,
				...(inherited.length ? ['', `// Roles, inherited ones included: ${inherited.join(', ')}`] : []),
				...((u.inheritedPrivileges as Document[] | undefined)?.length ? ['', '// Privileges through these roles:', ...privilegeLines(u.inheritedPrivileges as Document[])] : []),
			].join('\n'),
		};
	}
	if (kind === 'role') {
		const answer = await ask({ rolesInfo: { role: name, db }, showPrivileges: true, showAuthenticationRestrictions: true });
		const r = (answer.roles as Document[] | undefined)?.[0];
		if (!r) return null;
		const restrictions = ((r.authenticationRestrictions as Document[][] | undefined) ?? []).flat();
		const spec: Document = {
			role: name,
			privileges: ((r.privileges as Document[] | undefined) ?? []).map(p => ({ resource: p.resource, actions: p.actions })),
			roles: ((r.roles as Document[] | undefined) ?? []).map(x => ({ role: x.role, db: x.db })),
			...(restrictions.length ? { authenticationRestrictions: restrictions } : {}),
		};
		const inherited = ((r.inheritedRoles as Document[] | undefined) ?? []).map(roleRef).sort();
		return {
			language: 'javascript',
			text: [
				`use ${db}`,
				`db.createRole(${js(spec)})`,
				...(inherited.length ? ['', `// Inherited roles: ${inherited.join(', ')}`] : []),
				...((r.inheritedPrivileges as Document[] | undefined)?.length ? ['', '// All privileges, inherited ones included:', ...privilegeLines(r.inheritedPrivileges as Document[])] : []),
			].join('\n'),
		};
	}
	return null;
}
