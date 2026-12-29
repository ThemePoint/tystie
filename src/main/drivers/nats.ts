import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import {
	connect,
	credsAuthenticator,
	headers as natsHeaders,
	nkeyAuthenticator,
	tokenAuthenticator,
	usernamePasswordAuthenticator,
	type Authenticator,
	type Msg,
	type MsgHdrs,
	type NatsConnection,
	type NodeConnectionOptions,
	type Subscription,
} from '@nats-io/transport-node';
import { DeliverPolicy, jetstream, jetstreamManager, type ConsumerInfo, type JetStreamClient, type JetStreamManager, type OrderedConsumerOptions, type StreamInfo } from '@nats-io/jetstream';
import { Kvm, type KV, type KvEntry } from '@nats-io/kv';
import { Objm, type ObjectStore } from '@nats-io/obj';
import type { Connection, SchemaInfo } from '../../shared/ipc';
import { MESSAGE_SHOW_BYTES } from '../../shared/kafka';
import {
	CORE_TABLE,
	KV_HISTORY_MAX,
	KV_KEYS_MAX,
	NATS_BROWSE_MAX,
	NATS_SCHEMA,
	NATS_WRITES,
	TAIL_MAX,
	natsTable,
	type NatsAccountInfo,
	type NatsBrowseFrom,
	type NatsConfigEntry,
	type NatsConsumerRow,
	type NatsHeader,
	type NatsKvEntry,
	type NatsKvRow,
	type NatsMessage,
	type NatsObjectStoreRow,
	type NatsPayload,
	type NatsRequest,
	type NatsResponse,
	type NatsServerInfo,
	type NatsStreamDetail,
	type NatsStreamRow,
	type NatsTailMessage,
} from '../../shared/nats';
import { CONNECT_TIMEOUT_MS, param, type Driver, type DriverSession, type Endpoint } from './types';
import { nodeTls, readSecretFile, tlsOf } from './tls';

/**
 * NATS through the official client (@nats-io/transport-node), with JetStream, key/value buckets and
 * object stores through their own packages. Core NATS: server info, a live subscription (capped, read by
 * polling), publish and request/reply. JetStream: streams with their consumers, browsing through an
 * ordered consumer (ephemeral, no acks, deleted afterwards: no durable consumer moves), deleting one
 * message and purging. Payloads are shown, never logged.
 */

/** What saving an object needs from the window (main/connections/ipc asks where to save). */
export interface NatsUi {
	saveFile(name: string): Promise<string | null>;
}

/** Raw bytes one browse keeps at most. */
const BROWSE_BUDGET = 24 * 1024 * 1024;
/** Bytes of a live subscription's payload kept for display (it keeps up to TAIL_MAX messages). */
const TAIL_SHOW_BYTES = 16 * 1024;
/** A live subscription nobody reads any more (the window went away) is stopped after this. */
const TAIL_IDLE_MS = 60_000;
const NANOS_PER_MS = 1_000_000;

// ---- connection settings ----

/** `host:port`, `nats://host:port`, `[::1]:4222` or `host` (gets `port`). */
function serverAddress(entry: string, port: number): string {
	const value = entry.trim();
	if (/^(nats|tls|wss?):\/\//i.test(value)) return value;
	if (/^\[[^\]]+\]:\d+$/.test(value) || /^[^:\s]+:\d+$/.test(value)) return value;
	if (value.startsWith('[')) return `${value}:${port}`;
	return value.includes(':') ? `[${value}]:${port}` : `${value}:${port}`;
}

/** The client's options: servers, TLS and the login (user/password, token, NKey seed or creds file). */
export async function natsOptions(connection: Connection, endpoint: Endpoint): Promise<NodeConnectionOptions> {
	const port = endpoint.port ?? connection.port ?? 4222;
	const first = (endpoint.host ?? connection.host ?? '127.0.0.1').trim();
	// Through a tunnel only its local end can be reached: no other servers, no cluster updates.
	const more = endpoint.tunneled ? [] : (param(connection, 'servers') ?? '').split(',');
	const servers = [
		...new Set(
			[first, ...more]
				.map(s => s.trim())
				.filter(Boolean)
				.map(s => serverAddress(s, port)),
		),
	];
	const own = tlsOf(endpoint);
	let authenticator: Authenticator | undefined;
	if (connection.auth === 'password') {
		const secret = endpoint.password ?? '';
		const kind = (param(connection, 'natsAuth') ?? '').toLowerCase();
		if (kind === 'token') {
			if (!secret) throw new Error('Enter the token');
			authenticator = tokenAuthenticator(secret);
		} else if (kind === 'nkey') {
			const seed = secret.trim();
			if (!/^SU[A-Z2-7]{56}$/.test(seed)) throw new Error('The NKey seed must be a user seed (starts with SU, 58 characters)');
			authenticator = nkeyAuthenticator(new TextEncoder().encode(seed));
		} else if (kind === 'creds') {
			const file = param(connection, 'credsFile');
			if (!file) throw new Error('Pick the creds file (JWT and seed)');
			const creds = await readSecretFile(file, 'creds file');
			if (!creds.includes('-----BEGIN NATS USER JWT-----')) throw new Error(`The creds file ${file} holds no NATS user JWT`);
			authenticator = credsAuthenticator(new Uint8Array(creds));
		} else if (kind === '') authenticator = usernamePasswordAuthenticator(endpoint.user ?? connection.user ?? '', secret);
		else throw new Error(`Unknown NATS login "${kind}" (token, nkey or creds)`);
	}
	return {
		servers,
		name: 'tystie',
		timeout: CONNECT_TIMEOUT_MS,
		// The tunnel's or the given servers only: what the cluster announces may not be reachable from here.
		noRandomize: true,
		ignoreClusterUpdates: !!endpoint.tunneled,
		maxReconnectAttempts: 20,
		reconnectTimeWait: 1000,
		...(own ? { tls: (own.mode === 'disable' ? null : nodeTls(own, endpoint.servername)) as NodeConnectionOptions['tls'] } : {}),
		...(authenticator ? { authenticator } : {}),
	};
}

// ---- values ----

const utf8 = new TextDecoder('utf-8', { fatal: true });
/** Text as text; control bytes or broken UTF-8 as base64. Cut at `max` bytes. */
export function toPayload(data: Uint8Array, max: number = MESSAGE_SHOW_BYTES): NatsPayload {
	const truncated = data.length > max;
	const shown = Buffer.from(data.buffer, data.byteOffset, Math.min(data.length, max));
	for (let trim = 0; trim <= (truncated ? 3 : 0); trim++) {
		try {
			const text = utf8.decode(shown.subarray(0, shown.length - trim));
			// eslint-disable-next-line no-control-regex
			if (!/[\x00-\x08\x0e-\x1f\x7f]/.test(text)) return { text, encoding: 'utf8', bytes: data.length, truncated };
			break;
		} catch {
			// a cut character: try shorter
		}
	}
	return { text: shown.toString('base64'), encoding: 'base64', bytes: data.length, truncated };
}

/** Headers as pairs (a key with several values gives several pairs); a status (503, 408, …) comes first. */
export function headerList(h: MsgHdrs | undefined): NatsHeader[] {
	if (!h) return [];
	const out: NatsHeader[] = [];
	if (h.code) out.push({ key: 'Status', value: `${h.code}${h.description ? ` ${h.description}` : ''}` });
	for (const key of h.keys()) for (const value of h.values(key)) out.push({ key, value });
	return out;
}

function toHeaders(list: NatsHeader[]): MsgHdrs | undefined {
	if (!list.length) return undefined;
	const h = natsHeaders();
	for (const { key, value } of list) h.append(key, value);
	return h;
}

const ms = (iso: string | undefined | null): number | null => {
	if (!iso || iso.startsWith('0001-')) return null;
	const t = Date.parse(iso);
	return Number.isFinite(t) ? t : null;
};
const nanosToMs = (n: number | undefined): number => Math.round((n ?? 0) / NANOS_PER_MS);

export function streamRow(si: StreamInfo): NatsStreamRow {
	const c = si.config;
	const s = si.state;
	const subjects = c.subjects ?? [];
	const backing = c.name.startsWith('KV_') && subjects.some(x => x.startsWith('$KV.')) ? 'kv' : c.name.startsWith('OBJ_') && subjects.some(x => x.startsWith('$O.')) ? 'object' : null;
	return {
		name: c.name,
		subjects,
		storage: c.storage === 'memory' ? 'memory' : 'file',
		retention: c.retention === 'interest' ? 'interest' : c.retention === 'workqueue' ? 'workqueue' : 'limits',
		replicas: c.num_replicas ?? 1,
		messages: s.messages,
		bytes: s.bytes,
		consumers: s.consumer_count,
		firstSeq: s.first_seq,
		lastSeq: s.last_seq,
		lastTs: s.messages ? ms(s.last_ts) : null,
		backing,
		sealed: !!c.sealed,
	};
}

export function kvRow(si: StreamInfo): NatsKvRow {
	return {
		bucket: si.config.name.slice(3),
		values: si.state.messages,
		bytes: si.state.bytes,
		history: si.config.max_msgs_per_subject ?? 1,
		ttlMs: nanosToMs(si.config.max_age),
		storage: si.config.storage === 'memory' ? 'memory' : 'file',
		replicas: si.config.num_replicas ?? 1,
	};
}

export function objectStoreRow(si: StreamInfo): NatsObjectStoreRow {
	return {
		bucket: si.config.name.slice(4),
		description: si.config.description ?? '',
		bytes: si.state.bytes,
		sealed: !!si.config.sealed,
		storage: si.config.storage === 'memory' ? 'memory' : 'file',
		replicas: si.config.num_replicas ?? 1,
		ttlMs: nanosToMs(si.config.max_age),
	};
}

export function consumerRow(ci: ConsumerInfo): NatsConsumerRow {
	const c = ci.config;
	return {
		name: ci.name,
		durable: !!c.durable_name,
		description: c.description ?? '',
		filterSubjects: c.filter_subjects?.length ? c.filter_subjects : c.filter_subject ? [c.filter_subject] : [],
		ackPolicy: String(c.ack_policy ?? ''),
		deliverPolicy: String(c.deliver_policy ?? ''),
		pull: !c.deliver_subject,
		deliverSubject: c.deliver_subject ?? null,
		pending: ci.num_pending,
		ackPending: ci.num_ack_pending,
		redelivered: ci.num_redelivered,
		waiting: ci.num_waiting,
		deliveredSeq: ci.delivered?.stream_seq ?? 0,
		ackFloorSeq: ci.ack_floor?.stream_seq ?? 0,
		paused: !!ci.paused,
		// The server sends an ISO time, the client's types say number.
		lastActive: ms(String((ci.delivered as { last_active?: unknown } | undefined)?.last_active ?? '')),
	};
}

/** A stream's settings for the panel: limits (-1: none), times in ms, flags. */
export function streamConfig(si: StreamInfo): NatsConfigEntry[] {
	const c = si.config;
	const out: NatsConfigEntry[] = [
		{ name: 'max_msgs', value: c.max_msgs ?? -1, kind: 'count' },
		{ name: 'max_bytes', value: c.max_bytes ?? -1, kind: 'bytes' },
		{ name: 'max_age', value: nanosToMs(c.max_age), kind: 'ms' },
		{ name: 'max_msg_size', value: c.max_msg_size ?? -1, kind: 'bytes' },
		{ name: 'max_msgs_per_subject', value: c.max_msgs_per_subject ?? -1, kind: 'count' },
		{ name: 'max_consumers', value: c.max_consumers ?? -1, kind: 'count' },
		{ name: 'discard', value: String(c.discard ?? 'old'), kind: 'text' },
		{ name: 'duplicate_window', value: nanosToMs(c.duplicate_window), kind: 'ms' },
		{ name: 'compression', value: String(c.compression ?? 'none'), kind: 'text' },
		{ name: 'allow_direct', value: !!c.allow_direct, kind: 'flag' },
		{ name: 'deny_delete', value: !!c.deny_delete, kind: 'flag' },
		{ name: 'deny_purge', value: !!c.deny_purge, kind: 'flag' },
		{ name: 'allow_rollup_hdrs', value: !!c.allow_rollup_hdrs, kind: 'flag' },
	];
	if (c.mirror) out.push({ name: 'mirror', value: c.mirror.name, kind: 'text' });
	if (c.sources?.length) out.push({ name: 'sources', value: c.sources.map(s => s.name).join(', '), kind: 'text' });
	return out;
}

const tailMessage = (m: Msg, n: number, max: number): NatsTailMessage => ({ n, subject: m.subject, reply: m.reply ?? null, time: Date.now(), headers: headerList(m.headers), payload: toPayload(m.data, max) });

/** Errors the user can act on, instead of the client's codes. */
function friendly(err: unknown, servers: string[]): Error {
	const e = err as Error & { code?: string };
	const text = `${e?.name ?? ''} ${e?.message ?? String(err)} ${e?.code ?? ''}`;
	if (/ECONNREFUSED|CONNECTION_REFUSED/i.test(text)) return new Error(`NATS did not answer at ${servers.join(', ')}`);
	if (/authorization violation|authentication/i.test(text)) return new Error('NATS refused the login (user, token, NKey or creds)');
	if (/permissions? violation/i.test(text)) return new Error(`Not allowed: ${e.message}`);
	if (/no responders/i.test(text)) return new Error('Nobody listens on this subject (no responders)');
	if (/timeout/i.test(text)) return new Error('NATS did not answer in time');
	return e instanceof Error ? e : new Error(String(err));
}

const noSql = (): never => {
	throw new Error('NATS has no queries. Open a stream, a bucket or the core tools');
};

interface Tail {
	sub: Subscription;
	messages: NatsTailMessage[];
	n: number;
	dropped: number;
	read: number;
}

export class NatsClient {
	private jsmPromise: Promise<JetStreamManager> | null = null;
	private js: JetStreamClient | null = null;
	private kvs: Map<string, Promise<KV>> = new Map();
	private objs: Map<string, Promise<ObjectStore>> = new Map();
	private tails: Map<string, Tail> = new Map();
	private sweep: ReturnType<typeof setInterval>;

	constructor(
		readonly nc: NatsConnection,
		private readonly monitor: string | undefined,
	) {
		this.sweep = setInterval(() => {
			for (const [id, tail] of this.tails) if (Date.now() - tail.read > TAIL_IDLE_MS) this.stopTail(id);
		}, 15_000);
		this.sweep.unref?.();
	}

	get jetstreamOn(): boolean {
		return !!this.nc.info?.jetstream;
	}

	private jsm(): Promise<JetStreamManager> {
		if (!this.jetstreamOn) return Promise.reject(new Error('JetStream is not enabled on this server'));
		this.jsmPromise ??= jetstreamManager(this.nc, { timeout: 10_000 }).catch(err => {
			this.jsmPromise = null;
			throw err;
		});
		return this.jsmPromise;
	}
	private jsc(): JetStreamClient {
		this.js ??= jetstream(this.nc, { timeout: 10_000 });
		return this.js;
	}
	private kv(bucket: string): Promise<KV> {
		let kv = this.kvs.get(bucket);
		if (!kv) {
			kv = new Kvm(this.nc).open(bucket, { bindOnly: true });
			kv.catch(() => this.kvs.delete(bucket));
			this.kvs.set(bucket, kv);
		}
		return kv;
	}
	private obj(bucket: string): Promise<ObjectStore> {
		let os = this.objs.get(bucket);
		if (!os) {
			os = new Objm(this.nc).open(bucket);
			os.catch(() => this.objs.delete(bucket));
			this.objs.set(bucket, os);
		}
		return os;
	}

	/** Connections on the server: the system account's VARZ if this login may ask, else the monitoring port. */
	private async connections(): Promise<{ n: number; from: 'system' | 'monitor' } | null> {
		try {
			const reply = await this.nc.request('$SYS.REQ.SERVER.PING.VARZ', '', { timeout: 800 });
			const n = (reply.json() as { data?: { connections?: number } }).data?.connections;
			if (typeof n === 'number') return { n, from: 'system' };
		} catch {
			// not the system account: try the monitoring port
		}
		if (this.monitor) {
			try {
				const base = /^https?:\/\//i.test(this.monitor) ? this.monitor : `http://${this.monitor}`;
				const response = await fetch(`${base.replace(/\/+$/, '')}/varz`, { signal: AbortSignal.timeout(2000) });
				const n = ((await response.json()) as { connections?: number }).connections;
				if (typeof n === 'number') return { n, from: 'monitor' };
			} catch {
				// not reachable
			}
		}
		return null;
	}

	async server(): Promise<NatsServerInfo> {
		const info = this.nc.info;
		const [rtt, conns] = await Promise.all([this.nc.rtt().catch(() => null), this.connections()]);
		return {
			serverId: info?.server_id ?? '',
			serverName: info?.server_name ?? '',
			version: info?.version ?? '',
			go: info?.go ?? '',
			host: info?.host ?? '',
			port: info?.port ?? 0,
			cluster: info?.cluster ?? null,
			connectUrls: info?.connect_urls ?? [],
			maxPayload: info?.max_payload ?? 0,
			headers: !!info?.headers,
			tls: !!info?.tls_required || !!info?.tls_verify,
			jetstream: !!info?.jetstream,
			clientId: info?.client_id ?? null,
			clientIp: info?.client_ip ?? null,
			connections: conns?.n ?? null,
			connectionsFrom: conns?.from ?? null,
			rttMs: rtt === null ? null : Math.round(rtt * 10) / 10,
		};
	}

	async streamInfos(): Promise<StreamInfo[]> {
		const jsm = await this.jsm();
		const out: StreamInfo[] = [];
		for await (const si of jsm.streams.list()) out.push(si);
		return out.sort((a, b) => a.config.name.localeCompare(b.config.name));
	}

	async overview(): Promise<NatsResponse> {
		const server = await this.server();
		if (!server.jetstream) return { op: 'overview', server, account: null, streams: [], kv: [], objects: [], jetstreamError: null };
		try {
			const jsm = await this.jsm();
			const [infos, a] = await Promise.all([this.streamInfos(), jsm.getAccountInfo()]);
			const account: NatsAccountInfo = {
				memory: a.memory,
				storage: a.storage,
				streams: a.streams,
				consumers: a.consumers,
				maxMemory: a.limits?.max_memory ?? -1,
				maxStorage: a.limits?.max_storage ?? -1,
				apiTotal: a.api?.total ?? 0,
				apiErrors: a.api?.errors ?? 0,
				domain: a.domain ?? null,
			};
			const rows = infos.map(streamRow);
			return {
				op: 'overview',
				server,
				account,
				streams: rows,
				kv: infos.filter((_, i) => rows[i].backing === 'kv').map(kvRow),
				objects: infos.filter((_, i) => rows[i].backing === 'object').map(objectStoreRow),
				jetstreamError: null,
			};
		} catch (err) {
			// JetStream on, but this account may not use it (or the API is not reachable).
			return { op: 'overview', server, account: null, streams: [], kv: [], objects: [], jetstreamError: (err as Error).message };
		}
	}

	async stream(name: string): Promise<NatsStreamDetail> {
		const jsm = await this.jsm();
		const si = await jsm.streams.info(name);
		const consumers: NatsConsumerRow[] = [];
		for await (const ci of jsm.consumers.list(name)) consumers.push(consumerRow(ci));
		consumers.sort((a, b) => Number(b.durable) - Number(a.durable) || a.name.localeCompare(b.name));
		return {
			row: streamRow(si),
			description: si.config.description ?? '',
			config: streamConfig(si),
			firstTs: si.state.messages ? ms(si.state.first_ts) : null,
			deleted: si.state.num_deleted ?? 0,
			subjectCount: si.state.num_subjects ?? 0,
			consumers,
			cluster: si.cluster ? { name: si.cluster.name ?? null, leader: si.cluster.leader ?? null, replicas: (si.cluster.replicas ?? []).map(r => ({ name: r.name, current: r.current, lag: r.lag ?? 0 })) } : null,
		};
	}

	/** Reads up to `limit` messages from `start` through an ordered consumer, which is deleted afterwards. */
	private async readFrom(stream: string, subject: string | null, opts: Partial<OrderedConsumerOptions>, limit: number, budget: { bytes: number }): Promise<{ messages: NatsMessage[]; capped: boolean }> {
		const consumer = await this.jsc().consumers.get(stream, { ...opts, ...(subject ? { filter_subjects: [subject] } : {}), inactive_threshold: 30_000 });
		const messages: NatsMessage[] = [];
		let capped = false;
		try {
			const iter = await consumer.fetch({ max_messages: limit, expires: 2000 });
			for await (const m of iter) {
				budget.bytes += m.data.length;
				messages.push({ seq: m.seq, subject: m.subject, time: m.time.getTime(), headers: headerList(m.headers), payload: toPayload(m.data) });
				if (budget.bytes > BROWSE_BUDGET) {
					capped = messages.length < limit;
					break;
				}
				if (m.info.pending === 0 || messages.length >= limit) break;
			}
		} finally {
			await consumer.delete().catch(() => undefined);
		}
		return { messages, capped };
	}

	async browse(stream: string, subject: string | null, start: NatsBrowseFrom, limit: number): Promise<{ messages: NatsMessage[]; capped: boolean }> {
		const jsm = await this.jsm();
		const { state } = await jsm.streams.info(stream);
		if (!state.messages) return { messages: [], capped: false };
		const budget = { bytes: 0 };
		if (start.from === 'earliest') return this.readFrom(stream, subject, { deliver_policy: DeliverPolicy.All }, limit, budget);
		if (start.from === 'seq') {
			if (start.seq > state.last_seq) return { messages: [], capped: false };
			return this.readFrom(stream, subject, { deliver_policy: DeliverPolicy.StartSequence, opt_start_seq: Math.max(start.seq, state.first_seq) }, limit, budget);
		}
		if (start.from === 'time') return this.readFrom(stream, subject, { deliver_policy: DeliverPolicy.StartTime, opt_start_time: new Date(start.time).toISOString() }, limit, budget);
		// Newest: the last `limit` messages. With a subject filter they may lie further back: the window grows until enough are found.
		let window = limit;
		for (let round = 0; ; round++) {
			const from = Math.max(state.first_seq, state.last_seq - window + 1);
			const read = await this.readFrom(stream, subject, { deliver_policy: DeliverPolicy.StartSequence, opt_start_seq: from }, subject ? NATS_BROWSE_MAX * 4 : limit, budget);
			if (!subject || read.messages.length >= limit || from <= state.first_seq || round >= 4 || read.capped) return { messages: read.messages.slice(-limit), capped: read.capped };
			window *= 16;
			budget.bytes = 0;
		}
	}

	async deleteMessage(stream: string, seq: number): Promise<void> {
		const jsm = await this.jsm();
		if (!(await jsm.streams.deleteMessage(stream, seq, false))) throw new Error(`Message ${seq} could not be deleted`);
	}

	async purge(stream: string, subject: string | null): Promise<number> {
		const jsm = await this.jsm();
		const result = await jsm.streams.purge(stream, subject ? { filter: subject } : undefined);
		return result.purged;
	}

	/** Core publish; `jetstream`: through JetStream, which answers with the stream and sequence that stored it. */
	async publish(subject: string, payload: string, headers: NatsHeader[], viaJetstream: boolean): Promise<{ stream: string | null; seq: number | null }> {
		const h = toHeaders(headers);
		if (viaJetstream) {
			const ack = await this.jsc().publish(subject, payload, h ? { headers: h } : undefined);
			return { stream: ack.stream, seq: ack.seq };
		}
		this.nc.publish(subject, payload, h ? { headers: h } : undefined);
		await this.nc.flush();
		return { stream: null, seq: null };
	}

	async request(subject: string, payload: string, headers: NatsHeader[], timeoutMs: number): Promise<{ reply: NatsTailMessage; ms: number }> {
		const h = toHeaders(headers);
		const started = Date.now();
		const reply = await this.nc.request(subject, payload, { timeout: timeoutMs, ...(h ? { headers: h } : {}) });
		return { reply: tailMessage(reply, 1, MESSAGE_SHOW_BYTES), ms: Date.now() - started };
	}

	tailStart(subject: string, queue: string | null, max: number): string {
		const id = crypto.randomUUID();
		const tail: Tail = { sub: null as unknown as Subscription, messages: [], n: 0, dropped: 0, read: Date.now() };
		tail.sub = this.nc.subscribe(subject, {
			max: Math.min(max, TAIL_MAX),
			...(queue ? { queue } : {}),
			callback: (err, m) => {
				if (err) return;
				tail.n++;
				tail.messages.push(tailMessage(m, tail.n, TAIL_SHOW_BYTES));
				if (tail.messages.length > TAIL_MAX) {
					tail.messages.shift();
					tail.dropped++;
				}
			},
		});
		this.tails.set(id, tail);
		return id;
	}

	tailRead(id: string, after: number): NatsResponse {
		const tail = this.tails.get(id);
		if (!tail) return { op: 'tailRead', messages: [], running: false, dropped: 0, total: 0 };
		tail.read = Date.now();
		const running = !tail.sub.isClosed();
		return { op: 'tailRead', messages: tail.messages.filter(m => m.n > after), running, dropped: tail.dropped, total: tail.n };
	}

	stopTail(id: string): void {
		const tail = this.tails.get(id);
		if (!tail) return;
		if (!tail.sub.isClosed()) tail.sub.unsubscribe();
		this.tails.delete(id);
	}

	async kvKeys(bucket: string, filter: string | null): Promise<{ keys: string[]; capped: boolean }> {
		const kv = await this.kv(bucket);
		const keys: string[] = [];
		let capped = false;
		const iter = await kv.keys(filter || '>');
		for await (const k of iter) {
			if (keys.length >= KV_KEYS_MAX) {
				capped = true;
				iter.stop();
				break;
			}
			keys.push(k);
		}
		return { keys: keys.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), capped };
	}

	async kvGet(bucket: string, key: string): Promise<{ entry: NatsKvEntry | null; history: NatsKvEntry[] }> {
		const kv = await this.kv(bucket);
		const toEntry = (e: KvEntry): NatsKvEntry => ({ key: e.key, revision: e.revision, created: e.created.getTime(), operation: e.operation, payload: e.operation === 'PUT' ? toPayload(e.value) : null });
		const current = await kv.get(key);
		const history: NatsKvEntry[] = [];
		const iter = await kv.history({ key });
		for await (const e of iter) {
			history.push({ ...toEntry(e), payload: e.operation === 'PUT' ? toPayload(e.value, 4096) : null });
			if (history.length >= KV_HISTORY_MAX) {
				iter.stop();
				break;
			}
		}
		return { entry: current ? toEntry(current) : null, history: history.reverse() };
	}

	async kvPut(bucket: string, key: string, value: string): Promise<number> {
		return (await this.kv(bucket)).put(key, value);
	}

	async kvDelete(bucket: string, key: string, purge: boolean): Promise<void> {
		const kv = await this.kv(bucket);
		await (purge ? kv.purge(key) : kv.delete(key));
	}

	async objects(bucket: string): Promise<NatsResponse> {
		const os = await this.obj(bucket);
		const list = await os.list();
		return {
			op: 'objects',
			objects: list
				.filter(o => !o.deleted)
				.map(o => ({ name: o.name, size: o.size, chunks: o.chunks, mtime: ms(o.mtime) ?? 0, digest: o.digest ?? '', description: o.description ?? '' }))
				.sort((a, b) => a.name.localeCompare(b.name)),
		};
	}

	async download(bucket: string, name: string, ui: NatsUi): Promise<NatsResponse> {
		const os = await this.obj(bucket);
		const info = await os.info(name);
		if (!info || info.deleted) throw new Error(`No object ${name} in ${bucket}`);
		const path = await ui.saveFile(name.split('/').pop() || name);
		if (!path) return { op: 'objectDownload', path: null, bytes: 0 };
		const result = await os.get(name);
		if (!result) throw new Error(`No object ${name} in ${bucket}`);
		const out = createWriteStream(path);
		let bytes = 0;
		try {
			const reader = result.data.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				bytes += value.length;
				if (!out.write(value)) await once(out, 'drain');
			}
			const failed = await result.error;
			if (failed) throw failed;
		} finally {
			out.end();
			await once(out, 'close').catch(() => undefined);
		}
		return { op: 'objectDownload', path, bytes };
	}

	async close(): Promise<void> {
		clearInterval(this.sweep);
		for (const id of [...this.tails.keys()]) this.stopTail(id);
		await this.nc.close().catch(() => undefined);
	}
}

export const natsDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const options = await natsOptions(connection, endpoint);
		const servers = (options.servers as string[]) ?? [];
		let nc: NatsConnection;
		try {
			nc = await connect(options);
		} catch (err) {
			throw friendly(err, servers);
		}
		const client = new NatsClient(nc, param(connection, 'monitor'));
		const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
			try {
				return await work();
			} catch (err) {
				throw friendly(err, servers);
			}
		};
		return {
			serverVersion: `NATS ${nc.info?.version ?? ''}${client.jetstreamOn ? ' · JetStream' : ''}`,
			ping: async () => void (await nc.rtt()),
			async listSchemas(): Promise<SchemaInfo[]> {
				const infos = client.jetstreamOn ? await wrap(() => client.streamInfos()).catch(() => [] as StreamInfo[]) : [];
				const rows = infos.map(streamRow);
				return [
					{
						name: NATS_SCHEMA,
						tables: [
							// The server and core subjects: always there, also without JetStream.
							{ name: CORE_TABLE, kind: 'table' as const, rowEstimate: 0, sizeBytes: 0 },
							...rows.filter(r => !r.backing).map(r => ({ name: natsTable('stream', r.name), kind: 'table' as const, rowEstimate: r.messages, sizeBytes: r.bytes })),
							...infos.filter((_, i) => rows[i].backing === 'kv').map(si => ({ name: natsTable('kv', si.config.name.slice(3)), kind: 'table' as const, rowEstimate: si.state.messages, sizeBytes: si.state.bytes })),
							...infos.filter((_, i) => rows[i].backing === 'object').map(si => ({ name: natsTable('object', si.config.name.slice(4)), kind: 'table' as const, rowEstimate: 0, sizeBytes: si.state.bytes })),
						],
					},
				];
			},
			listObjects: async () => [],
			query: async () => noSql(),
			tableInfo: async () => ({ columns: [], primaryKey: [] }) as never,
			diagram: async () => ({ tables: [], relations: [] }),
			tableDetails: async () => ({ foreignKeys: [], referencedBy: [], indexes: [], constraints: [], triggers: [], ddl: '' }) as never,
			columnCatalog: async () => ({}) as never,
			async nats(request: NatsRequest, ui: NatsUi): Promise<NatsResponse> {
				if (connection.readOnly && NATS_WRITES.includes(request.op)) throw new Error('This connection is read-only');
				return wrap(async (): Promise<NatsResponse> => {
					switch (request.op) {
						case 'overview':
							return client.overview();
						case 'stream':
							return { op: 'stream', stream: await client.stream(request.name) };
						case 'browse':
							return { op: 'browse', ...(await client.browse(request.stream, request.subject, request.start, Math.min(NATS_BROWSE_MAX, request.limit))) };
						case 'deleteMessage':
							await client.deleteMessage(request.stream, request.seq);
							return { op: 'done' };
						case 'purge':
							return { op: 'purge', purged: await client.purge(request.stream, request.subject) };
						case 'publish':
							return { op: 'publish', ...(await client.publish(request.subject, request.payload, request.headers, request.jetstream)) };
						case 'request':
							return { op: 'request', ...(await client.request(request.subject, request.payload, request.headers, request.timeoutMs)) };
						case 'tailStart':
							return { op: 'tailStart', id: client.tailStart(request.subject, request.queue, request.max) };
						case 'tailRead':
							return client.tailRead(request.id, request.after);
						case 'tailStop':
							client.stopTail(request.id);
							return { op: 'done' };
						case 'kvKeys':
							return { op: 'kvKeys', ...(await client.kvKeys(request.bucket, request.filter)) };
						case 'kvGet':
							return { op: 'kvGet', ...(await client.kvGet(request.bucket, request.key)) };
						case 'kvPut':
							return { op: 'kvPut', revision: await client.kvPut(request.bucket, request.key, request.value) };
						case 'kvDelete':
							await client.kvDelete(request.bucket, request.key, request.purge);
							return { op: 'done' };
						case 'objects':
							return client.objects(request.bucket);
						case 'objectDownload':
							return client.download(request.bucket, request.name, ui);
					}
				});
			},
			close: () => client.close(),
		};
	},
};
