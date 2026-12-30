/**
 * Structure commands of the data grid consoles (Hazelcast, Apache Ignite): what their SQL can not do,
 * written in the style of their Java API. `IMap("orders").clear()`, `IQueue("jobs").size()`,
 * `cache("sessions").destroy()`. The explorer's "Empty" and "Drop" run them (see shared/ddl), the
 * consoles accept them next to SQL, and the write checks count with `size()` before a `clear()`.
 */

/** Explorer schema of a Hazelcast connection → the structure's Java interface. */
export const HAZELCAST_KINDS = {
	maps: 'IMap',
	replicatedmaps: 'ReplicatedMap',
	multimaps: 'MultiMap',
	queues: 'IQueue',
	lists: 'IList',
	sets: 'ISet',
	topics: 'ITopic',
	ringbuffers: 'Ringbuffer',
} as const;
export type HazelcastSchema = keyof typeof HAZELCAST_KINDS;
export const isHazelcastSchema = (schema: string): schema is HazelcastSchema => Object.hasOwn(HAZELCAST_KINDS, schema);

/** The schema of an Ignite connection that holds the caches without an SQL table. */
export const IGNITE_CACHES = 'caches';

export type GridOp = 'size' | 'clear' | 'destroy';
export interface GridCommand {
	/** `IMap`, `IQueue`, … or `cache` (Ignite). */
	kind: string;
	name: string;
	op: GridOp;
}

const KINDS = [...Object.values(HAZELCAST_KINDS), 'cache'];
const COMMAND = /^\s*([A-Za-z]+)\(\s*("(?:[^"\\]|\\.)*")\s*\)\s*\.\s*(size|clear|destroy)\(\s*\)\s*;?\s*$/;

/** The command a console statement is, or null for anything else (SQL). Comment lines before it are allowed. */
export function parseGridCommand(statement: string): GridCommand | null {
	const code = statement.replace(/^(\s*--[^\n]*\n)+/, '');
	const m = COMMAND.exec(code);
	if (!m || !KINDS.includes(m[1])) return null;
	try {
		const name = JSON.parse(m[2]) as unknown;
		return typeof name === 'string' && name ? { kind: m[1], name, op: m[3] as GridOp } : null;
	} catch {
		return null;
	}
}

/**
 * `cluster()`: one row per member (see CLUSTER_COLUMNS), a read. Hazelcast's client protocol carries no
 * memory or CPU figures, so those cells stay empty there. The overview's cluster card reads it.
 */
export const CLUSTER_COMMAND = 'cluster()';
export const CLUSTER_COLUMNS = ['member', 'address', 'version', 'role', 'heap_used', 'heap_max', 'cpu', 'uptime_ms'] as const;
export const isClusterCommand = (statement: string): boolean => /^\s*cluster\(\s*\)\s*;?\s*$/.test(statement.replace(/^(\s*--[^\n]*\n)+/, ''));

export const gridCommand = (kind: string, name: string, op: GridOp): string => `${kind}(${JSON.stringify(name)}).${op}()`;
