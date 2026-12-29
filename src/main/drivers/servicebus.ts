import { DefaultAzureCredential } from '@azure/identity';
import {
	ServiceBusAdministrationClient,
	ServiceBusClient,
	type QueueProperties,
	type QueueRuntimeProperties,
	type ServiceBusMessage,
	type ServiceBusReceivedMessage,
	type ServiceBusReceiver,
	type ServiceBusReceiverOptions,
	type SubscriptionProperties,
	type SubscriptionRuntimeProperties,
	type TopicProperties,
	type TopicRuntimeProperties,
} from '@azure/service-bus';
import Long from 'long';
import type { Connection, SchemaInfo } from '../../shared/ipc';
import {
	CQ_PEEK_MAX,
	CQ_QUEUE_PREFIX,
	CQ_RESUBMIT_MAX,
	CQ_SUBSCRIPTION_PREFIX,
	CQ_TOPIC_PREFIX,
	formatSeconds,
	isCloudQueueWrite,
	type CloudQueueRequest,
	type CloudQueueResponse,
	type CqEntityDetail,
	type CqEntityRow,
	type CqFact,
	type CqMessage,
	type CqNode,
} from '../../shared/cloudQueue';
import { bodyOf, eachLimit, emptyRow, nodeOf, QUEUE_SESSION_STUBS } from './cloudQueueCommon';
import { param, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Azure Service Bus through @azure/service-bus: entities and counts from the administration client
 * (ATOM over HTTPS), messages over AMQP. The namespace is the one schema; queues (`q:<name>`), topics
 * (`t:<name>`) and subscriptions (`s:<topic>/<name>`) its tables. Peeking is non-destructive here.
 *
 * Logs in with a connection string (the password) or Entra ID. The emulator's connection string
 * (UseDevelopmentEmulator=true) speaks AMQP without TLS; its administration API sits on port 5300
 * (the `managementPort` parameter when mapped elsewhere), and it reports no message counts.
 */

const MAX_ENTITIES = 1000;
/** Topics whose subscriptions are listed at most (two calls each). */
const MAX_TOPICS = 200;
/** Purge: receives at most this long, and gives up after this many messages. */
const PURGE_MS = 60_000;
const PURGE_MAX = 100_000;
/** Application properties Service Bus sets on dead-lettering; not copied when resubmitting. */
const DEAD_LETTER_PROPERTIES = new Set(['DeadLetterReason', 'DeadLetterErrorDescription']);

/** An ISO 8601 duration (`PT1M`, `P14D`, `P10675199DT2H48M5.4775807S` = never) as a short text. */
export function isoDuration(value: string | undefined): string | null {
	const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value ?? '');
	if (!m) return value || null;
	const days = Number(m[1] ?? 0);
	if (days >= 3_650_000) return 'never';
	return formatSeconds(Math.round(days * 86_400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0)));
}
/** `sb://ns.servicebus.windows.net/orders` (how forwardTo comes back) → `orders`. */
const entityName = (target: string | undefined): string | null => (target ? target.replace(/^sb:\/\/[^/]+\//i, '').replace(/\/+$/, '') || null : null);

/** The fields of a connection string (`Endpoint=sb://…;SharedAccessKeyName=…;…`). */
function connectionStringFields(text: string): Map<string, string> {
	const fields = new Map<string, string>();
	for (const part of text.split(';')) {
		const at = part.indexOf('=');
		if (at > 0) fields.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).trim());
	}
	return fields;
}

type AnyProps = QueueProperties | SubscriptionProperties;
type AnyRuntime = QueueRuntimeProperties | SubscriptionRuntimeProperties;

function rowOf(kind: 'queue' | 'subscription', name: string, props: AnyProps, runtime: AnyRuntime | null, topic?: string): CqEntityRow {
	const row = emptyRow(kind, name, topic);
	if (props.requiresSession) row.flags.push('sessions');
	if ('enablePartitioning' in props && props.enablePartitioning) row.flags.push('partitioned');
	if (props.status && props.status !== 'Active') row.flags.push('disabled');
	row.deadLetterTarget = entityName(props.forwardDeadLetteredMessagesTo);
	if (runtime) {
		row.active = runtime.activeMessageCount;
		row.deadLetter = runtime.deadLetterMessageCount;
		row.scheduled = 'scheduledMessageCount' in runtime ? runtime.scheduledMessageCount : null;
	}
	return row;
}

function entityFacts(props: AnyProps, runtime: AnyRuntime | null): CqFact[] {
	const facts: CqFact[] = [];
	const add = (key: string, value: string | null | undefined): void => void (value !== null && value !== undefined && value !== '' && facts.push({ key, value }));
	const onOff = (v: boolean | undefined): string | null => (v === undefined ? null : v ? 'on' : 'off');
	add('status', props.status);
	add('lockDuration', isoDuration(props.lockDuration));
	add('maxDeliveryCount', String(props.maxDeliveryCount));
	add('ttl', isoDuration(props.defaultMessageTimeToLive));
	add('deadLetterOnExpiration', onOff(props.deadLetteringOnMessageExpiration));
	if ('deadLetteringOnFilterEvaluationExceptions' in props) add('deadLetterOnFilterError', onOff(props.deadLetteringOnFilterEvaluationExceptions));
	add('sessions', onOff(props.requiresSession));
	if ('requiresDuplicateDetection' in props) {
		add('duplicateDetection', props.requiresDuplicateDetection ? `on (${isoDuration(props.duplicateDetectionHistoryTimeWindow)})` : 'off');
		add('partitioned', onOff(props.enablePartitioning));
		add('maxSize', `${props.maxSizeInMegabytes} MB`);
	}
	add('forwardTo', entityName(props.forwardTo));
	add('forwardDeadLetterTo', entityName(props.forwardDeadLetteredMessagesTo));
	add('autoDeleteOnIdle', isoDuration(props.autoDeleteOnIdle));
	if (runtime) {
		add('transfer', String(runtime.transferMessageCount));
		add('transferDeadLetter', String(runtime.transferDeadLetterMessageCount));
		if ('sizeInBytes' in runtime && runtime.sizeInBytes !== undefined) add('sizeBytes', String(runtime.sizeInBytes));
		add('created', runtime.createdAt?.toISOString?.());
		add('modified', runtime.modifiedAt?.toISOString?.());
		add('accessed', runtime.accessedAt?.toISOString?.());
	}
	add('userMetadata', props.userMetadata);
	return facts;
}

function topicFacts(props: TopicProperties, runtime: TopicRuntimeProperties | null): CqFact[] {
	const facts: CqFact[] = [
		{ key: 'status', value: props.status },
		{ key: 'ttl', value: isoDuration(props.defaultMessageTimeToLive) ?? '' },
		{ key: 'duplicateDetection', value: props.requiresDuplicateDetection ? `on (${isoDuration(props.duplicateDetectionHistoryTimeWindow)})` : 'off' },
		{ key: 'partitioned', value: props.enablePartitioning ? 'on' : 'off' },
		{ key: 'ordering', value: props.supportOrdering ? 'on' : 'off' },
		{ key: 'maxSize', value: `${props.maxSizeInMegabytes} MB` },
		{ key: 'autoDeleteOnIdle', value: isoDuration(props.autoDeleteOnIdle) ?? '' },
	];
	if (runtime) {
		if (runtime.sizeInBytes !== undefined) facts.push({ key: 'sizeBytes', value: String(runtime.sizeInBytes) });
		facts.push({ key: 'scheduled', value: String(runtime.scheduledMessageCount) });
		facts.push({ key: 'created', value: runtime.createdAt?.toISOString?.() ?? '' });
	}
	if (props.userMetadata) facts.push({ key: 'userMetadata', value: props.userMetadata });
	return facts.filter(f => f.value);
}

const text = (v: unknown): string => (v === undefined || v === null ? '' : Buffer.isBuffer(v) ? v.toString('hex') : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v));

function messageOf(m: ServiceBusReceivedMessage): CqMessage {
	const raw: unknown = m.body;
	const data = Buffer.isBuffer(raw) ? raw : raw instanceof Uint8Array ? Buffer.from(raw) : Buffer.from(typeof raw === 'string' ? raw : (JSON.stringify(raw) ?? ''), 'utf8');
	const attributes: Record<string, string> = {};
	for (const [k, v] of Object.entries(m.applicationProperties ?? {})) attributes[k] = text(v);
	const system: Record<string, string> = {};
	const put = (k: string, v: unknown): void => {
		const s = text(v);
		if (s) system[k] = s;
	};
	put('sequenceNumber', m.sequenceNumber?.toString());
	put('enqueuedTime', m.enqueuedTimeUtc);
	put('state', m.state);
	put('deliveryCount', m.deliveryCount);
	put('subject', m.subject);
	put('contentType', m.contentType);
	put('correlationId', m.correlationId);
	put('sessionId', m.sessionId);
	put('partitionKey', m.partitionKey);
	put('replyTo', m.replyTo);
	put('to', m.to);
	// Without a time to live the expiry lies thousands of years ahead: left out.
	if (m.expiresAtUtc && m.expiresAtUtc.getUTCFullYear() < 9999) put('expiresAt', m.expiresAtUtc);
	put('scheduledEnqueueTime', m.scheduledEnqueueTimeUtc);
	put('deadLetterReason', m.deadLetterReason);
	put('deadLetterErrorDescription', m.deadLetterErrorDescription);
	put('deadLetterSource', m.deadLetterSource);
	return { id: text(m.messageId), ...bodyOf(data), attributes, system };
}

/** Service Bus errors as one line, with what helps most. */
function friendly(err: unknown): Error {
	const e = err as { code?: string; message?: string; statusCode?: number };
	if (e.code === 'MessagingEntityNotFound' || e.statusCode === 404) return new Error('The queue, topic or subscription does not exist (any more)');
	if (e.code === 'UnauthorizedAccess' || e.statusCode === 401 || e.statusCode === 403)
		return new Error(`Access denied: ${e.message ?? ''}. Listing entities needs Manage rights (connection string with Manage, or the role Azure Service Bus Data Owner)`);
	if (e.code === 'ServiceCommunicationProblem' || /ECONNREFUSED|ENOTFOUND|socket hang up/i.test(e.message ?? '')) return new Error(`Service Bus could not be reached: ${e.message ?? ''}`);
	return err instanceof Error ? err : new Error(String(err));
}

export const servicebusDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		let client: ServiceBusClient;
		let admin: ServiceBusAdministrationClient;
		let namespace: string;
		let emulator = false;
		if (connection.auth === 'password') {
			const cs = (endpoint.password ?? '').trim();
			const fields = connectionStringFields(cs);
			const at = fields.get('endpoint');
			if (!at || !fields.has('sharedaccesskeyname') || !fields.has('sharedaccesskey')) throw new Error('The connection string needs Endpoint, SharedAccessKeyName and SharedAccessKey (copy it from Shared access policies)');
			const url = new URL(at.replace(/^sb:/i, 'http:'));
			namespace = url.hostname;
			emulator = /^true$/i.test(fields.get('usedevelopmentemulator') ?? '');
			client = new ServiceBusClient(cs);
			// The emulator's administration API is HTTP on its own port; the cloud's is HTTPS on the namespace.
			const managementPort = Number(param(connection, 'managementPort') || 5300);
			admin = new ServiceBusAdministrationClient(emulator ? cs.replace(/Endpoint=[^;]*/i, `Endpoint=sb://${url.hostname}:${managementPort}`) : cs);
		} else {
			namespace = (endpoint.host ?? connection.host ?? '').trim();
			if (!namespace) throw new Error('Enter the namespace, e.g. my-namespace.servicebus.windows.net');
			if (!namespace.includes('.')) namespace = `${namespace}.servicebus.windows.net`;
			const tenantId = param(connection, 'tenantId');
			const credential = new DefaultAzureCredential(tenantId ? { tenantId } : {});
			client = new ServiceBusClient(namespace, credential);
			admin = new ServiceBusAdministrationClient(namespace, credential);
		}
		const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
			try {
				return await work();
			} catch (err) {
				throw friendly(err);
			}
		};

		async function collect<T>(pages: AsyncIterable<T>, max: number = MAX_ENTITIES): Promise<T[]> {
			const out: T[] = [];
			for await (const item of pages) {
				out.push(item);
				if (out.length >= max) break;
			}
			return out;
		}
		/** Runtime counts by name; null when the namespace does not report them (the emulator). */
		async function runtimeOf<T extends { name?: string; subscriptionName?: string }>(pages: () => AsyncIterable<T>): Promise<Map<string, T> | null> {
			// The emulator answers some of these with zeros whatever is in there: no counts rather than wrong ones.
			if (emulator) return null;
			try {
				return new Map((await collect(pages())).map(r => [(r.subscriptionName ?? r.name)!, r]));
			} catch {
				return null;
			}
		}

		async function overview(): Promise<Extract<CloudQueueResponse, { op: 'overview' }>> {
			const [queues, topics, queueRuntime, topicRuntime] = await wrap(() =>
				Promise.all([collect(admin.listQueues()), collect(admin.listTopics()), runtimeOf(() => admin.listQueuesRuntimeProperties()), runtimeOf(() => admin.listTopicsRuntimeProperties())]),
			);
			const entities: CqEntityRow[] = queues.map(q => rowOf('queue', q.name, q, queueRuntime?.get(q.name) ?? null));
			let countsMissing = !queueRuntime;
			await eachLimit(topics.slice(0, MAX_TOPICS), 4, async t => {
				const subs = await wrap(() => collect(admin.listSubscriptions(t.name)));
				const runtime = await runtimeOf(() => admin.listSubscriptionsRuntimeProperties(t.name));
				if (!runtime) countsMissing = true;
				const row = emptyRow('topic', t.name);
				row.subscriptions = topicRuntime?.get(t.name)?.subscriptionCount ?? subs.length;
				row.scheduled = topicRuntime?.get(t.name)?.scheduledMessageCount ?? null;
				if (t.status && t.status !== 'Active') row.flags.push('disabled');
				entities.push(row, ...subs.map(s => rowOf('subscription', s.subscriptionName, s, runtime?.get(s.subscriptionName) ?? null, t.name)));
			});
			for (const t of topics.slice(MAX_TOPICS)) entities.push(emptyRow('topic', t.name));
			return {
				op: 'overview',
				service: 'servicebus',
				scope: namespace,
				entities: entities.sort((a, b) => a.name.localeCompare(b.name)),
				truncated: queues.length >= MAX_ENTITIES || topics.length >= MAX_ENTITIES || topics.length > MAX_TOPICS,
				...(countsMissing ? { noCountsWhy: emulator ? 'servicebusEmulator' : 'servicebusCounts' } : {}),
			};
		}

		const noAbilities = { peek: false, peekDeadLetter: false, send: false, purge: false, purgeDeadLetter: false, redrive: false, resubmit: false, seek: false };
		async function entity(table: string): Promise<CqEntityDetail> {
			const node = nodeOf(table, ['queue', 'topic', 'subscription']);
			const base = { maxReceiveCount: null, moveTasks: null, retainAcked: false, subscriptionNames: [] as string[] };
			if (node.kind === 'topic') {
				const [props, runtime, subs] = await wrap(() => Promise.all([admin.getTopic(node.name), emulator ? null : admin.getTopicRuntimeProperties(node.name).catch(() => null), collect(admin.listSubscriptions(node.name))]));
				const row = emptyRow('topic', node.name);
				row.subscriptions = subs.length;
				row.scheduled = runtime?.scheduledMessageCount ?? null;
				return { ...row, ...base, facts: topicFacts(props, runtime), raw: { ...props }, can: { ...noAbilities, send: true }, maxDeliveries: null, subscriptionNames: subs.map(s => s.subscriptionName).sort() };
			}
			const [props, runtime] =
				node.kind === 'queue'
					? await wrap(() => Promise.all([admin.getQueue(node.name), emulator ? null : admin.getQueueRuntimeProperties(node.name).catch(() => null)]))
					: await wrap(() => Promise.all([admin.getSubscription(node.topic ?? '', node.name), emulator ? null : admin.getSubscriptionRuntimeProperties(node.topic ?? '', node.name).catch(() => null)]));
			const sessions = props.requiresSession;
			return {
				...rowOf(node.kind, node.name, props, runtime, node.topic),
				...base,
				facts: entityFacts(props, runtime),
				raw: { ...props },
				// Session entities are read through a session (which locks it): not peeked here. Their dead-letter queue has no sessions.
				can: { ...noAbilities, peek: !sessions, peekDeadLetter: true, send: node.kind === 'queue', purge: !sessions, purgeDeadLetter: true, resubmit: true },
				...(sessions ? { noPeekWhy: 'sessions' } : {}),
				maxDeliveries: props.maxDeliveryCount,
			};
		}

		function receiver(node: CqNode, deadLetter: boolean, mode: 'peekLock' | 'receiveAndDelete' = 'peekLock'): ServiceBusReceiver {
			const options: ServiceBusReceiverOptions = { receiveMode: mode, skipParsingBodyAsJson: true, maxAutoLockRenewalDurationInMs: 0, ...(deadLetter ? { subQueueType: 'deadLetter' as const } : {}) };
			return node.kind === 'subscription' ? client.createReceiver(node.topic ?? '', node.name, options) : client.createReceiver(node.name, options);
		}

		async function peek(node: CqNode, count: number, deadLetter: boolean): Promise<CqMessage[]> {
			const r = receiver(node, deadLetter);
			try {
				const out: CqMessage[] = [];
				// From the start every time: without a sequence number the client goes on after the last
				// message it peeked on this entity (it remembers that per connection, not per receiver).
				let from = Long.ZERO;
				while (out.length < count) {
					const batch = await r.peekMessages(count - out.length, { fromSequenceNumber: from });
					if (!batch.length) break;
					out.push(...batch.map(messageOf));
					const last = batch[batch.length - 1]!.sequenceNumber;
					if (!last) break;
					from = last.add(1);
				}
				return out;
			} finally {
				await r.close().catch(() => undefined);
			}
		}

		async function purge(node: CqNode, deadLetter: boolean): Promise<number> {
			const r = receiver(node, deadLetter, 'receiveAndDelete');
			let removed = 0;
			const until = Date.now() + PURGE_MS;
			try {
				while (Date.now() < until && removed < PURGE_MAX) {
					const batch = await r.receiveMessages(250, { maxWaitTimeInMs: 2000 });
					if (!batch.length) break;
					removed += batch.length;
				}
				return removed;
			} finally {
				await r.close().catch(() => undefined);
			}
		}

		/** Sends dead-lettered messages again (a subscription's to its topic), each completed once sent; one that fails stays. */
		async function resubmit(node: CqNode, count: number): Promise<{ moved: number; failed: number }> {
			const target = node.kind === 'subscription' ? (node.topic ?? '') : node.name;
			const dedup = node.kind === 'queue' ? (await wrap(() => admin.getQueue(node.name))).requiresDuplicateDetection : (await wrap(() => admin.getTopic(target))).requiresDuplicateDetection;
			const r = receiver(node, true);
			const sender = client.createSender(target);
			let moved = 0;
			let failed = 0;
			try {
				while (moved + failed < count) {
					const batch = await r.receiveMessages(Math.min(50, count - moved - failed), { maxWaitTimeInMs: 3000 });
					if (!batch.length) break;
					for (const m of batch) {
						const copy: ServiceBusMessage = {
							body: m.body,
							...(m.contentType ? { contentType: m.contentType } : {}),
							...(m.subject ? { subject: m.subject } : {}),
							...(m.correlationId !== undefined ? { correlationId: m.correlationId } : {}),
							...(m.sessionId ? { sessionId: m.sessionId } : {}),
							...(m.partitionKey ? { partitionKey: m.partitionKey } : {}),
							...(m.replyTo ? { replyTo: m.replyTo } : {}),
							...(m.to ? { to: m.to } : {}),
							// With duplicate detection the same id would be dropped as a duplicate.
							...(!dedup && m.messageId !== undefined ? { messageId: m.messageId } : {}),
							applicationProperties: Object.fromEntries(Object.entries(m.applicationProperties ?? {}).filter(([k]) => !DEAD_LETTER_PROPERTIES.has(k))),
						};
						try {
							await sender.sendMessages(copy);
						} catch {
							failed++;
							await r.abandonMessage(m).catch(() => undefined);
							continue;
						}
						await r.completeMessage(m);
						moved++;
					}
				}
				return { moved, failed };
			} finally {
				await sender.close().catch(() => undefined);
				await r.close().catch(() => undefined);
			}
		}

		async function send(node: CqNode, request: Extract<CloudQueueRequest, { op: 'send' }>): Promise<string> {
			const m = request.message;
			const messageId = m.messageId || crypto.randomUUID();
			const sender = client.createSender(node.name);
			try {
				await sender.sendMessages({
					body: Buffer.from(m.body, 'utf8'),
					messageId,
					...(m.contentType ? { contentType: m.contentType } : {}),
					...(m.subject ? { subject: m.subject } : {}),
					...(m.correlationId ? { correlationId: m.correlationId } : {}),
					...(m.sessionId ? { sessionId: m.sessionId } : {}),
					...(m.attributes.length ? { applicationProperties: Object.fromEntries(m.attributes.map(a => [a.key, a.value])) } : {}),
				});
				return messageId;
			} finally {
				await sender.close().catch(() => undefined);
			}
		}

		const ping = async (): Promise<void> => void (await wrap(() => admin.listQueues().byPage({ maxPageSize: 1 }).next()));
		try {
			await ping();
		} catch (err) {
			await client.close().catch(() => undefined);
			throw err;
		}

		return {
			...QUEUE_SESSION_STUBS,
			serverVersion: emulator ? `Service Bus emulator · ${namespace}` : `Azure Service Bus · ${namespace}`,
			ping,
			async listSchemas(): Promise<SchemaInfo[]> {
				const o = await overview();
				return [
					{
						name: namespace,
						tables: o.entities.map(e => ({
							name: e.kind === 'queue' ? CQ_QUEUE_PREFIX + e.name : e.kind === 'topic' ? CQ_TOPIC_PREFIX + e.name : `${CQ_SUBSCRIPTION_PREFIX}${e.topic}/${e.name}`,
							kind: 'table' as const,
							rowEstimate: e.active ?? 0,
							sizeBytes: 0,
							note: e.kind === 'subscription' ? (e.topic ?? '') : e.deadLetter ? `DLQ ${e.deadLetter}` : '',
						})),
					},
				];
			},
			async cloudQueue(request: CloudQueueRequest): Promise<CloudQueueResponse> {
				if (connection.readOnly && isCloudQueueWrite(request)) throw new Error('This connection is read-only');
				switch (request.op) {
					case 'overview':
						return overview();
					case 'entity':
						return { op: 'entity', entity: await entity(request.table) };
					case 'peek':
						if (request.ack) throw new Error('Service Bus peeks without taking messages');
						return { op: 'peek', messages: await wrap(() => peek(nodeOf(request.table, ['queue', 'subscription']), Math.min(CQ_PEEK_MAX, request.count), request.deadLetter)), effect: 'none' };
					case 'send':
						return { op: 'send', id: await wrap(() => send(nodeOf(request.table, ['queue', 'topic']), request)) };
					case 'purge':
						return { op: 'purge', removed: await wrap(() => purge(nodeOf(request.table, ['queue', 'subscription']), request.deadLetter)) };
					case 'resubmit':
						return { op: 'resubmit', ...(await wrap(() => resubmit(nodeOf(request.table, ['queue', 'subscription']), Math.min(CQ_RESUBMIT_MAX, request.count)))) };
					default:
						throw new Error('Service Bus can not do this');
				}
			},
			close: async () => {
				await client.close().catch(() => undefined);
			},
		};
	},
};
