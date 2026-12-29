import type { ObjectDefinition } from '../../shared/ipc';

/**
 * A Redis 6+ ACL user as the `ACL SETUSER` line that would set it up again, from `ACL LIST`. Password
 * hashes (`#…`, `!…`) and passwords (`>…`, `<…`) are taken out: only how many there are is said.
 */

const SECRET = /^([#!][0-9a-f]{64}|[<>].*)$/i;

/** One `ACL LIST` line (`user <name> <rules…>`) without its secrets; null when it is another user's. */
export function aclLine(line: string, name: string): { rules: string[]; secrets: number } | null {
	const [word, user, ...rules] = line.split(' ');
	if (word !== 'user' || user !== name) return null;
	const kept = rules.filter(r => !SECRET.test(r));
	return { rules: kept, secrets: rules.length - kept.length };
}

export async function aclDefinition(call: (...args: string[]) => Promise<unknown>, name: string): Promise<ObjectDefinition | null> {
	let lines: string[];
	try {
		lines = ((await call('ACL', 'LIST')) as unknown[]).map(String);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (/unknown command|unknown subcommand/i.test(message)) throw new Error('This Redis has no ACL users (they came with Redis 6)');
		if (/NOPERM/i.test(message)) throw new Error('Not allowed: ACL LIST needs the @admin category (or +acl) for this user');
		throw err;
	}
	for (const line of lines) {
		const hit = aclLine(line, name);
		if (!hit) continue;
		const note = hit.secrets ? `# ${hit.secrets === 1 ? 'One password is' : `${hit.secrets} passwords are`} set, not shown.` : hit.rules.includes('nopass') ? '# No password (nopass).' : '# No password set.';
		return { language: 'text', text: `${note}\nACL SETUSER ${name} ${hit.rules.join(' ')}` };
	}
	return null;
}
