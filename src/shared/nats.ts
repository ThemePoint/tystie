import type { KafkaPayload } from './kafka';

/**
 * NATS with JetStream: what the NATS dashboard asks the main process for, and what comes back. The
 * explorer lists one schema (the server) whose tables are the core tools (`@core`), the streams
 * (`s:<name>`), the key/value buckets (`k:<bucket>`) and the object stores (`o:<bucket>`). Without
 * JetStream only the core tools are there.
 */

/** The one schema a NATS connection has; fixed, so saved tabs stay valid. */
export const NATS_SCHEMA = 'nats';
export const CORE_TABLE = '@core';
export type NatsNodeKind = 'core' | 'stream' | 'kv' | 'object';
export type NatsNode = { kind: NatsNodeKind; name: string };
const PREFIX: Record<Exclude<NatsNodeKind, 'core'>, string> = { stream: 's:', kv: 'k:', object: 'o:' };
export function natsNode(table: string): NatsNode | null {
	if (table === CORE_TABLE) return { kind: 'core', name: '' };
	for (const [kind, prefix] of Object.entries(PREFIX) as [Exclude<NatsNodeKind, 'core'>, string][]) if (table.startsWith(prefix)) return { kind, name: table.slice(prefix.length) };
	return null;
}
export const natsTable = (kind: NatsNodeKind, name: string): string => (kind === 'core' ? CORE_TABLE : `${PREFIX[kind]}${name}`);

/** A payload or header value as shown: like a Kafka message's (text or base64, cut at MESSAGE_SHOW_BYTES). */
export type NatsPayload = Omit<KafkaPayload, 'schemaId'>;
export interface NatsHeader {
	key: string;
	value: string;
}

export interface NatsServerInfo {
	serverId: string;
	serverName: string;
	version: string;
	/** Go version the server was built with. */
	go: string;
	host: string;
	port: number;
	/** Cluster name; null when the server runs alone. */
	cluster: string | null;
	/** Other servers of the cluster the client was told about. */
	connectUrls: string[];
	maxPayload: number;
	headers: boolean;
	tls: boolean;
	jetstream: boolean;
	/** This client, as the server sees it. */
	clientId: number | null;
	clientIp: string | null;
	/** Connections on the server: from the system account or the monitoring port; null when neither answers. */
	connections: number | null;
	/** Where `connections` came from. */
	connectionsFrom: 'system' | 'monitor' | null;
	/** Round trip of the last ping, ms. */
	rttMs: number | null;
}

export interface NatsAccountInfo {
	memory: number;
	storage: number;
	streams: number;
	consumers: number;
	/** -1: no limit. */
	maxMemory: number;
	maxStorage: number;
	apiTotal: number;
	apiErrors: number;
	domain: string | null;
}

export interface NatsStreamRow {
	name: string;
	subjects: string[];
	storage: 'file' | 'memory';
	retention: 'limits' | 'interest' | 'workqueue';
	replicas: number;
	messages: number;
	bytes: number;
	consumers: number;
	firstSeq: number;
	lastSeq: number;
	/** Epoch ms of the newest message; null when empty. */
	lastTs: number | null;
	/** KV bucket (`KV_…`) or object store (`OBJ_…`) underneath: listed under its own tab. */
	backing: 'kv' | 'object' | null;
	sealed: boolean;
}

export interface NatsKvRow {
	bucket: string;
	values: number;
	bytes: number;
	history: number;
	/** ms; 0: kept forever. */
	ttlMs: number;
	storage: 'file' | 'memory';
	replicas: number;
}

export interface NatsObjectStoreRow {
	bucket: string;
	description: string;
	bytes: number;
	sealed: boolean;
	storage: 'file' | 'memory';
	replicas: number;
	/** ms; 0: kept forever. */
	ttlMs: number;
}

export interface NatsConsumerRow {
	name: string;
	durable: boolean;
	description: string;
	filterSubjects: string[];
	ackPolicy: string;
	deliverPolicy: string;
	/** Pull or push (with its subject). */
	pull: boolean;
	deliverSubject: string | null;
	/** Messages not delivered yet. */
	pending: number;
	/** Delivered, not acknowledged yet. */
	ackPending: number;
	redelivered: number;
	/** Pull requests waiting. */
	waiting: number;
	deliveredSeq: number;
	ackFloorSeq: number;
	paused: boolean;
	/** Epoch ms of the last delivery; null: none yet. */
	lastActive: number | null;
}

/** A stream setting: `count`/`bytes` -1 means no limit, `ms` 0 means forever. */
export interface NatsConfigEntry {
	name: string;
	value: string | number | boolean;
	kind: 'count' | 'bytes' | 'ms' | 'text' | 'flag';
}

export interface NatsStreamDetail {
	row: NatsStreamRow;
	description: string;
	/** Settings for the facts list: limits, discard, duplicates window, … */
	config: NatsConfigEntry[];
	firstTs: number | null;
	deleted: number;
	subjectCount: number;
	consumers: NatsConsumerRow[];
	/** Leader and replicas when clustered. */
	cluster: { name: string | null; leader: string | null; replicas: { name: string; current: boolean; lag: number }[] } | null;
}

export interface NatsMessage {
	seq: number;
	subject: string;
	/** Epoch ms. */
	time: number;
	headers: NatsHeader[];
	payload: NatsPayload;
}

/** A message seen by a live subscription (core NATS, no sequence). */
export interface NatsTailMessage {
	/** Counts from 1 per subscription. */
	n: number;
	subject: string;
	reply: string | null;
	time: number;
	headers: NatsHeader[];
	payload: NatsPayload;
}

export interface NatsKvEntry {
	key: string;
	revision: number;
	created: number;
	/** PUT, DEL or PURGE. */
	operation: string;
	payload: NatsPayload | null;
}

export interface NatsObjectRow {
	name: string;
	size: number;
	chunks: number;
	mtime: number;
	digest: string;
	description: string;
}

/** Where browsing starts: the newest messages, the oldest, a sequence or a time. */
export type NatsBrowseFrom = { from: 'latest' } | { from: 'earliest' } | { from: 'seq'; seq: number } | { from: 'time'; time: number };

export const NATS_BROWSE_MAX = 500;
/** Messages one live subscription keeps at most; it stops by itself then. */
export const TAIL_MAX = 1000;
export const NATS_PUBLISH_MAX_BYTES = 1024 * 1024;
export const KV_KEYS_MAX = 5000;
export const KV_HISTORY_MAX = 64;
/** Subjects: tokens without spaces, `*` and `>` as wildcards (subscribing only). */
export const SUBJECT = /^[^\s]{1,1024}$/;
/** KV keys: what NATS allows (letters, digits, `-`, `_`, `=`, `.`, `/`). */
export const KV_KEY = /^[-/=.\w]{1,1024}$/;

export type NatsRequest =
	| { op: 'overview' }
	| { op: 'stream'; name: string }
	/** Reads through an ordered consumer (ephemeral, no acks): no durable consumer is created or moved. */
	| { op: 'browse'; stream: string; subject: string | null; start: NatsBrowseFrom; limit: number }
	| { op: 'deleteMessage'; stream: string; seq: number }
	/** `subject` null: the whole stream. */
	| { op: 'purge'; stream: string; subject: string | null }
	/** `jetstream`: through JetStream, which says which stream stored it (fails when none does). */
	| { op: 'publish'; subject: string; payload: string; headers: NatsHeader[]; jetstream: boolean }
	| { op: 'request'; subject: string; payload: string; headers: NatsHeader[]; timeoutMs: number }
	/** Starts a live subscription; it ends after `max` messages, on tailStop or when the connection closes. */
	| { op: 'tailStart'; subject: string; queue: string | null; max: number }
	/** Messages after `after` (their `n`), with whether the subscription is still running. */
	| { op: 'tailRead'; id: string; after: number }
	| { op: 'tailStop'; id: string }
	| { op: 'kvKeys'; bucket: string; filter: string | null }
	| { op: 'kvGet'; bucket: string; key: string }
	| { op: 'kvPut'; bucket: string; key: string; value: string }
	/** `purge`: also drops the key's history. */
	| { op: 'kvDelete'; bucket: string; key: string; purge: boolean }
	| { op: 'objects'; bucket: string }
	/** Asks where to save it, then writes the object there. */
	| { op: 'objectDownload'; bucket: string; name: string };

export const NATS_OPS = [
	'overview',
	'stream',
	'browse',
	'deleteMessage',
	'purge',
	'publish',
	'request',
	'tailStart',
	'tailRead',
	'tailStop',
	'kvKeys',
	'kvGet',
	'kvPut',
	'kvDelete',
	'objects',
	'objectDownload',
] as const satisfies readonly NatsRequest['op'][];
/** Sends or changes something; refused on read-only connections. A request is a message to a service too. */
export const NATS_WRITES: readonly NatsRequest['op'][] = ['deleteMessage', 'purge', 'publish', 'request', 'kvPut', 'kvDelete'];

export type NatsResponse =
	| { op: 'overview'; server: NatsServerInfo; account: NatsAccountInfo | null; streams: NatsStreamRow[]; kv: NatsKvRow[]; objects: NatsObjectStoreRow[]; jetstreamError: string | null }
	| { op: 'stream'; stream: NatsStreamDetail }
	/** `capped`: stopped at the size limit before `limit` messages. */
	| { op: 'browse'; messages: NatsMessage[]; capped: boolean }
	| { op: 'purge'; purged: number }
	/** `stream`/`seq`: a JetStream stream stored it. */
	| { op: 'publish'; stream: string | null; seq: number | null }
	| { op: 'request'; reply: NatsTailMessage; ms: number }
	| { op: 'tailStart'; id: string }
	| { op: 'tailRead'; messages: NatsTailMessage[]; running: boolean; dropped: number; total: number }
	| { op: 'kvKeys'; keys: string[]; capped: boolean }
	| { op: 'kvGet'; entry: NatsKvEntry | null; history: NatsKvEntry[] }
	| { op: 'kvPut'; revision: number }
	| { op: 'objects'; objects: NatsObjectRow[] }
	/** `path` null: the save was cancelled. */
	| { op: 'objectDownload'; path: string | null; bytes: number }
	| { op: 'done' };
