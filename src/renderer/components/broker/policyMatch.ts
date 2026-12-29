import type { BrokerPolicy, PolicyTarget } from '../../../shared/broker';

/** A queue or exchange a policy can apply to. */
export interface PolicyObject {
	kind: 'queue' | 'exchange';
	name: string;
	/** Queue type (classic, quorum, stream) or exchange type. */
	type: string;
}

/** Does a policy with this `apply-to` cover this kind of object? */
export function covers(applyTo: PolicyTarget, o: PolicyObject): boolean {
	switch (applyTo) {
		case 'all':
			return true;
		case 'exchanges':
			return o.kind === 'exchange';
		case 'queues':
			return o.kind === 'queue';
		case 'classic_queues':
			return o.kind === 'queue' && o.type === 'classic';
		case 'quorum_queues':
			return o.kind === 'queue' && o.type === 'quorum';
		case 'streams':
			return o.kind === 'queue' && o.type === 'stream';
	}
}

/** The pattern as a JS regex (RabbitMQ uses PCRE-like Erlang regexes; the usual ones read the same). */
export function regexOf(pattern: string): RegExp | null {
	try {
		return new RegExp(pattern);
	} catch {
		return null;
	}
}

export const matches = (p: Pick<BrokerPolicy, 'pattern' | 'applyTo'>, o: PolicyObject): boolean => covers(p.applyTo, o) && !!regexOf(p.pattern)?.test(o.name);

/**
 * Who wins where: of the policies matching an object, only the one with the highest priority applies
 * (on a tie RabbitMQ picks one; here the first by name). Per policy: the objects it applies to, and
 * those it matches but loses, with the winner.
 */
export function effectOf(policies: BrokerPolicy[], objects: PolicyObject[]): Map<string, { applied: PolicyObject[]; shadowed: { object: PolicyObject; by: string }[] }> {
	const result = new Map(policies.map(p => [p.name, { applied: [] as PolicyObject[], shadowed: [] as { object: PolicyObject; by: string }[] }]));
	const ordered = [...policies].sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
	for (const o of objects) {
		const hits = ordered.filter(p => matches(p, o));
		if (!hits.length) continue;
		result.get(hits[0].name)?.applied.push(o);
		for (const loser of hits.slice(1)) result.get(loser.name)?.shadowed.push({ object: o, by: hits[0].name });
	}
	return result;
}

/** One setting as a short line: "message-ttl 60000". */
export const settingText = (key: string, value: unknown): string => `${key} ${typeof value === 'string' ? value : JSON.stringify(value)}`;
