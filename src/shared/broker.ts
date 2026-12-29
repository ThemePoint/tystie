/**
 * Message brokers (RabbitMQ): what the queue and exchange pages ask the main process for, and what
 * comes back. The explorer lists a vhost's queues, exchanges, client connections, policies and
 * shovels as its tables, named with a prefix (`q:<name>`, `x:<name>`, …) so they may share names.
 */

export const QUEUE_PREFIX = 'q:';
export const EXCHANGE_PREFIX = 'x:';
export const CONNECTION_PREFIX = 'c:';
export const POLICY_PREFIX = 'p:';
export const SHOVEL_PREFIX = 's:';
export type BrokerNodeKind = 'queue' | 'exchange' | 'connection' | 'policy' | 'shovel';
export type BrokerNode = { kind: BrokerNodeKind; name: string };
const PREFIXES: [string, BrokerNodeKind][] = [
	[QUEUE_PREFIX, 'queue'],
	[EXCHANGE_PREFIX, 'exchange'],
	[CONNECTION_PREFIX, 'connection'],
	[POLICY_PREFIX, 'policy'],
	[SHOVEL_PREFIX, 'shovel'],
];
export function brokerNode(table: string): BrokerNode {
	const hit = PREFIXES.find(([prefix]) => table.startsWith(prefix));
	// No prefix: a tab saved before prefixes existed, which was always a queue.
	return hit ? { kind: hit[1], name: table.slice(hit[0].length) } : { kind: 'queue', name: table };
}
export const brokerTable = (kind: BrokerNodeKind, name: string): string => `${PREFIXES.find(([, k]) => k === kind)![0]}${name}`;

/** Messages per second, with the last minutes as samples (oldest first) for a small chart. */
export interface BrokerRate {
	rate: number;
	samples: number[];
}

export interface BrokerBinding {
	source: string;
	destination: string;
	destinationType: 'queue' | 'exchange';
	routingKey: string;
	arguments: Record<string, unknown>;
	/** Identifies the binding when it is removed. */
	propertiesKey: string;
}

export interface BrokerConsumer {
	tag: string;
	channel: string;
	/** Who consumes: the client's connection name, or its address. */
	client: string;
	prefetch: number;
	ackRequired: boolean;
}

export interface BrokerQueue {
	name: string;
	vhost: string;
	type: string;
	state: string;
	node: string;
	durable: boolean;
	autoDelete: boolean;
	exclusive: boolean;
	arguments: Record<string, unknown>;
	policy: string | null;
	ready: number;
	unacked: number;
	total: number;
	bytes: number;
	consumers: BrokerConsumer[];
	/** Messages in, out (delivered or fetched) and acknowledged. */
	rates: { publish: BrokerRate; deliver: BrokerRate; ack: BrokerRate };
	bindings: BrokerBinding[];
	idleSince: string | null;
}

export interface BrokerExchange {
	name: string;
	vhost: string;
	type: string;
	durable: boolean;
	autoDelete: boolean;
	internal: boolean;
	arguments: Record<string, unknown>;
	rates: { in: BrokerRate; out: BrokerRate };
	/** Where it routes to, and what routes into it. */
	bindings: BrokerBinding[];
	incoming: BrokerBinding[];
}

export interface BrokerMessage {
	exchange: string;
	routingKey: string;
	redelivered: boolean;
	payload: string;
	/** `base64` when the body is not text. */
	encoding: 'string' | 'base64';
	bytes: number;
	properties: Record<string, unknown>;
}

/** One row of the dashboard's queue table. Rates are messages per second right now. */
export interface BrokerQueueRow {
	name: string;
	type: string;
	state: string;
	ready: number;
	unacked: number;
	consumers: number;
	bytes: number;
	inRate: number;
	outRate: number;
}

/** One row of the dashboard's exchange table (built-in `amq.*` and the default exchange left out). */
export interface BrokerExchangeRow {
	name: string;
	type: string;
	internal: boolean;
	/** How many bindings route out of it. */
	bindings: number;
	inRate: number;
	outRate: number;
}

/** The queue arguments the create dialog offers (all optional). */
export interface QueueArguments {
	'x-message-ttl'?: number;
	'x-max-length'?: number;
	'x-dead-letter-exchange'?: string;
	'x-dead-letter-routing-key'?: string;
}
export const QUEUE_ARGUMENTS = ['x-message-ttl', 'x-max-length', 'x-dead-letter-exchange', 'x-dead-letter-routing-key'] as const satisfies readonly (keyof QueueArguments)[];

/** A client connected to the vhost (AMQP, MQTT, STOMP, …). Rates are bytes per second. */
export interface BrokerConnectionRow {
	/** The broker's id for it, used to close it. */
	name: string;
	/** What the client calls itself (its connection name, else its product), or '' if it says nothing. */
	client: string;
	user: string;
	/** Where it comes from: host:port. */
	peer: string;
	protocol: string;
	state: string;
	channels: number;
	tls: boolean;
	recvRate: number;
	sendRate: number;
	/** Epoch milliseconds. */
	connectedAt: number | null;
}

/** A broker node: running or not, and the alarms that block every publisher when raised. */
export interface BrokerNodeRow {
	name: string;
	running: boolean;
	memoryAlarm: boolean;
	diskAlarm: boolean;
	memoryUsed: number;
	memoryLimit: number;
	diskFree: number;
	diskFreeLimit: number;
}

/** One channel of a client connection: what it holds unacknowledged and how much it may (prefetch). */
export interface BrokerChannelRow {
	/** The broker's id for it ("client:port (2)"). */
	name: string;
	number: number;
	state: string;
	/** Per-consumer prefetch; 0 is unlimited. */
	prefetch: number;
	consumers: number;
	unacked: number;
	/** Published in confirm mode but not yet confirmed by the broker. */
	unconfirmed: number;
	confirm: boolean;
	transactional: boolean;
	ackRate: number;
	deliverRate: number;
	publishRate: number;
}

/** Limits set on a vhost; null where none is set. */
export interface BrokerVhostLimits {
	maxQueues: number | null;
	maxConnections: number | null;
}

/** One side of a shovel. `uri` is '' for this vhost; passwords in it are masked. */
export interface ShovelEnd {
	uri: string;
	kind: 'queue' | 'exchange';
	name: string;
	/** Routing key, for an exchange. */
	key: string;
}
/** A shovel: moves messages from a queue (or exchange) to another, here or on another server. */
export interface BrokerShovelRow {
	name: string;
	/** `static` ones come from the server's config file and cannot be changed here. */
	kind: 'dynamic' | 'static';
	/** running, starting, terminated, or '' when the plugin reports nothing yet. */
	state: string;
	/** Why it stopped, for a terminated one. */
	reason: string;
	source: ShovelEnd | null;
	destination: ShovelEnd | null;
	/** never, queue-length or a number of messages. */
	deleteAfter: string;
	ackMode: string;
}
/** A federation link: a local exchange or queue that gets messages from an upstream server. */
export interface BrokerFederationLink {
	upstream: string;
	kind: 'exchange' | 'queue';
	local: string;
	/** The exchange or queue on the upstream. */
	remote: string;
	uri: string;
	/** running, starting, error, … */
	status: string;
	error: string;
}
export interface BrokerUpstream {
	name: string;
	uri: string;
}
/** A shovel to create. `uri` '' means this vhost. */
export interface ShovelSpec {
	name: string;
	source: ShovelEnd;
	destination: ShovelEnd;
	/** 'never', 'queue-length' (what is there now) or a number of messages. */
	deleteAfter: 'never' | 'queue-length' | number;
	ackMode: 'on-confirm' | 'on-publish' | 'no-ack';
}
export const SHOVEL_ACK_MODES = ['on-confirm', 'on-publish', 'no-ack'] as const;

export type MoveTarget = { kind: 'queue'; name: string } | { kind: 'exchange'; name: string; /** '' keeps each message's own routing key. */ routingKey: string };
/** At most this many messages per move by fetch-and-publish (the shovel has no limit). */
export const MOVE_FETCH_MAX = 10_000;

/** What a policy applies to. The per-type values exist since RabbitMQ 3.12. */
export const POLICY_TARGETS = ['queues', 'exchanges', 'all', 'classic_queues', 'quorum_queues', 'streams'] as const;
export type PolicyTarget = (typeof POLICY_TARGETS)[number];

/** A policy: settings for every queue and/or exchange whose name matches `pattern` (a regex). */
export interface BrokerPolicy {
	name: string;
	pattern: string;
	applyTo: PolicyTarget;
	/** Of several matching policies, only the one with the highest priority applies. */
	priority: number;
	definition: Record<string, unknown>;
}

/** Parts of a definitions file that belong to a vhost; a vhost import sends only these. */
export const DEFINITION_KINDS = ['queues', 'exchanges', 'bindings', 'policies', 'parameters'] as const;
export type DefinitionKind = (typeof DEFINITION_KINDS)[number];
/** Largest definitions file read for an import. */
export const DEFINITIONS_MAX_BYTES = 32 * 1024 * 1024;

/** What a definitions file holds, and what of it the target vhost has already (by name). */
export interface DefinitionsSummary {
	/** RabbitMQ version that wrote the file ('' when it does not say). */
	rabbitVersion: string;
	/** Vhosts the items name (a whole-server export); empty for a vhost export. */
	sourceVhosts: string[];
	/** The vhost whose items are imported (one of `sourceVhosts`), '' for a vhost export. */
	source: string;
	kinds: { kind: DefinitionKind; total: number; existing: string[] }[];
	/** Parts a vhost import leaves out (users, vhosts, permissions, …) and how many entries each has. */
	ignored: { key: string; count: number }[];
}

export const PEEK_MAX = 100;
export const PUBLISH_MAX_BYTES = 4 * 1024 * 1024;

export type BrokerRequest =
	| { op: 'overview'; vhost: string }
	| { op: 'policies'; vhost: string }
	| { op: 'setPolicy'; vhost: string; policy: BrokerPolicy }
	| { op: 'deletePolicy'; vhost: string; name: string }
	/** Whether messages can be moved through the shovel plugin (safe), or only by fetch-and-publish. */
	| { op: 'moveSupport'; vhost: string }
	/**
	 * Moves the ready messages of a queue (all, or the first `count`) to a queue or an exchange.
	 * `shovel` hands it to RabbitMQ's shovel plugin, which removes a message only once the target
	 * confirmed it. `fetch` takes messages off the queue and publishes them again; a message that
	 * cannot be published goes back to the source.
	 */
	| { op: 'move'; vhost: string; name: string; target: MoveTarget; count: number | null; method: 'shovel' | 'fetch' }
	| { op: 'connections'; vhost: string }
	| { op: 'closeConnection'; vhost: string; name: string; reason: string }
	/** The channels of the client connection `name`. */
	| { op: 'channels'; vhost: string; name: string }
	| { op: 'shovels'; vhost: string }
	| { op: 'createShovel'; vhost: string; shovel: ShovelSpec }
	| { op: 'restartShovel'; vhost: string; name: string }
	| { op: 'deleteShovel'; vhost: string; name: string }
	| { op: 'queue'; vhost: string; name: string }
	| { op: 'exchange'; vhost: string; name: string }
	/** Fetches and puts back: the messages stay, but are marked redelivered and may change order. */
	| { op: 'peek'; vhost: string; name: string; count: number }
	| { op: 'publish'; vhost: string; exchange: string; routingKey: string; payload: string; properties: Record<string, unknown> }
	| { op: 'purge'; vhost: string; name: string }
	| { op: 'deleteQueue'; vhost: string; name: string }
	| { op: 'deleteExchange'; vhost: string; name: string }
	| { op: 'createQueue'; vhost: string; name: string; type: 'classic' | 'quorum' | 'stream'; durable: boolean; arguments?: QueueArguments }
	| { op: 'createExchange'; vhost: string; name: string; type: string; durable: boolean }
	| { op: 'bind'; vhost: string; source: string; destination: string; destinationType: 'queue' | 'exchange'; routingKey: string }
	| { op: 'unbind'; vhost: string; source: string; destination: string; destinationType: 'queue' | 'exchange'; propertiesKey: string }
	/** Whether the user may export the whole server (administrator tag). */
	| { op: 'definitionsAccess'; vhost: string }
	/**
	 * Definitions as JSON: of the vhost, or of the whole server (`server`; administrators only, holds the
	 * users' password hashes). Main asks where to save them; the renderer gets the file and counts only.
	 */
	| { op: 'exportDefinitions'; vhost: string; server: boolean }
	/** What importing `definitions` into the vhost would add or overwrite; `source` picks a vhost of a whole-server file. */
	| { op: 'previewDefinitions'; vhost: string; definitions: Record<string, unknown>; source?: string }
	/** Adds or overwrites what the file holds; RabbitMQ never deletes anything on an import. */
	| { op: 'importDefinitions'; vhost: string; definitions: Record<string, unknown>; source?: string };

export const BROKER_OPS = [
	'overview',
	'policies',
	'setPolicy',
	'deletePolicy',
	'moveSupport',
	'move',
	'connections',
	'closeConnection',
	'channels',
	'shovels',
	'createShovel',
	'restartShovel',
	'deleteShovel',
	'queue',
	'exchange',
	'peek',
	'publish',
	'purge',
	'deleteQueue',
	'deleteExchange',
	'createQueue',
	'createExchange',
	'bind',
	'unbind',
	'definitionsAccess',
	'exportDefinitions',
	'previewDefinitions',
	'importDefinitions',
] as const satisfies readonly BrokerRequest['op'][];
/** Changes the broker; refused on read-only connections. Peeking puts the messages back, so it counts as reading. */
export const BROKER_WRITES: readonly BrokerRequest['op'][] = [
	'setPolicy',
	'deletePolicy',
	'createShovel',
	'restartShovel',
	'deleteShovel',
	'move',
	'closeConnection',
	'publish',
	'purge',
	'deleteQueue',
	'deleteExchange',
	'createQueue',
	'createExchange',
	'bind',
	'unbind',
	'importDefinitions',
];

export type BrokerResponse =
	| {
			op: 'overview';
			queues: BrokerQueueRow[];
			exchanges: BrokerExchangeRow[];
			connections: number;
			nodes: BrokerNodeRow[];
			version: string;
			policies: number;
			limits: BrokerVhostLimits;
			/** Shovels plus federation links; null when neither plugin answers. */ links: number | null;
	  }
	/** `operator`: the operator policies (set by admins, merged with the normal ones), null when the user may not see them. */
	| { op: 'policies'; policies: BrokerPolicy[]; operator: BrokerPolicy[] | null }
	| { op: 'connections'; connections: BrokerConnectionRow[] }
	| { op: 'channels'; channels: BrokerChannelRow[] }
	/** Each part is null when its plugin is not enabled (or the user may not see it). */
	| { op: 'shovels'; shovels: BrokerShovelRow[] | null; federation: { links: BrokerFederationLink[]; upstreams: BrokerUpstream[] } | null }
	| { op: 'moveSupport'; shovel: boolean }
	/** `pending`: the shovel was still busy when the call stopped waiting; it carries on by itself. */
	| { op: 'move'; moved: number; pending: boolean }
	| { op: 'queue'; queue: BrokerQueue }
	| { op: 'exchange'; exchange: BrokerExchange }
	| { op: 'peek'; messages: BrokerMessage[] }
	| { op: 'publish'; routed: boolean }
	| { op: 'definitionsAccess'; admin: boolean }
	/** From the driver to main only: the definitions to save (never sent on to the renderer). */
	| { op: 'definitions'; definitions: Record<string, unknown> }
	/** `file`: where they were saved, null when the save dialog was cancelled. */
	| { op: 'exportDefinitions'; file: string | null; counts: Partial<Record<DefinitionKind | 'users', number>> }
	| { op: 'previewDefinitions'; summary: DefinitionsSummary }
	| { op: 'importDefinitions'; counts: Partial<Record<DefinitionKind, number>> }
	| { op: 'done' };
