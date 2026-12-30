import { KV_OPS, KV_SCOPE_LEVELS, KV_VALUE_MAX, type KvRequest } from '../../shared/kvStore';

/**
 * Checks what the renderer sends to the key/value browser's handler (see shared/kvStore) before main
 * acts on it; throws with a short reason otherwise.
 */

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const key = (v: unknown): v is string => text(v, 4096) && v.length > 0;
const whole = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

export function checkKvRequest(request: unknown): KvRequest {
	const r = request as KvRequest | null;
	if (!r || typeof r !== 'object' || !(KV_OPS as readonly string[]).includes(r.op)) throw new Error('Unknown request');
	// Consul's datacenter, admin partition and namespace: plain names only.
	if (r.scope !== undefined) {
		const scope = r.scope as Record<string, unknown> | null;
		if (!scope || typeof scope !== 'object' || Object.keys(scope).some(k => !(KV_SCOPE_LEVELS as readonly string[]).includes(k) || !(typeof scope[k] === 'string' && /^[\w.-]{1,128}$/.test(scope[k] as string)))) throw new Error('Unknown scope');
	}
	switch (r.op) {
		case 'list':
			if (!text(r.prefix, 4096) || !text(r.search, 500) || typeof r.tree !== 'boolean') throw new Error('Unknown list');
			break;
		case 'get':
		case 'history':
		case 'delete':
			if (!key(r.key)) throw new Error('Unknown key');
			break;
		case 'put':
			if (!key(r.key)) throw new Error('Enter a key');
			if (typeof r.value !== 'string' || r.value.length > KV_VALUE_MAX * 2 + 2) throw new Error('The value is too large');
			if (r.ttl !== undefined && r.ttl !== null && !whole(r.ttl, 0, 10 * 365 * 86_400)) throw new Error('Unknown TTL');
			if (r.flags !== undefined && !whole(r.flags, 0, 4_294_967_295)) throw new Error('Flags are a number from 0 to 4294967295');
			if (r.onlyNew !== undefined && typeof r.onlyNew !== 'boolean') throw new Error('Unknown request');
			break;
		case 'touch':
			if (!key(r.key) || !whole(r.ttl, 0, 10 * 365 * 86_400)) throw new Error('Unknown TTL');
			break;
		case 'count':
			if (!text(r.prefix, 4096)) throw new Error('Unknown prefix');
			break;
		case 'deletePrefix':
			if (!key(r.prefix) || !whole(r.expected, 0, Number.MAX_SAFE_INTEGER)) throw new Error('Deleting needs a prefix and the counted keys');
			break;
		case 'overview':
		case 'stats':
			break;
	}
	return r;
}
