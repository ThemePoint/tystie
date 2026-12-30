/**
 * Cloud message queues (Amazon SQS, Google Cloud Pub/Sub, Azure Service Bus, Amazon Kinesis Data
 * Streams): what the queue dashboard asks the main process for, and what comes back. The explorer
 * lists one schema (the region, project or namespace) whose tables are the queues (`q:<name>`),
 * topics (`t:<name>`), subscriptions (`s:<topic>/<subscription>`) and streams (`k:<name>`), so they
 * may share names.
 */

export type CloudQueueService = 'sqs' | 'pubsub' | 'servicebus' | 'kinesis';
export type CqKind = 'queue' | 'topic' | 'subscription' | 'stream';
export interface CqNode {
	kind: CqKind;
	name: string;
	/** A subscription's topic. */
	topic?: string;
}

export const CQ_QUEUE_PREFIX = 'q:';
export const CQ_TOPIC_PREFIX = 't:';
export const CQ_SUBSCRIPTION_PREFIX = 's:';
export const CQ_STREAM_PREFIX = 'k:';

/** What a table of a cloud queue connection stands for; null for anything else. */
export function cqNode(table: string): CqNode | null {
	if (table.startsWith(CQ_QUEUE_PREFIX)) return { kind: 'queue', name: table.slice(CQ_QUEUE_PREFIX.length) };
	if (table.startsWith(CQ_TOPIC_PREFIX)) return { kind: 'topic', name: table.slice(CQ_TOPIC_PREFIX.length) };
	if (table.startsWith(CQ_STREAM_PREFIX)) return { kind: 'stream', name: table.slice(CQ_STREAM_PREFIX.length) };
	if (table.startsWith(CQ_SUBSCRIPTION_PREFIX)) {
		// Subscription names never hold a slash (topic paths in Service Bus may), so the last one splits.
		const rest = table.slice(CQ_SUBSCRIPTION_PREFIX.length);
		const cut = rest.lastIndexOf('/');
		return cut < 0 ? { kind: 'subscription', name: rest } : { kind: 'subscription', name: rest.slice(cut + 1), topic: rest.slice(0, cut) };
	}
	return null;
}
export function cqTable(node: CqNode): string {
	if (node.kind === 'queue') return CQ_QUEUE_PREFIX + node.name;
	if (node.kind === 'topic') return CQ_TOPIC_PREFIX + node.name;
	if (node.kind === 'stream') return CQ_STREAM_PREFIX + node.name;
	return `${CQ_SUBSCRIPTION_PREFIX}${node.topic ?? ''}/${node.name}`;
}

/** Short marks beside a name (i18n: cloudQueue.flags.<flag>). */
export type CqFlag = 'fifo' | 'dlq' | 'sessions' | 'push' | 'export' | 'ordering' | 'filter' | 'exactlyOnce' | 'disabled' | 'partitioned' | 'onDemand' | 'encrypted' | 'notActive';

/** One row of the dashboard. A count is null where the service does not say (Pub/Sub without Cloud Monitoring). */
export interface CqEntityRow {
	kind: CqKind;
	name: string;
	topic?: string;
	flags: CqFlag[];
	/** Waiting to be received: SQS visible, Service Bus active, Pub/Sub undelivered. */
	active: number | null;
	/** Received and not yet deleted (SQS in flight). */
	inFlight: number | null;
	/** Delayed (SQS) or scheduled (Service Bus). */
	scheduled: number | null;
	/** In the dead-letter sub-queue (Service Bus). */
	deadLetter: number | null;
	/** Where dead-lettered messages go: the SQS dead-letter queue, Pub/Sub dead-letter topic or Service Bus forward target. */
	deadLetterTarget: string | null;
	/** SQS: queues whose redrive policy points here (this is their dead-letter queue). */
	deadLetterSources: string[];
	/** Topics: how many subscriptions they have. */
	subscriptions: number | null;
	/** Kinesis streams: open shards, enhanced fan-out consumers, retention in hours, status (ACTIVE, UPDATING, …). */
	shards?: number | null;
	consumers?: number | null;
	retentionHours?: number | null;
	status?: string;
}

/** A Kinesis shard: open (still written to) or closed by a split or merge. */
export interface CqShard {
	id: string;
	open: boolean;
	parent: string | null;
	adjacentParent: string | null;
	/** Hash key range as `start – end` (128-bit numbers, shortened). */
	hashRange: string;
	startSequence: string;
}

/** Where a Kinesis read starts: the oldest record kept, records written from now on, or a point in time. */
export const CQ_POSITIONS = ['TRIM_HORIZON', 'LATEST', 'AT_TIMESTAMP'] as const;
export type CqPosition = (typeof CQ_POSITIONS)[number];

/** A setting in the panel: `key` is an i18n key under cloudQueue.facts, `value` as the service gives it. */
export interface CqFact {
	key: string;
	value: string;
}

/** What can be done with an entity, by what the service offers (not by the connection's read-only flag). */
export interface CqAbilities {
	peek: boolean;
	peekDeadLetter: boolean;
	send: boolean;
	purge: boolean;
	purgeDeadLetter: boolean;
	/** SQS: move the messages of this dead-letter queue back to their source queues (StartMessageMoveTask). */
	redrive: boolean;
	/** Service Bus: send dead-lettered messages again and remove them from the dead-letter queue. */
	resubmit: boolean;
	/** Pub/Sub: seek a subscription to a point in time. */
	seek: boolean;
}

/** An SQS message move task (dead-letter queue back to its source). */
export interface CqMoveTask {
	handle: string | null;
	status: string;
	moved: number;
	total: number | null;
	destination: string | null;
	started: number | null;
	failure: string | null;
}

export interface CqEntityDetail extends CqEntityRow {
	facts: CqFact[];
	/** The settings as the service returns them, for the JSON view. */
	raw: Record<string, unknown>;
	can: CqAbilities;
	/** Why peeking is not offered (i18n key under cloudQueue.why), if it is not. */
	noPeekWhy?: string;
	/** SQS: receives after which a message moves to the dead-letter queue (peeking counts as a receive). */
	maxReceiveCount: number | null;
	/** Pub/Sub: deliveries after which a message moves to the dead-letter topic. Service Bus: max delivery count. */
	maxDeliveries: number | null;
	/** Pub/Sub topics and Service Bus topics: their subscriptions. */
	subscriptionNames: string[];
	/** SQS: move tasks of this dead-letter queue, newest first; null when the service does not answer. */
	moveTasks: CqMoveTask[] | null;
	/** Pub/Sub: acknowledged messages are kept, so seeking back brings them again. */
	retainAcked: boolean;
	/** Kinesis: the stream's shards (open ones first) and its enhanced fan-out consumers. */
	shardList?: CqShard[];
	consumerNames?: string[];
}

/** A message as peeked. `body` is the bytes as UTF-8 when they are text, else base64. */
export interface CqMessage {
	id: string;
	body: string;
	encoding: 'string' | 'base64';
	bytes: number;
	/** Cut at MESSAGE_SHOW_BYTES. */
	truncated: boolean;
	/** The sender's attributes (SQS message attributes, Pub/Sub attributes, Service Bus application properties). */
	attributes: Record<string, string>;
	/** What the service adds: sent time, receive count, sequence number, dead-letter reason, … */
	system: Record<string, string>;
}

/** What reading did to the messages. */
export type CqPeekEffect =
	/** Service Bus peek: nothing. */
	| 'none'
	/** SQS: received with visibility timeout 0, so they stay visible, but their receive count went up. */
	| 'receiveCount'
	/** Pub/Sub: pulled and released at once (deadline 0), so they are delivered again. */
	| 'released'
	/** Pub/Sub: pulled and acknowledged, so they are gone from the subscription. */
	| 'acked'
	/** Kinesis: read with a shard iterator, nothing changes (records stay until retention ends). */
	| 'read';

export interface CqOutgoing {
	body: string;
	attributes: { key: string; value: string }[];
	/** SQS FIFO: message group (required) and deduplication id (unless content-based). */
	groupId?: string;
	dedupId?: string;
	/** SQS standard queues: seconds until the message can be received (0–900). */
	delaySeconds?: number;
	/** Pub/Sub: messages with the same key are delivered in order (when the subscription orders). */
	orderingKey?: string;
	/** Service Bus. */
	contentType?: string;
	subject?: string;
	correlationId?: string;
	sessionId?: string;
	messageId?: string;
	/** Kinesis: picks the shard (required), or an explicit hash key instead. */
	partitionKey?: string;
	explicitHashKey?: string;
}

export const CQ_PEEK_MAX = 100;
export const CQ_RESUBMIT_MAX = 1000;
/** Largest body sent (the services have their own, often lower, limits: SQS 1 MiB, Service Bus standard 256 KiB). */
export const CQ_SEND_MAX_BYTES = 1024 * 1024;
/** Longest body shown per message. */
export const CQ_MESSAGE_SHOW_BYTES = 256 * 1024;

export type CloudQueueRequest =
	| { op: 'overview' }
	| { op: 'entity'; table: string }
	/**
	 * Reads the next messages. SQS has no peek: it receives with visibility timeout 0. Pub/Sub pulls and
	 * releases them again, or acknowledges them when `ack` (removes them; a write). Service Bus peeks.
	 */
	| {
			op: 'peek';
			table: string;
			count: number;
			deadLetter: boolean;
			ack: boolean;
			/** Kinesis: where to start (default TRIM_HORIZON), `at` (epoch ms) for AT_TIMESTAMP, one shard or all. */
			position?: CqPosition;
			at?: number;
			shard?: string;
	  }
	| { op: 'send'; table: string; message: CqOutgoing }
	/** Removes every message (Pub/Sub: seeks to now). `deadLetter`: the dead-letter sub-queue (Service Bus). */
	| { op: 'purge'; table: string; deadLetter: boolean }
	/** SQS: starts moving the messages of this dead-letter queue back to their source queues. */
	| { op: 'redrive'; table: string; maxPerSecond: number | null }
	| { op: 'cancelRedrive'; table: string; handle: string }
	/** Service Bus: sends up to `count` dead-lettered messages again, each removed once it was sent. */
	| { op: 'resubmit'; table: string; count: number }
	/** Pub/Sub: seeks a subscription to a point in time (epoch ms). */
	| { op: 'seek'; table: string; time: number };

export const CLOUD_QUEUE_OPS = ['overview', 'entity', 'peek', 'send', 'purge', 'redrive', 'cancelRedrive', 'resubmit', 'seek'] as const satisfies readonly CloudQueueRequest['op'][];
/** Changes the queues; refused on read-only connections (so is a peek that acknowledges). */
export const CLOUD_QUEUE_WRITES: readonly CloudQueueRequest['op'][] = ['send', 'purge', 'redrive', 'cancelRedrive', 'resubmit', 'seek'];
export const isCloudQueueWrite = (r: CloudQueueRequest): boolean => CLOUD_QUEUE_WRITES.includes(r.op) || (r.op === 'peek' && r.ack);

export type CloudQueueResponse =
	| {
			op: 'overview';
			service: CloudQueueService;
			/** Region, project or namespace. */
			scope: string;
			entities: CqEntityRow[];
			/** More entities exist than were read. */
			truncated: boolean;
			/** Pub/Sub: why there are no counts (i18n key under cloudQueue.why), if there are none. */
			noCountsWhy?: string;
	  }
	| { op: 'entity'; entity: CqEntityDetail }
	| { op: 'peek'; messages: CqMessage[]; effect: CqPeekEffect }
	| { op: 'send'; id: string }
	/** `removed`: how many, null when the service does not say (SQS purges in the background). */
	| { op: 'purge'; removed: number | null }
	| { op: 'redrive'; handle: string | null }
	| { op: 'resubmit'; moved: number; failed: number }
	| { op: 'done' };

/** A duration in seconds as a short text (`30 s`, `4 min`, `14 d`). */
export function formatSeconds(seconds: number): string {
	if (!Number.isFinite(seconds)) return String(seconds);
	if (seconds % 86_400 === 0 && seconds >= 86_400) return `${seconds / 86_400} d`;
	if (seconds % 3600 === 0 && seconds >= 3600) return `${seconds / 3600} h`;
	if (seconds % 60 === 0 && seconds >= 60) return `${seconds / 60} min`;
	return `${seconds} s`;
}
