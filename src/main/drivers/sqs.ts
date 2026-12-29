import {
	CancelMessageMoveTaskCommand,
	GetQueueAttributesCommand,
	GetQueueUrlCommand,
	ListDeadLetterSourceQueuesCommand,
	ListMessageMoveTasksCommand,
	ListQueuesCommand,
	PurgeQueueCommand,
	ReceiveMessageCommand,
	SendMessageCommand,
	SQSClient,
	StartMessageMoveTaskCommand,
	type Message,
	type MessageAttributeValue,
	type QueueAttributeName,
} from '@aws-sdk/client-sqs';
import { fromIni, fromNodeProviderChain } from '@aws-sdk/credential-providers';
import type { Connection, SchemaInfo } from '../../shared/ipc';
import { CQ_PEEK_MAX, CQ_QUEUE_PREFIX, formatSeconds, isCloudQueueWrite, type CloudQueueRequest, type CloudQueueResponse, type CqEntityDetail, type CqEntityRow, type CqFact, type CqMessage, type CqMoveTask } from '../../shared/cloudQueue';
import { bodyOf, eachLimit, emptyRow, isoTime, nodeOf, QUEUE_SESSION_STUBS } from './cloudQueueCommon';
import { CONNECT_TIMEOUT_MS, param, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Amazon SQS (and LocalStack, ElasticMQ) through the AWS SDK. The region is the one schema, its
 * queues the tables (`q:<name>`). SQS has no peek: reading receives with visibility timeout 0, so
 * the messages stay visible for consumers, but each read counts as a receive (and with a redrive
 * policy enough of them move a message to the dead-letter queue). The dashboard says so.
 */

/** Queues listed at most, and described at most (one GetQueueAttributes call each). */
const MAX_QUEUES = 1000;
const MAX_DESCRIBE = 300;
/** Receives tried at most per peek (each returns up to 10, and may return the same ones again). */
const PEEK_ROUNDS = 25;

const nameOfUrl = (url: string): string => decodeURIComponent(url.replace(/\/+$/, '').split('/').pop() ?? url);
const nameOfArn = (arn: string): string => arn.split(':').pop() ?? arn;
const num = (v: string | undefined): number | null => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

interface RedrivePolicy {
	deadLetterTargetArn?: string;
	maxReceiveCount?: number | string;
}
function redriveOf(attributes: Record<string, string>): RedrivePolicy | null {
	if (!attributes.RedrivePolicy) return null;
	try {
		return JSON.parse(attributes.RedrivePolicy) as RedrivePolicy;
	} catch {
		return null;
	}
}

/** A queue's row from its attributes; `sources` are the queues that dead-letter into it. */
function rowOf(name: string, attributes: Record<string, string> | null, sources: string[]): CqEntityRow {
	const row = emptyRow('queue', name);
	row.deadLetterSources = sources;
	if (name.endsWith('.fifo')) row.flags.push('fifo');
	if (sources.length) row.flags.push('dlq');
	if (!attributes) return row;
	row.active = num(attributes.ApproximateNumberOfMessages);
	row.inFlight = num(attributes.ApproximateNumberOfMessagesNotVisible);
	row.scheduled = num(attributes.ApproximateNumberOfMessagesDelayed);
	const target = redriveOf(attributes)?.deadLetterTargetArn;
	row.deadLetterTarget = target ? nameOfArn(target) : null;
	return row;
}

function sqsFacts(a: Record<string, string>): CqFact[] {
	const facts: CqFact[] = [];
	const seconds = (key: string, attr: string): void => {
		const n = num(a[attr]);
		if (n !== null) facts.push({ key, value: formatSeconds(n) });
	};
	facts.push({ key: 'type', value: a.FifoQueue === 'true' ? 'FIFO' : 'Standard' });
	seconds('visibilityTimeout', 'VisibilityTimeout');
	seconds('retention', 'MessageRetentionPeriod');
	seconds('delay', 'DelaySeconds');
	seconds('receiveWait', 'ReceiveMessageWaitTimeSeconds');
	const size = num(a.MaximumMessageSize);
	if (size !== null) facts.push({ key: 'maxSize', value: `${Math.round(size / 1024)} KiB` });
	const redrive = redriveOf(a);
	if (redrive?.deadLetterTargetArn) facts.push({ key: 'deadLetterQueue', value: nameOfArn(redrive.deadLetterTargetArn) });
	if (redrive?.maxReceiveCount !== undefined) facts.push({ key: 'maxReceiveCount', value: String(redrive.maxReceiveCount) });
	if (a.RedriveAllowPolicy) {
		try {
			const allow = JSON.parse(a.RedriveAllowPolicy) as { redrivePermission?: string };
			if (allow.redrivePermission) facts.push({ key: 'redriveAllow', value: allow.redrivePermission });
		} catch {
			// Unreadable: left out.
		}
	}
	if (a.FifoQueue === 'true') {
		facts.push({ key: 'contentDedup', value: a.ContentBasedDeduplication === 'true' ? 'on' : 'off' });
		if (a.DeduplicationScope) facts.push({ key: 'dedupScope', value: a.DeduplicationScope });
		if (a.FifoThroughputLimit) facts.push({ key: 'throughputLimit', value: a.FifoThroughputLimit });
	}
	facts.push({ key: 'encryption', value: a.KmsMasterKeyId ? `KMS (${a.KmsMasterKeyId})` : a.SqsManagedSseEnabled === 'true' ? 'SSE-SQS' : 'off' });
	if (a.CreatedTimestamp) facts.push({ key: 'created', value: isoTime(Number(a.CreatedTimestamp) * 1000) });
	if (a.LastModifiedTimestamp) facts.push({ key: 'modified', value: isoTime(Number(a.LastModifiedTimestamp) * 1000) });
	if (a.QueueArn) facts.push({ key: 'arn', value: a.QueueArn });
	return facts;
}

function messageOf(m: Message): CqMessage {
	const attributes: Record<string, string> = {};
	for (const [k, v] of Object.entries(m.MessageAttributes ?? {})) attributes[k] = v.StringValue ?? (v.BinaryValue ? `0x${Buffer.from(v.BinaryValue).toString('hex')}` : '');
	const system: Record<string, string> = {};
	const sys = m.Attributes ?? {};
	for (const [k, v] of Object.entries(sys)) {
		if (v === undefined) continue;
		// Timestamps are epoch ms in text: shown as times.
		system[k] = /Timestamp$/.test(k) ? isoTime(v) || v : v;
	}
	return { id: m.MessageId ?? '', ...bodyOf(Buffer.from(m.Body ?? '', 'utf8')), attributes, system };
}

/** AWS errors as one line, with the hints that help most. */
function friendly(err: unknown): Error {
	const e = err as { name?: string; message?: string; Code?: string };
	const name = e.name ?? e.Code ?? '';
	if (/NonExistentQueue|QueueDoesNotExist/.test(name)) return new Error('The queue does not exist (any more)');
	if (/PurgeQueueInProgress/.test(name)) return new Error('This queue was purged less than 60 seconds ago. SQS allows one purge per minute');
	if (/CredentialsProviderError|ExpiredToken|InvalidClientTokenId|UnrecognizedClient/.test(name)) return new Error(`AWS login failed: ${e.message ?? name}`);
	return err instanceof Error ? err : new Error(String(err));
}

export const sqsDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = endpoint.host ?? connection.host ?? '';
		const port = endpoint.port ?? connection.port ?? 443;
		const region = connection.database?.trim() || /sqs[.-](?:fips\.)?([a-z0-9-]+)\.amazonaws\.com/.exec(host)?.[1] || 'us-east-1';
		const profile = param(connection, 'profile');
		const aws = !host || /amazonaws\.com$/i.test(host);
		const client = new SQSClient({
			region,
			// AWS endpoints speak HTTPS on 443; LocalStack, ElasticMQ and other ports plain HTTP.
			...(host ? { endpoint: `${port === 443 ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}${port === 443 ? '' : `:${port}`}` } : {}),
			credentials: connection.auth === 'password' ? { accessKeyId: connection.user ?? '', secretAccessKey: endpoint.password ?? '' } : profile ? fromIni({ profile }) : fromNodeProviderChain(),
			requestHandler: { requestTimeout: 30_000, connectionTimeout: CONNECT_TIMEOUT_MS },
			maxAttempts: 2,
		});
		const send = async <T>(work: () => Promise<T>): Promise<T> => {
			try {
				return await work();
			} catch (err) {
				throw friendly(err);
			}
		};

		const urls = new Map<string, string>();
		async function listUrls(): Promise<{ urls: string[]; truncated: boolean }> {
			const all: string[] = [];
			let token: string | undefined;
			do {
				const page = await send(() => client.send(new ListQueuesCommand({ MaxResults: 1000, ...(token ? { NextToken: token } : {}) })));
				all.push(...(page.QueueUrls ?? []));
				token = page.NextToken;
			} while (token && all.length < MAX_QUEUES);
			for (const url of all) urls.set(nameOfUrl(url), url);
			return { urls: all.slice(0, MAX_QUEUES), truncated: !!token || all.length > MAX_QUEUES };
		}
		async function urlOf(name: string): Promise<string> {
			const known = urls.get(name);
			if (known) return known;
			const { QueueUrl } = await send(() => client.send(new GetQueueUrlCommand({ QueueName: name })));
			if (!QueueUrl) throw new Error('The queue does not exist (any more)');
			urls.set(name, QueueUrl);
			return QueueUrl;
		}
		const attributesOf = async (url: string): Promise<Record<string, string>> => (await send(() => client.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ['All' as QueueAttributeName] })))).Attributes ?? {};

		async function overview(): Promise<Extract<CloudQueueResponse, { op: 'overview' }>> {
			const listed = await listUrls();
			const attributes = new Map<string, Record<string, string>>();
			await eachLimit(listed.urls.slice(0, MAX_DESCRIBE), 8, async url => {
				try {
					attributes.set(nameOfUrl(url), await attributesOf(url));
				} catch {
					// Deleted meanwhile, or no permission for this one: listed without counts.
				}
			});
			// Which queues dead-letter into which: from the redrive policies read.
			const sources = new Map<string, string[]>();
			for (const [name, a] of attributes) {
				const target = redriveOf(a)?.deadLetterTargetArn;
				if (target) sources.set(nameOfArn(target), [...(sources.get(nameOfArn(target)) ?? []), name]);
			}
			const entities = listed.urls.map(url => nameOfUrl(url)).map(name => rowOf(name, attributes.get(name) ?? null, sources.get(name) ?? []));
			return { op: 'overview', service: 'sqs', scope: region, entities: entities.sort((a, b) => a.name.localeCompare(b.name)), truncated: listed.truncated || listed.urls.length > MAX_DESCRIBE };
		}

		async function moveTasks(arn: string): Promise<CqMoveTask[] | null> {
			try {
				const result = await client.send(new ListMessageMoveTasksCommand({ SourceArn: arn, MaxResults: 10 }));
				return (result.Results ?? []).map(r => ({
					handle: r.TaskHandle ?? null,
					status: r.Status ?? '',
					moved: Number(r.ApproximateNumberOfMessagesMoved ?? 0),
					total: r.ApproximateNumberOfMessagesToMove ?? null,
					destination: r.DestinationArn ? nameOfArn(r.DestinationArn) : null,
					started: r.StartedTimestamp ?? null,
					failure: r.FailureReason ?? null,
				}));
			} catch {
				// Not offered (older LocalStack), or no permission.
				return null;
			}
		}

		async function entity(name: string): Promise<CqEntityDetail> {
			const url = await urlOf(name);
			const a = await attributesOf(url);
			let sources: string[] = [];
			try {
				const result = await client.send(new ListDeadLetterSourceQueuesCommand({ QueueUrl: url, MaxResults: 1000 }));
				sources = (result.queueUrls ?? []).map(nameOfUrl).sort();
			} catch {
				// Not offered or not allowed: the relation from the redrive policies is all there is.
			}
			const row = rowOf(name, a, sources);
			const redrive = redriveOf(a);
			const max = redrive?.maxReceiveCount !== undefined ? Number(redrive.maxReceiveCount) : null;
			return {
				...row,
				facts: sqsFacts(a),
				raw: Object.fromEntries(Object.entries(a).map(([k, v]) => [k, k === 'RedrivePolicy' || k === 'RedriveAllowPolicy' || k === 'Policy' ? safeJson(v) : v])),
				can: { peek: true, peekDeadLetter: false, send: true, purge: true, purgeDeadLetter: false, redrive: sources.length > 0, resubmit: false, seek: false },
				maxReceiveCount: Number.isFinite(max) ? max : null,
				maxDeliveries: null,
				subscriptionNames: [],
				moveTasks: sources.length && a.QueueArn ? await moveTasks(a.QueueArn) : null,
				retainAcked: false,
			};
		}

		async function peek(name: string, count: number): Promise<CqMessage[]> {
			const url = await urlOf(name);
			const seen = new Map<string, CqMessage>();
			let quiet = 0;
			for (let round = 0; round < PEEK_ROUNDS && seen.size < count && quiet < 2; round++) {
				const result = await send(() =>
					client.send(
						new ReceiveMessageCommand({
							QueueUrl: url,
							MaxNumberOfMessages: Math.min(10, count - seen.size),
							// Visible again right away: other consumers are not held up.
							VisibilityTimeout: 0,
							WaitTimeSeconds: 0,
							MessageAttributeNames: ['All'],
							MessageSystemAttributeNames: ['All'],
						}),
					),
				);
				const before = seen.size;
				for (const m of result.Messages ?? []) if (m.MessageId && !seen.has(m.MessageId)) seen.set(m.MessageId, messageOf(m));
				quiet = seen.size === before ? quiet + 1 : 0;
			}
			return [...seen.values()].slice(0, count);
		}

		async function sendMessage(name: string, request: Extract<CloudQueueRequest, { op: 'send' }>): Promise<string> {
			const url = await urlOf(name);
			const m = request.message;
			const fifo = name.endsWith('.fifo');
			if (fifo && !m.groupId) throw new Error('FIFO queues need a message group ID');
			const attributes: Record<string, MessageAttributeValue> = {};
			for (const { key, value } of m.attributes) attributes[key] = { DataType: 'String', StringValue: value };
			const result = await send(() =>
				client.send(
					new SendMessageCommand({
						QueueUrl: url,
						MessageBody: m.body,
						...(m.attributes.length ? { MessageAttributes: attributes } : {}),
						...(fifo && m.groupId ? { MessageGroupId: m.groupId } : {}),
						...(fifo && m.dedupId ? { MessageDeduplicationId: m.dedupId } : {}),
						...(!fifo && m.delaySeconds ? { DelaySeconds: m.delaySeconds } : {}),
					}),
				),
			);
			return result.MessageId ?? '';
		}

		// Proves the credentials and the endpoint.
		try {
			await client.send(new ListQueuesCommand({ MaxResults: 1 }));
		} catch (err) {
			client.destroy();
			throw friendly(err);
		}

		return {
			...QUEUE_SESSION_STUBS,
			serverVersion: aws ? `Amazon SQS · ${region}` : `SQS (${host}:${port}) · ${region}`,
			ping: async () => void (await send(() => client.send(new ListQueuesCommand({ MaxResults: 1 })))),
			async listSchemas(): Promise<SchemaInfo[]> {
				const o = await overview();
				return [
					{
						name: region,
						tables: o.entities.map(e => ({
							name: CQ_QUEUE_PREFIX + e.name,
							kind: 'table' as const,
							rowEstimate: e.active ?? 0,
							sizeBytes: 0,
							note: [e.flags.includes('fifo') ? 'FIFO' : '', e.flags.includes('dlq') ? 'DLQ' : ''].filter(Boolean).join(' · '),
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
						return { op: 'entity', entity: await entity(nodeOf(request.table, ['queue']).name) };
					case 'peek': {
						if (request.deadLetter || request.ack) throw new Error('SQS reads a dead-letter queue like any other queue');
						const messages = await peek(nodeOf(request.table, ['queue']).name, Math.min(CQ_PEEK_MAX, request.count));
						return { op: 'peek', messages, effect: 'receiveCount' };
					}
					case 'send':
						return { op: 'send', id: await sendMessage(nodeOf(request.table, ['queue']).name, request) };
					case 'purge': {
						if (request.deadLetter) throw new Error('SQS has no dead-letter sub-queues');
						const url = await urlOf(nodeOf(request.table, ['queue']).name);
						await send(() => client.send(new PurgeQueueCommand({ QueueUrl: url })));
						return { op: 'purge', removed: null };
					}
					case 'redrive': {
						const url = await urlOf(nodeOf(request.table, ['queue']).name);
						const arn = (await attributesOf(url)).QueueArn;
						if (!arn) throw new Error('The queue has no ARN');
						// Without a destination SQS moves every message back to the queue it came from.
						const result = await send(() => client.send(new StartMessageMoveTaskCommand({ SourceArn: arn, ...(request.maxPerSecond ? { MaxNumberOfMessagesPerSecond: request.maxPerSecond } : {}) })));
						return { op: 'redrive', handle: result.TaskHandle ?? null };
					}
					case 'cancelRedrive':
						await send(() => client.send(new CancelMessageMoveTaskCommand({ TaskHandle: request.handle })));
						return { op: 'done' };
					default:
						throw new Error('SQS can not do this');
				}
			},
			close: async () => client.destroy(),
		};
	},
};

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}
