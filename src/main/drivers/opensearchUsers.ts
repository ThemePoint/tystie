import type { ObjectDefinition, ObjectGroup, ObjectInfo } from '../../shared/ipc';

/**
 * Users and roles of OpenSearch's security plugin (`_plugins/_security/api`). A definition is the entry as
 * it would stand in the plugin's configuration (internal_users / roles) with the role mappings that
 * concern it. Password hashes are dropped (the API sends them empty anyway). Without the security plugin,
 * or without the rights for its API, only the logged-in user is listed (from authinfo), or nothing.
 */

export type Get = (path: string) => Promise<{ status: number; json?: unknown }>;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const API = '_plugins/_security/api';

async function read(get: Get, path: string): Promise<Json | null> {
	const reply = await get(path).catch(() => null);
	return reply && reply.status >= 200 && reply.status < 300 ? obj(reply.json) : null;
}

const NOT_ALLOWED = 'Not allowed: the security API needs an admin user (all_access or security_manager)';

export async function listSecurity(get: Get): Promise<ObjectGroup[]> {
	const [users, roles] = await Promise.all([read(get, `${API}/internalusers`), read(get, `${API}/roles`)]);
	const visible = (all: Json | null): [string, Json][] =>
		Object.entries(all ?? {})
			.map(([name, v]): [string, Json] => [name, obj(v)])
			.filter(([, v]) => !v.hidden)
			.sort(([a], [b]) => a.localeCompare(b));
	const userItems: ObjectInfo[] = visible(users).map(([name, v]) => ({ name, detail: [...list(v.backend_roles), ...list(v.opendistro_security_roles)].join(', ') || undefined }));
	if (!users) {
		const me = await read(get, '_plugins/_security/authinfo');
		if (me?.user_name) userItems.push({ name: String(me.user_name), detail: list(me.roles).join(', ') || undefined });
	}
	const roleItems: ObjectInfo[] = visible(roles).map(([name, v]) => ({ name, detail: v.reserved ? 'reserved' : undefined }));
	return [...(roleItems.length ? [{ kind: 'role' as const, items: roleItems }] : []), ...(userItems.length ? [{ kind: 'user' as const, items: userItems }] : [])];
}

/** The fields an entry is set up with: status flags (reserved, static, hidden) and empty lists are left out. */
const settable = (v: Json): Json => Object.fromEntries(Object.entries(v).filter(([k, x]) => !['hash', 'password', 'reserved', 'static', 'hidden'].includes(k) && !(Array.isArray(x) ? !x.length : x && typeof x === 'object' && !Object.keys(x).length)));

export async function securityDefinition(get: Get, kind: string, name: string): Promise<ObjectDefinition | null> {
	if (kind !== 'user' && kind !== 'role') return null;
	const path = `${API}/${kind === 'user' ? 'internalusers' : 'roles'}/${encodeURIComponent(name)}`;
	const reply = await get(path);
	if (reply.status === 404) return null;
	if (reply.status === 401 || reply.status === 403) throw new Error(NOT_ALLOWED);
	if (reply.status < 200 || reply.status >= 300) throw new Error(`OpenSearch answered HTTP ${reply.status}`);
	const entry = obj(obj(reply.json)[name]);
	const mappings = Object.entries((await read(get, `${API}/rolesmapping`)) ?? {})
		.map(([role, v]): [string, Json] => [role, obj(v)])
		.filter(([role, m]) => (kind === 'role' ? role === name : list(m.users).includes(name) || list(m.backend_roles).some(b => list(entry.backend_roles).includes(b))))
		.map(([role, m]) => [role, settable(m)]);
	const doc = {
		[kind === 'user' ? 'internalusers' : 'roles']: { [name]: settable(entry) },
		...(mappings.length ? { rolesmapping: Object.fromEntries(mappings) } : {}),
	};
	return { language: 'json', text: JSON.stringify(doc, null, 2) };
}
