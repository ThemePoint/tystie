import type { ObjectDefinition, ObjectGroup } from '../../shared/ipc';

/**
 * RabbitMQ users for the explorer: the list with their tags, and one user as the `rabbitmqctl` commands
 * that would set it up again (tags, permissions per vhost, topic permissions, limits). The password hash
 * the API returns is never used. Seeing other users needs the administrator tag: without it the list
 * holds only the logged-in user.
 */

export type UsersRequest = <T>(method: string, path: string) => Promise<T>;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

/** 3.8 sends tags as "a,b", later versions as a list. */
export const tagsOf = (v: unknown): string[] => (Array.isArray(v) ? v.map(str) : str(v).split(',')).map(s => s.trim()).filter(Boolean);

/** The API answers 401 to a logged-in user who lacks the tag; the request helper reads that as a failed login. */
const denied = (err: unknown): boolean => /login failed|not_authori[sz]ed|access_refused|not administrator/i.test(err instanceof Error ? err.message : String(err));
const NOT_ALLOWED = 'Not allowed: users and their permissions need the administrator tag';

export async function listUsers(request: UsersRequest): Promise<ObjectGroup[]> {
	try {
		const users = await request<unknown[]>('GET', 'users');
		const items = users
			.map(obj)
			.map(u => ({ name: str(u.name), detail: tagsOf(u.tags).join(', ') || undefined }))
			.sort((a, b) => a.name.localeCompare(b.name));
		return [{ kind: 'user', items }];
	} catch {
		// No administrator tag: at least the user this connection logs in as.
		const me = obj(await request<unknown>('GET', 'whoami').catch(() => null));
		return me.name ? [{ kind: 'user', items: [{ name: str(me.name), detail: tagsOf(me.tags).join(', ') || undefined }] }] : [];
	}
}

/** A shell argument in single quotes. */
const sh = (s: string): string => (/^[\w.@%+=:,/-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

export async function userDefinition(request: UsersRequest, name: string): Promise<ObjectDefinition | null> {
	const user = encodeURIComponent(name);
	let tags: string[];
	try {
		tags = tagsOf(obj(await request<unknown>('GET', `users/${user}`)).tags);
	} catch (err) {
		if (!denied(err)) {
			if (/not found/i.test(err instanceof Error ? err.message : '')) return null;
			throw err;
		}
		// The logged-in user may read its own tags, nothing more.
		const me = obj(await request<unknown>('GET', 'whoami').catch(() => null));
		if (str(me.name) !== name) throw new Error(NOT_ALLOWED);
		return { language: 'text', text: [`# User ${name}`, `rabbitmqctl set_user_tags ${sh(name)} ${tagsOf(me.tags).map(sh).join(' ')}`.trimEnd(), '', `# ${NOT_ALLOWED}`].join('\n') };
	}
	// Topic permissions came with 3.7, user limits with 3.8.10: older servers answer 404, which leaves them out.
	const [permissions, topics, limits] = await Promise.all([
		request<unknown[]>('GET', `users/${user}/permissions`).catch(err => (denied(err) ? Promise.reject(new Error(NOT_ALLOWED)) : [])),
		request<unknown[]>('GET', `users/${user}/topic-permissions`).catch(() => null),
		request<unknown[]>('GET', `user-limits/${user}`).catch(() => null),
	]);
	const byVhost = (a: Json, b: Json): number => str(a.vhost).localeCompare(str(b.vhost));
	const lines: string[] = [`# User ${name}`, '# The password is not shown.', `rabbitmqctl add_user ${sh(name)} '<password>'`, `rabbitmqctl set_user_tags ${sh(name)} ${tags.map(sh).join(' ')}`.trimEnd()];

	const perms = permissions.map(obj).sort(byVhost);
	lines.push('', '# Permissions per vhost (configure, write, read)');
	if (perms.length) for (const p of perms) lines.push(`rabbitmqctl set_permissions -p ${sh(str(p.vhost))} ${sh(name)} ${sh(str(p.configure))} ${sh(str(p.write))} ${sh(str(p.read))}`);
	else lines.push('# None: the user can not use any vhost.');

	if (topics) {
		const list = topics.map(obj).sort((a, b) => byVhost(a, b) || str(a.exchange).localeCompare(str(b.exchange)));
		lines.push('', '# Topic permissions (exchange, write, read)');
		if (list.length) for (const p of list) lines.push(`rabbitmqctl set_topic_permissions -p ${sh(str(p.vhost))} ${sh(name)} ${sh(str(p.exchange))} ${sh(str(p.write))} ${sh(str(p.read))}`);
		else lines.push('# None');
	}

	if (limits) {
		const value = limits.map(obj).reduce<Json>((all, l) => ({ ...all, ...obj(l.value) }), {});
		lines.push('', '# Limits');
		lines.push(Object.keys(value).length ? `rabbitmqctl set_user_limits ${sh(name)} ${sh(JSON.stringify(value))}` : '# None');
	}
	return { language: 'text', text: lines.join('\n') };
}
