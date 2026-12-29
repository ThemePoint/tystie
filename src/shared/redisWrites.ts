import type { WriteCheck } from './sqlWrites';

/**
 * What a Redis console command changes, for the console's safety net (see sqlWrites and writeGuard):
 * FLUSHDB and FLUSHALL (counted with DBSIZE and INFO keyspace), and the server commands that change
 * no data but everything else (CONFIG SET, SHUTDOWN, SCRIPT FLUSH, FUNCTION FLUSH). DEL and UNLINK name
 * their keys and are not asked for.
 */

/** The command's words, quotes removed (`"maxmemory"` → maxmemory). */
function words(command: string): string[] {
	const out: string[] = [];
	const word = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+)/g;
	let m: RegExpExecArray | null;
	while ((m = word.exec(command))) out.push(m[1] ?? m[2] ?? m[3]);
	return out;
}

const NOTHING: WriteCheck = { kind: 'other', unfiltered: false, dml: false, lang: 'redis' };

/** What one console line does; `other` for anything not asked for. */
export function analyzeRedisWrite(command: string): WriteCheck {
	const [name = '', sub = '', ...rest] = words(command.trim());
	const verb = name.toLowerCase();
	const subcommand = sub.toLowerCase();
	const base = { lang: 'redis' as const, unfiltered: true, dml: false };
	if (verb === 'flushdb') return { ...base, kind: 'flush', op: 'FLUSHDB', unit: 'key', countSql: 'DBSIZE', targetSql: 'CLIENT INFO' };
	if (verb === 'flushall') return { ...base, kind: 'flush', op: 'FLUSHALL', unit: 'key', countSql: 'INFO keyspace', countRead: 'keyspace' };
	if (verb === 'shutdown') return { ...base, kind: 'command', op: 'SHUTDOWN' };
	if (verb === 'config' && subcommand === 'set') {
		// CONFIG SET name value [name value …]
		const names = rest.filter((_, i) => i % 2 === 0);
		return { ...base, kind: 'command', op: 'CONFIG SET', target: names.join(', ') };
	}
	if ((verb === 'script' || verb === 'function') && subcommand === 'flush') return { ...base, kind: 'command', op: `${verb.toUpperCase()} FLUSH` };
	return NOTHING;
}
