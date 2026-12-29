import http from 'node:http';
import https from 'node:https';
import type { Connection, SchemaInfo } from '../../shared/ipc';
import {
	BROKER_WRITES,
	EXCHANGE_PREFIX,
	CONNECTION_PREFIX,
	POLICY_PREFIX,
	SHOVEL_PREFIX,
	MOVE_FETCH_MAX,
	PEEK_MAX,
	QUEUE_PREFIX,
	type BrokerBinding,
	type BrokerConsumer,
	type BrokerExchange,
	type BrokerMessage,
	type BrokerQueue,
	type BrokerRate,
	type BrokerRequest,
	type BrokerPolicy,
	type BrokerResponse,
	type MoveTarget,
	type BrokerShovelRow,
	type ShovelEnd,
	type ShovelSpec,
	DEFINITION_KINDS,
	type DefinitionKind,
	type DefinitionsSummary,
} from '../../shared/broker';
import { CONNECT_TIMEOUT_MS, param, type Driver, type DriverSession, type Endpoint } from './types';
import { nodeTls, tlsOf } from './tls';
import { listUsers, userDefinition } from './rabbitmqUsers';

/**
 * RabbitMQ through its management API (the management plugin, port 15672): vhosts, queues,
 * exchanges, bindings and consumers, and messages to peek at or publish. No AMQP connection: the API
 * does all of that, and it is what most setups expose to tools.
 */

/** Rates over the last ten minutes, one sample every 10 s. */
const RATES = 'msg_rates_age=600&msg_rates_incr=10';
const SAMPLE_SECONDS = 10;
/** Bodies longer than this are cut when peeking. */
const PEEK_TRUNCATE = 256 * 1024;

const flag = (value: string | undefined, fallback: boolean): boolean => (value === undefined || value === '' ? fallback : /^(1|true|yes|on)$/i.test(value));
const enc = encodeURIComponent;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

/** The management API's samples are running totals, newest first: turned into per-second rates, oldest first. */
function rateOf(details: unknown): BrokerRate {
	const d = obj(details);
	const samples = (Array.isArray(d.samples) ? d.samples : []).map(s => num(obj(s).sample)).reverse();
	const perSecond = samples.slice(1).map((v, i) => Math.max(0, (v - samples[i]) / SAMPLE_SECONDS));
	return { rate: num(d.rate), samples: perSecond };
}

function bindingOf(b: unknown): BrokerBinding {
	const x = obj(b);
	return { source: str(x.source), destination: str(x.destination), destinationType: x.destination_type === 'exchange' ? 'exchange' : 'queue', routingKey: str(x.routing_key), arguments: obj(x.arguments), propertiesKey: str(x.properties_key) };
}

class ManagementApi {
	private readonly base: URL;
	private readonly auth: string;
	private readonly agent: http.Agent;

	constructor(connection: Connection, endpoint: Endpoint) {
		const host = (endpoint.host ?? connection.host ?? '127.0.0.1').trim();
		const port = endpoint.port ?? connection.port ?? 15672;
		const own = tlsOf(endpoint);
		const tls = own ? own.mode !== 'disable' : flag(param(connection, 'tls'), port === 443 || port === 15671);
		const prefix = (param(connection, 'pathPrefix') ?? '').replace(/^\/*/, '/').replace(/\/+$/, '');
		this.base = new URL(`${tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${port}${prefix}/api/`);
		this.auth = `Basic ${Buffer.from(`${endpoint.user ?? connection.user ?? ''}:${endpoint.password ?? ''}`).toString('base64')}`;
		this.agent = tls
			? new https.Agent({ keepAlive: true, timeout: 30_000, ...(own ? nodeTls(own, endpoint.servername) : { rejectUnauthorized: !flag(param(connection, 'tlsInsecure'), false) }) })
			: new http.Agent({ keepAlive: true, timeout: 30_000 });
	}

	request<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}, retried: boolean = false): Promise<T> {
		const url = new URL(path, this.base);
		const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
		const lib = url.protocol === 'https:' ? https : http;
		return new Promise<T>((resolve, reject) => {
			const req = lib.request(
				url,
				// No Accept header: the API answers 406 to `application/json` on calls without a body (DELETE).
				{ method, agent: this.agent, timeout: CONNECT_TIMEOUT_MS, headers: { authorization: this.auth, ...extra, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } },
				res => {
					const chunks: Buffer[] = [];
					res.on('data', (c: Buffer) => chunks.push(c));
					res.on('end', () => {
						const text = Buffer.concat(chunks).toString('utf8');
						let parsed: unknown = undefined;
						try {
							parsed = text ? JSON.parse(text) : undefined;
						} catch {
							parsed = undefined;
						}
						const status = res.statusCode ?? 0;
						if (status >= 200 && status < 300) return resolve(parsed as T);
						const reason = str(obj(parsed).reason) || str(obj(parsed).error);
						if (status === 401) return reject(new Error('Login failed: check user and password (the user needs a management tag)'));
						if (status === 404 && !reason) return reject(new Error(`Not found: ${url.pathname} (is the management plugin on this port?)`));
						reject(new Error(reason ? `RabbitMQ: ${reason}` : `RabbitMQ answered HTTP ${status}`));
					});
				},
			);
			req.on('timeout', () => req.destroy(new Error('RabbitMQ did not answer in time')));
			req.on('error', (err: NodeJS.ErrnoException) => {
				// A kept-alive socket the server closed while idle (the page was hidden a while): the
				// request never reached it, so it goes once more on a fresh socket (as Node's docs advise).
				if (req.reusedSocket && err.code === 'ECONNRESET' && !retried) return resolve(this.request<T>(method, path, body, extra, true));
				reject(/^HPE_/.test(err.code ?? '') ? new Error('No HTTP answer: is this the management port (usually 15672), not AMQP (5672)?') : err);
			});
			req.end(data);
		});
	}

	close(): void {
		this.agent.destroy();
	}
}

/** Every queue and exchange of a vhost with their counts and current rates, in three list calls. */
async function overviewOf(api: ManagementApi, vhost: string): Promise<BrokerResponse> {
	const vh = enc(vhost);
	// Nodes need the monitoring tag and connections may be refused to some users: both are extras.
	const [queues, exchanges, bindings, connections, nodes, about, policies, limits, shovels, links] = await Promise.all([
		api.request<unknown[]>('GET', `queues/${vh}?columns=name,type,state,messages_ready,messages_unacknowledged,consumers,message_bytes,message_stats.publish_details.rate,message_stats.deliver_get_details.rate`),
		api.request<unknown[]>('GET', `exchanges/${vh}?columns=name,type,internal,message_stats.publish_in_details.rate,message_stats.publish_out_details.rate`),
		api.request<unknown[]>('GET', `bindings/${vh}?columns=source`),
		api.request<unknown[]>('GET', `vhosts/${vh}/connections?columns=name`).catch(() => []),
		api.request<unknown[]>('GET', 'nodes?columns=name,running,mem_alarm,disk_free_alarm,mem_used,mem_limit,disk_free,disk_free_limit').catch(() => []),
		api.request<Json>('GET', 'overview?columns=rabbitmq_version').catch(() => ({}) as Json),
		api.request<unknown[]>('GET', `policies/${vh}?columns=name`).catch(() => []),
		api.request<unknown[]>('GET', `vhost-limits/${vh}`).catch(() => []),
		// Each answers 404 without its plugin.
		api.request<unknown[]>('GET', `shovels/${vh}?columns=name`).catch(() => null),
		api.request<unknown[]>('GET', `federation-links/${vh}?columns=id`).catch(() => null),
	]);
	const limit = obj(obj(limits[0]).value);
	const positive = (v: unknown): number | null => (typeof v === 'number' && v >= 0 ? v : null);
	const bound = new Map<string, number>();
	for (const b of bindings) {
		const source = str(obj(b).source);
		if (source) bound.set(source, (bound.get(source) ?? 0) + 1);
	}
	const rate = (stats: unknown, key: string): number => num(obj(obj(stats)[key]).rate);
	return {
		op: 'overview',
		queues: queues.map(q => {
			const x = obj(q);
			return {
				name: str(x.name),
				type: str(x.type) || 'classic',
				state: str(x.state) || 'running',
				ready: num(x.messages_ready),
				unacked: num(x.messages_unacknowledged),
				consumers: num(x.consumers),
				bytes: num(x.message_bytes),
				inRate: rate(x.message_stats, 'publish_details'),
				outRate: rate(x.message_stats, 'deliver_get_details'),
			};
		}),
		exchanges: exchanges
			.map(e => obj(e))
			.filter(x => str(x.name) && !str(x.name).startsWith('amq.'))
			.map(x => ({ name: str(x.name), type: str(x.type), internal: x.internal === true, bindings: bound.get(str(x.name)) ?? 0, inRate: rate(x.message_stats, 'publish_in_details'), outRate: rate(x.message_stats, 'publish_out_details') })),
		connections: connections.length,
		version: str(obj(about).rabbitmq_version),
		policies: policies.length,
		limits: { maxQueues: positive(limit['max-queues']), maxConnections: positive(limit['max-connections']) },
		links: shovels === null && links === null ? null : (shovels?.length ?? 0) + (links?.length ?? 0),
		nodes: nodes.map(n => {
			const x = obj(n);
			return {
				name: str(x.name),
				running: x.running !== false,
				memoryAlarm: x.mem_alarm === true,
				diskAlarm: x.disk_free_alarm === true,
				memoryUsed: num(x.mem_used),
				memoryLimit: num(x.mem_limit),
				diskFree: num(x.disk_free),
				diskFreeLimit: num(x.disk_free_limit),
			};
		}),
	};
}

const policyOf = (p: unknown): BrokerPolicy => {
	const x = obj(p);
	return { name: str(x.name), pattern: str(x.pattern), applyTo: (str(x['apply-to']) || 'all') as BrokerPolicy['applyTo'], priority: num(x.priority), definition: obj(x.definition) };
};

async function policiesOf(api: ManagementApi, vhost: string): Promise<BrokerResponse> {
	const vh = enc(vhost);
	const [policies, operator] = await Promise.all([api.request<unknown[]>('GET', `policies/${vh}`), api.request<unknown[]>('GET', `operator-policies/${vh}`).catch(() => null)]);
	return { op: 'policies', policies: policies.map(policyOf), operator: operator ? operator.map(policyOf) : null };
}

async function connectionsOf(api: ManagementApi, vhost: string): Promise<BrokerResponse> {
	const list = await api.request<unknown[]>(
		'GET',
		`vhosts/${enc(vhost)}/connections?columns=name,user,client_properties.connection_name,client_properties.product,peer_host,peer_port,protocol,state,channels,ssl,connected_at,recv_oct_details.rate,send_oct_details.rate`,
	);
	return {
		op: 'connections',
		connections: list.map(c => {
			const x = obj(c);
			const client = obj(x.client_properties);
			return {
				name: str(x.name),
				client: str(client.connection_name) || str(client.product),
				user: str(x.user),
				peer: x.peer_host ? `${str(x.peer_host)}:${str(x.peer_port)}` : '',
				protocol: str(x.protocol),
				state: str(x.state) || 'running',
				channels: num(x.channels),
				tls: x.ssl === true,
				recvRate: num(obj(x.recv_oct_details).rate),
				sendRate: num(obj(x.send_oct_details).rate),
				connectedAt: typeof x.connected_at === 'number' ? x.connected_at : null,
			};
		}),
	};
}

async function channelsOf(api: ManagementApi, connection: string): Promise<BrokerResponse> {
	const list = await api.request<unknown[]>('GET', `connections/${enc(connection)}/channels`);
	const rate = (stats: unknown, key: string): number => num(obj(obj(stats)[key]).rate);
	return {
		op: 'channels',
		channels: list
			.map(obj)
			.map(x => ({
				name: str(x.name),
				number: num(x.number),
				state: str(x.state) || 'running',
				prefetch: num(x.prefetch_count),
				consumers: num(x.consumer_count),
				unacked: num(x.messages_unacknowledged),
				unconfirmed: num(x.messages_unconfirmed),
				confirm: x.confirm === true,
				transactional: x.transactional === true,
				ackRate: rate(x.message_stats, 'ack_details'),
				deliverRate: rate(x.message_stats, 'deliver_get_details'),
				publishRate: rate(x.message_stats, 'publish_details'),
			}))
			.sort((a, b) => a.number - b.number),
	};
}

/** `amqp://user:secret@host` → `amqp://user:•••@host`: passwords never leave the main process. */
export function maskUri(uri: string): string {
	return uri.replace(/^([a-z][a-z0-9+.-]*:\/\/[^:/@]*):[^@/]*@/i, '$1:•••@').replace(/([?&](?:password|pass|secret)=)[^&]*/gi, '$1•••');
}
/** A shovel or upstream URI may be a list (fallbacks); the first one stands for it. */
const firstUri = (v: unknown): string => (Array.isArray(v) ? str(v[0]) : str(v));
/** '' for this vhost on this server (`amqp://` is the default vhost, `amqp:///name` another one). */
function uriOf(uri: string, vhost: string): string {
	const local = uri === 'amqp://' ? '/' : /^amqp:\/\/\/([^?]*)$/.exec(uri)?.[1];
	if (local !== undefined && decodeURIComponent(local) === vhost) return '';
	return maskUri(uri);
}
/** One side of a shovel, from its definition (`src-queue`) or its status (`src_queue`, older servers). */
function endOf(x: Json, side: 'src' | 'dest', vhost: string): ShovelEnd | null {
	const get = (key: string): unknown => x[`${side}-${key}`] ?? x[`${side}_${key}`];
	const uri = uriOf(firstUri(get('uri')), vhost);
	if (get('queue') !== undefined) return { uri, kind: 'queue', name: str(get('queue')), key: '' };
	if (get('exchange') !== undefined) return { uri, kind: 'exchange', name: str(get('exchange')), key: str(get('exchange-key') ?? get('exchange_key')) };
	return null;
}

async function shovelsOf(api: ManagementApi, vhost: string): Promise<BrokerResponse> {
	const vh = enc(vhost);
	const [status, params, links, upstreams] = await Promise.all([
		api.request<unknown[]>('GET', `shovels/${vh}`).catch(() => null),
		api.request<unknown[]>('GET', `parameters/shovel/${vh}`).catch(() => []),
		api.request<unknown[]>('GET', `federation-links/${vh}`).catch(() => null),
		api.request<unknown[]>('GET', `parameters/federation-upstream/${vh}`).catch(() => []),
	]);
	let shovels: BrokerShovelRow[] | null = null;
	if (status) {
		const states = new Map(status.map(obj).map(s => [str(s.name), s]));
		const rowOf = (name: string, definition: Json, s: Json | undefined, kind: 'dynamic' | 'static'): BrokerShovelRow => {
			const def = Object.keys(definition).length ? definition : (s ?? {});
			return {
				name,
				kind,
				state: str(s?.state),
				reason: s && str(s.state) === 'terminated' ? str(s.reason) : '',
				source: endOf(def, 'src', vhost),
				destination: endOf(def, 'dest', vhost),
				deleteAfter: str(def['src-delete-after'] ?? def['delete-after']) || 'never',
				ackMode: str(def['ack-mode']) || 'on-confirm',
			};
		};
		const dynamic = params.map(obj).map(p => rowOf(str(p.name), obj(p.value), states.get(str(p.name)), 'dynamic'));
		const known = new Set(dynamic.map(d => d.name));
		const fixed = [...states.values()].filter(s => !known.has(str(s.name)) && str(s.type) === 'static').map(s => rowOf(str(s.name), {}, s, 'static'));
		shovels = [...dynamic, ...fixed].sort((a, b) => a.name.localeCompare(b.name));
	}
	const federation = links
		? {
				links: links.map(obj).map(l => {
					const kind = str(l.type) === 'queue' ? ('queue' as const) : ('exchange' as const);
					return {
						upstream: str(l.upstream),
						kind,
						local: str(kind === 'queue' ? l.queue : l.exchange),
						remote: str(kind === 'queue' ? l.upstream_queue : l.upstream_exchange),
						uri: maskUri(str(l.uri)),
						status: str(l.status),
						error: str(l.error),
					};
				}),
				upstreams: upstreams.map(obj).map(u => ({ name: str(u.name), uri: maskUri(firstUri(obj(u.value).uri)) })),
			}
		: null;
	return { op: 'shovels', shovels, federation };
}

function shovelValue(spec: ShovelSpec, vhost: string): Json {
	const local = `amqp:///${enc(vhost)}`;
	const value: Json = { 'src-uri': spec.source.uri || local, 'dest-uri': spec.destination.uri || local, 'ack-mode': spec.ackMode, 'src-delete-after': spec.deleteAfter };
	for (const [side, end] of [
		['src', spec.source],
		['dest', spec.destination],
	] as const) {
		if (end.kind === 'queue') value[`${side}-queue`] = end.name;
		else {
			value[`${side}-exchange`] = end.name;
			if (end.key) value[`${side}-exchange-key`] = end.key;
		}
	}
	return value;
}

const shovelError = (err: unknown): Error => {
	const message = err instanceof Error ? err.message : String(err);
	if (/component shovel not found/i.test(message)) return new Error('The shovel plugin is not enabled on this server (rabbitmq-plugins enable rabbitmq_shovel rabbitmq_shovel_management)');
	if (/not_authori[sz]ed|access_refused/i.test(message)) return new Error('Not allowed: shovels need the policymaker or administrator tag');
	return err instanceof Error ? err : new Error(message);
};

async function queueOf(api: ManagementApi, vhost: string, name: string): Promise<BrokerQueue> {
	const [q, bindings] = await Promise.all([api.request<Json>('GET', `queues/${enc(vhost)}/${enc(name)}?${RATES}`), api.request<unknown[]>('GET', `queues/${enc(vhost)}/${enc(name)}/bindings`)]);
	const stats = obj(q.message_stats);
	const consumers: BrokerConsumer[] = (Array.isArray(q.consumer_details) ? q.consumer_details : []).map(c => {
		const x = obj(c);
		const ch = obj(x.channel_details);
		return { tag: str(x.consumer_tag), channel: str(ch.name), client: str(ch.connection_name) || `${str(ch.peer_host)}:${str(ch.peer_port)}`, prefetch: num(x.prefetch_count), ackRequired: x.ack_required !== false };
	});
	return {
		name: str(q.name),
		vhost,
		type: str(q.type) || 'classic',
		state: str(q.state) || 'running',
		node: str(q.node),
		durable: q.durable === true,
		autoDelete: q.auto_delete === true,
		exclusive: q.exclusive === true,
		arguments: obj(q.arguments),
		policy: str(q.policy) || null,
		ready: num(q.messages_ready),
		unacked: num(q.messages_unacknowledged),
		total: num(q.messages),
		bytes: num(q.message_bytes),
		consumers,
		rates: { publish: rateOf(stats.publish_details), deliver: rateOf(stats.deliver_get_details), ack: rateOf(stats.ack_details) },
		bindings: bindings.map(bindingOf),
		idleSince: str(q.idle_since) || null,
	};
}

async function exchangeOf(api: ManagementApi, vhost: string, name: string): Promise<BrokerExchange> {
	const path = `exchanges/${enc(vhost)}/${enc(name || 'amq.default')}`;
	const [x, out, into] = await Promise.all([api.request<Json>('GET', `${path}?${RATES}`), api.request<unknown[]>('GET', `${path}/bindings/source`), api.request<unknown[]>('GET', `${path}/bindings/destination`)]);
	const stats = obj(x.message_stats);
	return {
		name: str(x.name),
		vhost,
		type: str(x.type),
		durable: x.durable === true,
		autoDelete: x.auto_delete === true,
		internal: x.internal === true,
		arguments: obj(x.arguments),
		rates: { in: rateOf(stats.publish_in_details), out: rateOf(stats.publish_out_details) },
		bindings: out.map(bindingOf),
		incoming: into.map(bindingOf),
	};
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const readyOf = async (api: ManagementApi, vhost: string, name: string): Promise<number> => num(obj(await api.request<Json>('GET', `queues/${enc(vhost)}/${enc(name)}?columns=messages_ready`)).messages_ready);

/** Is the shovel plugin there (with its management part), and may this user see shovels? */
async function shovelAvailable(api: ManagementApi, vhost: string): Promise<boolean> {
	try {
		await api.request('GET', `shovels/${enc(vhost)}`);
		return true;
	} catch {
		return false;
	}
}

/**
 * Moves messages with a dynamic shovel that deletes itself once it moved what was there (or `count`).
 * RabbitMQ acks each message on the source only after the target confirmed it. Only fields known
 * since 3.8 are set (no `src-protocol`: AMQP 0-9-1 is the default). Waits up to ~30 s for it to finish.
 */
async function moveByShovel(api: ManagementApi, vhost: string, source: string, target: MoveTarget, count: number | null): Promise<BrokerResponse> {
	const uri = `amqp:///${enc(vhost)}`;
	const name = `tystie-move-${source}-${Date.now()}`.slice(0, 200);
	const before = await readyOf(api, vhost, source);
	const value: Json = { 'src-uri': uri, 'src-queue': source, 'src-delete-after': count ?? 'queue-length', 'dest-uri': uri, 'ack-mode': 'on-confirm' };
	if (target.kind === 'queue') value['dest-queue'] = target.name;
	else {
		value['dest-exchange'] = target.name;
		if (target.routingKey) value['dest-exchange-key'] = target.routingKey;
	}
	try {
		await api.request('PUT', `parameters/shovel/${enc(vhost)}/${enc(name)}`, { value });
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (/component shovel not found/i.test(message)) throw new Error('The shovel plugin is not enabled on this server (rabbitmq-plugins enable rabbitmq_shovel rabbitmq_shovel_management)');
		throw new Error(`The shovel could not be created (the user needs the policymaker or administrator tag): ${message}`);
	}
	const path = `parameters/shovel/${enc(vhost)}/${enc(name)}`;
	for (let i = 0; i < 60; i++) {
		await sleep(500);
		// A finished shovel removes its own parameter.
		const exists = await api.request('GET', path).then(
			() => true,
			() => false,
		);
		if (!exists) return { op: 'move', moved: count === null ? before : Math.min(count, before), pending: false };
		// A shovel that cannot run (no such target, no permission) says so in its status.
		const status = (await api.request<unknown[]>('GET', `shovels/${enc(vhost)}`).catch(() => [])).map(obj).find(s => str(s.name) === name);
		if (status && str(status.state) === 'terminated') {
			await api.request('DELETE', path).catch(() => undefined);
			throw new Error(`The shovel stopped: ${str(status.reason) || 'unknown reason'}`);
		}
	}
	return { op: 'move', moved: Math.max(0, before - (await readyOf(api, vhost, source))), pending: true };
}

/**
 * Moves messages without the shovel plugin: takes up to 100 at a time off the queue and publishes
 * each again. One that is not taken by the target (publish failed) goes back to the source queue;
 * only if that fails too is it lost, and the error says how many.
 */
async function moveByFetch(api: ManagementApi, vhost: string, source: string, target: MoveTarget, count: number | null): Promise<BrokerResponse> {
	const vh = enc(vhost);
	let left = Math.min(count ?? MOVE_FETCH_MAX, MOVE_FETCH_MAX, await readyOf(api, vhost, source));
	let moved = 0;
	const back: Json[] = [];
	const publish = (exchange: string, routingKey: string, m: Json): Promise<boolean> =>
		api
			.request<Json>('POST', `exchanges/${vh}/${enc(exchange || 'amq.default')}/publish`, {
				properties: obj(m.properties),
				routing_key: routingKey,
				payload: str(m.payload),
				payload_encoding: m.payload_encoding === 'base64' ? 'base64' : 'string',
			})
			.then(r => r.routed === true);
	while (left > 0) {
		// `requeue: false` is the pre-3.7 spelling of the ackmode, sent for older brokers.
		const batch = await api.request<unknown[]>('POST', `queues/${vh}/${enc(source)}/get`, { count: Math.min(100, left), ackmode: 'ack_requeue_false', requeue: false, encoding: 'auto' });
		if (!batch.length) break;
		for (const raw of batch) {
			const m = obj(raw);
			const ok = await (target.kind === 'queue' ? publish('', target.name, m) : publish(target.name, target.routingKey || str(m.routing_key), m)).catch(() => false);
			if (ok) moved++;
			else back.push(m);
		}
		left -= batch.length;
		if (back.length) break;
	}
	let lost = 0;
	for (const m of back) if (!(await publish('', source, m).catch(() => false))) lost++;
	if (lost) throw new Error(`${moved} moved. ${lost} could neither be delivered nor put back and are lost`);
	if (back.length) throw new Error(`${moved} moved. The target did not take the next message (no matching binding?), so ${back.length} went back to ${source} and the move stopped`);
	return { op: 'move', moved, pending: false };
}

/** Length of the shortest repeating run at the start of the list (the whole list if none repeats). */
function cycleOf(list: BrokerMessage[]): number {
	const key = (m: BrokerMessage): string => JSON.stringify([m.exchange, m.routingKey, m.payload, m.properties]);
	const keys = list.map(key);
	for (let p = 1; p < keys.length; p++) if (keys.slice(p).every((k, i) => k === keys[i])) return p;
	return keys.length;
}

// ---- definitions (export / import) ----

/** whoami's tags: a comma-separated string up to 3.8, a list since 3.9. */
async function isAdmin(api: ManagementApi): Promise<boolean> {
	const tags = obj(await api.request<Json>('GET', 'whoami')).tags;
	const list = Array.isArray(tags) ? tags.map(str) : str(tags).split(',');
	return list.map(t => t.trim()).includes('administrator');
}

const listOf = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);

/**
 * The part of a definitions file that goes into one vhost: queues, exchanges, bindings, policies and
 * parameters, without their `vhost` field. A whole-server file names its vhosts; `source` picks one
 * (needed when there are several). Users, permissions and the like are left out.
 */
function vhostPart(definitions: Json, source: string | undefined): { part: Json; sourceVhosts: string[]; source: string; ignored: { key: string; count: number }[] } {
	const sourceVhosts = [...new Set(DEFINITION_KINDS.flatMap(k => listOf(definitions[k]).map(x => x.vhost)).filter((v): v is string => typeof v === 'string'))].sort();
	if (source !== undefined && source !== '' && !sourceVhosts.includes(source)) throw new Error(`The file has nothing for vhost "${source}"`);
	const from = source || (sourceVhosts.length === 1 ? sourceVhosts[0] : '');
	if (!from && sourceVhosts.length > 1) throw new Error('The file holds several vhosts: choose which one to import');
	const part: Json = {};
	if (typeof definitions.rabbit_version === 'string') part.rabbit_version = definitions.rabbit_version;
	for (const k of DEFINITION_KINDS) {
		if (definitions[k] === undefined) continue;
		if (!Array.isArray(definitions[k])) throw new Error(`"${k}" in the file is not a list`);
		part[k] = listOf(definitions[k])
			.filter(x => x.vhost === undefined || x.vhost === from)
			.map(({ vhost: _vhost, ...rest }) => rest);
	}
	// What describes the file itself (version, export metadata) is not worth a mention.
	const known = new Set<string>([...DEFINITION_KINDS, 'rabbit_version', 'rabbitmq_version', 'product_name', 'product_version', 'rabbitmq_definition_format', 'explanation', 'original_vhost_name', 'original_cluster_name', 'description', 'metadata']);
	const ignored = Object.entries(definitions)
		.filter(([k]) => !known.has(k))
		.map(([key, v]) => ({ key, count: Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : 1 }))
		.filter(i => i.count > 0);
	return { part, sourceVhosts, source: from, ignored };
}

const countsOf = (part: Json): Partial<Record<DefinitionKind, number>> => Object.fromEntries(DEFINITION_KINDS.filter(k => Array.isArray(part[k])).map(k => [k, (part[k] as unknown[]).length]));

async function previewDefinitions(api: ManagementApi, vhost: string, definitions: Json, source: string | undefined): Promise<DefinitionsSummary> {
	const { part, sourceVhosts, source: from, ignored } = vhostPart(definitions, source);
	const vh = enc(vhost);
	const [queues, exchanges, bindings, policies, parameters] = await Promise.all([
		api.request<unknown[]>('GET', `queues/${vh}?columns=name`),
		api.request<unknown[]>('GET', `exchanges/${vh}?columns=name`),
		api.request<unknown[]>('GET', `bindings/${vh}`),
		api.request<unknown[]>('GET', `policies/${vh}?columns=name`).catch(() => []),
		api.request<unknown[]>('GET', `parameters?columns=component,name,vhost`).catch(() => []),
	]);
	const bindingKey = (b: Json): string => JSON.stringify([str(b.source), str(b.destination_type), str(b.destination), str(b.routing_key), obj(b.arguments)]);
	const bindingLabel = (b: Json): string => `${str(b.source) || '(default)'} → ${str(b.destination)}${str(b.routing_key) ? ` (${str(b.routing_key)})` : ''}`;
	const have: Record<DefinitionKind, Set<string>> = {
		queues: new Set(listOf(queues).map(x => str(x.name))),
		exchanges: new Set(listOf(exchanges).map(x => str(x.name))),
		bindings: new Set(listOf(bindings).map(bindingKey)),
		policies: new Set(listOf(policies).map(x => str(x.name))),
		parameters: new Set(
			listOf(parameters)
				.filter(x => str(x.vhost) === vhost)
				.map(x => `${str(x.component)}/${str(x.name)}`),
		),
	};
	const keyOf: Record<DefinitionKind, (x: Json) => string> = { queues: x => str(x.name), exchanges: x => str(x.name), bindings: bindingKey, policies: x => str(x.name), parameters: x => `${str(x.component)}/${str(x.name)}` };
	const labelOf: Record<DefinitionKind, (x: Json) => string> = { ...keyOf, bindings: bindingLabel };
	return {
		rabbitVersion: str(definitions.rabbit_version ?? definitions.rabbitmq_version),
		sourceVhosts,
		source: from,
		kinds: DEFINITION_KINDS.map(kind => {
			const items = listOf(part[kind]);
			return { kind, total: items.length, existing: items.filter(x => have[kind].has(keyOf[kind](x))).map(labelOf[kind]) };
		}),
		ignored,
	};
}

async function handle(api: ManagementApi, r: BrokerRequest): Promise<BrokerResponse> {
	const vh = enc(r.vhost);
	switch (r.op) {
		case 'overview':
			return overviewOf(api, r.vhost);
		case 'policies':
			return policiesOf(api, r.vhost);
		case 'setPolicy': {
			const p = r.policy;
			try {
				await api.request('PUT', `policies/${vh}/${enc(p.name)}`, { pattern: p.pattern, 'apply-to': p.applyTo, priority: p.priority, definition: p.definition });
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				throw new Error(/not_authori[sz]ed|access_refused/i.test(message) ? 'Not allowed: policies need the policymaker or administrator tag' : message);
			}
			return { op: 'done' };
		}
		case 'deletePolicy':
			await api.request('DELETE', `policies/${vh}/${enc(r.name)}`);
			return { op: 'done' };
		case 'moveSupport':
			return { op: 'moveSupport', shovel: await shovelAvailable(api, r.vhost) };
		case 'move':
			return r.method === 'shovel' ? moveByShovel(api, r.vhost, r.name, r.target, r.count) : moveByFetch(api, r.vhost, r.name, r.target, r.count);
		case 'connections':
			return connectionsOf(api, r.vhost);
		case 'channels':
			return channelsOf(api, r.name);
		case 'shovels':
			return shovelsOf(api, r.vhost);
		case 'createShovel': {
			const path = `parameters/shovel/${vh}/${enc(r.shovel.name)}`;
			const exists = await api.request('GET', path).then(
				() => true,
				() => false,
			);
			if (exists) throw new Error(`A shovel named "${r.shovel.name}" already exists`);
			await api.request('PUT', path, { value: shovelValue(r.shovel, r.vhost) }).catch(err => Promise.reject(shovelError(err)));
			return { op: 'done' };
		}
		case 'restartShovel': {
			// Since 3.7.? there is a restart call; otherwise taking the definition down and up again does the same.
			const ok = await api.request('DELETE', `shovels/vhost/${vh}/${enc(r.name)}/restart`).then(
				() => true,
				() => false,
			);
			if (!ok) {
				const path = `parameters/shovel/${vh}/${enc(r.name)}`;
				const value = obj(obj(await api.request<Json>('GET', path)).value);
				await api.request('DELETE', path);
				await api.request('PUT', path, { value }).catch(err => Promise.reject(shovelError(err)));
			}
			return { op: 'done' };
		}
		case 'deleteShovel':
			await api.request('DELETE', `parameters/shovel/${vh}/${enc(r.name)}`).catch(err => Promise.reject(shovelError(err)));
			return { op: 'done' };
		case 'closeConnection':
			// The reason reaches the client as the close message (header values are ASCII only).
			await api.request('DELETE', `connections/${enc(r.name)}`, undefined, { 'x-reason': r.reason.replace(/[^\x20-\x7e]/g, '?').slice(0, 200) });
			return { op: 'done' };
		case 'queue':
			return { op: 'queue', queue: await queueOf(api, r.vhost, r.name) };
		case 'exchange':
			return { op: 'exchange', exchange: await exchangeOf(api, r.vhost, r.name) };
		case 'peek': {
			// Every fetched message goes straight back to the queue, so asking for more than are waiting
			// returns the same ones again. The queue's count caps the request; right after a publish the
			// statistics may still say 0 (they lag a few seconds), then the repetition is cut off instead.
			const ready = num(obj(await api.request<Json>('GET', `queues/${vh}/${enc(r.name)}?columns=messages_ready`)).messages_ready);
			const count = Math.min(PEEK_MAX, Math.floor(r.count), ready || PEEK_MAX);
			const list = await api.request<unknown[]>('POST', `queues/${vh}/${enc(r.name)}/get`, { count, ackmode: 'ack_requeue_true', requeue: true, encoding: 'auto', truncate: PEEK_TRUNCATE });
			const all: BrokerMessage[] = list.map(m => {
				const x = obj(m);
				return {
					exchange: str(x.exchange),
					routingKey: str(x.routing_key),
					redelivered: x.redelivered === true,
					payload: str(x.payload),
					encoding: x.payload_encoding === 'base64' ? 'base64' : 'string',
					bytes: num(x.payload_bytes),
					properties: obj(x.properties),
				};
			});
			const messages = ready ? all : all.slice(0, cycleOf(all));
			return { op: 'peek', messages };
		}
		case 'publish': {
			const result = await api.request<Json>('POST', `exchanges/${vh}/${enc(r.exchange || 'amq.default')}/publish`, { properties: r.properties, routing_key: r.routingKey, payload: r.payload, payload_encoding: 'string' });
			return { op: 'publish', routed: result.routed === true };
		}
		case 'purge':
			await api.request('DELETE', `queues/${vh}/${enc(r.name)}/contents`);
			return { op: 'done' };
		case 'deleteQueue':
			await api.request('DELETE', `queues/${vh}/${enc(r.name)}`);
			return { op: 'done' };
		case 'deleteExchange':
			await api.request('DELETE', `exchanges/${vh}/${enc(r.name)}`);
			return { op: 'done' };
		case 'createQueue':
			await api.request('PUT', `queues/${vh}/${enc(r.name)}`, { durable: r.type === 'classic' ? r.durable : true, auto_delete: false, arguments: { ...r.arguments, ...(r.type === 'classic' ? {} : { 'x-queue-type': r.type }) } });
			return { op: 'done' };
		case 'createExchange':
			await api.request('PUT', `exchanges/${vh}/${enc(r.name)}`, { type: r.type, durable: r.durable, auto_delete: false, internal: false, arguments: {} });
			return { op: 'done' };
		case 'bind':
			await api.request('POST', `bindings/${vh}/e/${enc(r.source)}/${r.destinationType === 'exchange' ? 'e' : 'q'}/${enc(r.destination)}`, { routing_key: r.routingKey, arguments: {} });
			return { op: 'done' };
		case 'definitionsAccess':
			return { op: 'definitionsAccess', admin: await isAdmin(api).catch(() => false) };
		case 'exportDefinitions': {
			if (r.server && !(await isAdmin(api))) throw new Error('Exporting the whole server needs the administrator tag');
			const definitions = await api.request<Json>('GET', r.server ? 'definitions' : `definitions/${vh}`);
			return { op: 'definitions', definitions: obj(definitions) };
		}
		case 'previewDefinitions':
			return { op: 'previewDefinitions', summary: await previewDefinitions(api, r.vhost, r.definitions, r.source) };
		case 'importDefinitions': {
			const { part } = vhostPart(r.definitions, r.source);
			if (!DEFINITION_KINDS.some(k => Array.isArray(part[k]) && (part[k] as unknown[]).length)) throw new Error('The file has nothing to import into a vhost');
			await api.request('POST', `definitions/${vh}`, part);
			return { op: 'importDefinitions', counts: countsOf(part) };
		}
		case 'unbind':
			await api.request('DELETE', `bindings/${vh}/e/${enc(r.source)}/${r.destinationType === 'exchange' ? 'e' : 'q'}/${enc(r.destination)}/${enc(r.propertiesKey)}`);
			return { op: 'done' };
	}
}

const noSql = (): never => {
	throw new Error('RabbitMQ has no queries. Open a queue or an exchange instead');
};

export const rabbitmqDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const api = new ManagementApi(connection, endpoint);
		const overview = await api.request<Json>('GET', 'overview').catch(err => {
			api.close();
			throw err;
		});
		/** The vhost of the connection, or all the user may see. */
		const vhosts = async (): Promise<string[]> => {
			const only = connection.database?.trim();
			if (only) return [only];
			return (await api.request<unknown[]>('GET', 'vhosts?columns=name')).map(v => str(obj(v).name)).sort((a, b) => (a === '/' ? -1 : b === '/' ? 1 : a.localeCompare(b)));
		};
		return {
			serverVersion: `RabbitMQ ${str(overview.rabbitmq_version)}${overview.cluster_name ? ` · ${str(overview.cluster_name)}` : ''}`,
			ping: async () => void (await api.request('GET', 'whoami')),
			async listSchemas(): Promise<SchemaInfo[]> {
				return Promise.all(
					(await vhosts()).map(async vhost => {
						const vh = enc(vhost);
						// Connections, policies and shovels are extras: a user may not see them, or the plugin is off.
						const [queues, exchanges, clients, policies, shovels] = await Promise.all([
							api.request<unknown[]>('GET', `queues/${vh}?columns=name,messages,message_bytes,type`),
							api.request<unknown[]>('GET', `exchanges/${vh}?columns=name,type`),
							api.request<unknown[]>('GET', `vhosts/${vh}/connections?columns=name,client_properties.connection_name,client_properties.product,peer_host`).catch(() => []),
							api.request<unknown[]>('GET', `policies/${vh}?columns=name,pattern`).catch(() => []),
							api.request<unknown[]>('GET', `shovels/${vh}?columns=name,state`).catch(() => []),
						]);
						// `note` is what the explorer shows next to (for a connection: instead of) the name.
						const extra = (prefix: string, list: unknown[], note: (x: Json) => string) => list.map(obj).map(x => ({ name: prefix + str(x.name), kind: 'table' as const, rowEstimate: 0, sizeBytes: 0, note: note(x) }));
						return {
							name: vhost,
							tables: [
								...queues.map(q => ({ name: QUEUE_PREFIX + str(obj(q).name), kind: 'table' as const, rowEstimate: num(obj(q).messages), sizeBytes: num(obj(q).message_bytes), note: str(obj(q).type) })),
								// The default exchange and the built-in amq.* ones are left out; publishing to a queue goes through the queue page.
								...exchanges.filter(x => str(obj(x).name) && !str(obj(x).name).startsWith('amq.')).map(x => ({ name: EXCHANGE_PREFIX + str(obj(x).name), kind: 'view' as const, rowEstimate: 0, sizeBytes: 0, note: str(obj(x).type) })),
								...extra(CONNECTION_PREFIX, clients, x => str(obj(x.client_properties).connection_name) || str(obj(x.client_properties).product) || str(x.peer_host)),
								...extra(POLICY_PREFIX, policies, x => str(x.pattern)),
								...extra(SHOVEL_PREFIX, shovels, x => str(x.state)),
							].sort((a, b) => a.name.localeCompare(b.name)),
						};
					}),
				);
			},
			// Users are the server's, not a vhost's: the explorer shows them beside the vhosts.
			listObjects: () => listUsers((method, path) => api.request(method, path)),
			objectDefinition: async (kind, name) => (kind === 'user' ? userDefinition((method, path) => api.request(method, path), name) : null),
			query: async () => noSql(),
			tableInfo: async () => ({ columns: [], primaryKey: [] }) as never,
			diagram: async () => ({ tables: [], relations: [] }),
			tableDetails: async () => ({ foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: '' }) as never,
			columnCatalog: async () => ({}) as never,
			async broker(request: BrokerRequest): Promise<BrokerResponse> {
				if (connection.readOnly && BROKER_WRITES.includes(request.op)) throw new Error('This connection is read-only');
				return handle(api, request);
			},
			close: async () => api.close(),
		};
	},
};
