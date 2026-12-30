import {
	DescribeStreamSummaryCommand,
	GetRecordsCommand,
	GetShardIteratorCommand,
	KinesisClient,
	ListShardsCommand,
	ListStreamConsumersCommand,
	ListStreamsCommand,
	PutRecordCommand,
	type _Record,
	type Shard,
	type ShardIteratorType,
	type StreamDescriptionSummary,
} from '@aws-sdk/client-kinesis';
import { fromIni, fromNodeProviderChain } from '@aws-sdk/credential-providers';
import type { Connection, SchemaInfo } from '../../shared/ipc';
import { CQ_PEEK_MAX, CQ_STREAM_PREFIX, isCloudQueueWrite, type CloudQueueRequest, type CloudQueueResponse, type CqEntityDetail, type CqEntityRow, type CqFact, type CqMessage, type CqPosition, type CqShard } from '../../shared/cloudQueue';
import { bodyOf, eachLimit, emptyRow, nodeOf, QUEUE_SESSION_STUBS } from './cloudQueueCommon';
import { CONNECT_TIMEOUT_MS, param, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Amazon Kinesis Data Streams (and LocalStack, kinesis-mock) through the AWS SDK, in the cloud queue
 * dashboard: the region is the one schema, its streams the tables (`k:<name>`). Reading takes a shard
 * iterator per shard (from the oldest record, from now on, or from a point in time) and changes
 * nothing: records stay until the retention period ends, there is no delete. Writing puts one record
 * with a partition key. Logs in like SQS (AWS profile or access key).
 */

/** Streams listed at most, and described at most (one DescribeStreamSummary call each). */
const MAX_STREAMS = 1000;
const MAX_DESCRIBE = 200;
/** Shards read at most in one look (each needs its own iterator). */
const MAX_SHARDS_READ = 50;
/** GetRecords calls per shard at most: a fresh iterator may return nothing a few times before it reaches records. */
const READ_ROUNDS = 8;
/** LATEST: how long to wait for records written from now on. */
const LATEST_WAIT_MS = 5000;

const num = (v: number | undefined | null): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const iso = (d: Date | undefined): string => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : '');
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** A 128-bit hash key shortened for the panel (`0 – 3402…1455`). */
const shortKey = (key: string | undefined): string => (!key ? '?' : key.length > 12 ? `${key.slice(0, 4)}…${key.slice(-4)}` : key);

function rowOf(name: string, s: StreamDescriptionSummary | null): CqEntityRow {
	const row: CqEntityRow = { ...emptyRow('stream', name), shards: null, consumers: null, retentionHours: null, status: '' };
	if (!s) return row;
	row.shards = num(s.OpenShardCount);
	row.consumers = num(s.ConsumerCount);
	row.retentionHours = num(s.RetentionPeriodHours);
	row.status = s.StreamStatus ?? '';
	if (s.StreamModeDetails?.StreamMode === 'ON_DEMAND') row.flags.push('onDemand');
	if (s.EncryptionType === 'KMS') row.flags.push('encrypted');
	if (s.StreamStatus && s.StreamStatus !== 'ACTIVE') row.flags.push('notActive');
	return row;
}

function factsOf(s: StreamDescriptionSummary): CqFact[] {
	const facts: CqFact[] = [];
	facts.push({ key: 'status', value: s.StreamStatus ?? '' });
	facts.push({ key: 'capacityMode', value: s.StreamModeDetails?.StreamMode === 'ON_DEMAND' ? 'On-demand' : 'Provisioned' });
	if (num(s.OpenShardCount) !== null) facts.push({ key: 'openShards', value: String(s.OpenShardCount) });
	if (num(s.RetentionPeriodHours) !== null) {
		const h = s.RetentionPeriodHours ?? 0;
		facts.push({ key: 'retention', value: h % 24 === 0 ? `${h / 24} d` : `${h} h` });
	}
	facts.push({ key: 'encryption', value: s.EncryptionType === 'KMS' ? `KMS${s.KeyId ? ` (${s.KeyId})` : ''}` : 'off' });
	if (num(s.ConsumerCount) !== null) facts.push({ key: 'consumers', value: String(s.ConsumerCount) });
	const metrics = (s.EnhancedMonitoring ?? []).flatMap(m => m.ShardLevelMetrics ?? []);
	facts.push({ key: 'shardMetrics', value: metrics.length ? (metrics.includes('ALL') ? 'ALL' : metrics.join(', ')) : 'off' });
	if (s.StreamCreationTimestamp) facts.push({ key: 'created', value: iso(s.StreamCreationTimestamp) });
	if (s.StreamARN) facts.push({ key: 'arn', value: s.StreamARN });
	return facts;
}

function shardOf(s: Shard): CqShard {
	return {
		id: s.ShardId ?? '',
		open: !s.SequenceNumberRange?.EndingSequenceNumber,
		parent: s.ParentShardId ?? null,
		adjacentParent: s.AdjacentParentShardId ?? null,
		hashRange: `${shortKey(s.HashKeyRange?.StartingHashKey)} – ${shortKey(s.HashKeyRange?.EndingHashKey)}`,
		startSequence: s.SequenceNumberRange?.StartingSequenceNumber ?? '',
	};
}

function messageOf(r: _Record, shard: string): CqMessage {
	const system: Record<string, string> = { shard };
	if (r.SequenceNumber) system.sequenceNumber = r.SequenceNumber;
	if (r.ApproximateArrivalTimestamp) system.arrived = iso(r.ApproximateArrivalTimestamp);
	if (r.EncryptionType && r.EncryptionType !== 'NONE') system.encryption = r.EncryptionType;
	return { id: r.SequenceNumber ?? '', ...bodyOf(Buffer.from(r.Data ?? new Uint8Array())), attributes: r.PartitionKey ? { partitionKey: r.PartitionKey } : {}, system };
}

/** AWS errors as one line, with the hints that help most. */
function friendly(err: unknown): Error {
	const e = err as { name?: string; message?: string };
	const name = e.name ?? '';
	if (/ResourceNotFound/.test(name)) return new Error('The stream does not exist (any more)');
	if (/ProvisionedThroughputExceeded|LimitExceeded/.test(name)) return new Error('Kinesis throttled the request (read or write limit of the shard). Try again in a moment');
	if (/ExpiredIterator/.test(name)) return new Error('The shard iterator expired. Read again');
	if (/KMS/.test(name)) return new Error(`The stream's KMS key refused the request: ${e.message ?? name}`);
	if (/CredentialsProviderError|ExpiredToken|InvalidClientTokenId|UnrecognizedClient|InvalidSignature/.test(name)) return new Error(`AWS login failed: ${e.message ?? name}`);
	return err instanceof Error ? err : new Error(String(err));
}

export const kinesisDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = endpoint.host ?? connection.host ?? '';
		const port = endpoint.port ?? connection.port ?? 443;
		const region = connection.database?.trim() || /kinesis[.-](?:fips\.)?([a-z0-9-]+)\.amazonaws\.com/.exec(host)?.[1] || 'us-east-1';
		const profile = param(connection, 'profile');
		const aws = !host || /amazonaws\.com$/i.test(host);
		const client = new KinesisClient({
			region,
			// AWS endpoints speak HTTPS on 443; LocalStack, kinesis-mock and other ports plain HTTP.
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

		async function listNames(): Promise<{ names: string[]; truncated: boolean }> {
			const names: string[] = [];
			let token: string | undefined;
			let more = false;
			do {
				const page = await send(() => client.send(new ListStreamsCommand({ Limit: 100, ...(token ? { NextToken: token } : {}), ...(!token && names.length ? { ExclusiveStartStreamName: names[names.length - 1] } : {}) })));
				names.push(...(page.StreamNames ?? page.StreamSummaries?.map(s => s.StreamName ?? '') ?? []).filter(Boolean));
				more = !!page.HasMoreStreams;
				token = page.NextToken;
				// Older servers page by the last name only (no NextToken).
			} while (more && names.length < MAX_STREAMS);
			return { names: [...new Set(names)].slice(0, MAX_STREAMS), truncated: more };
		}
		const summaryOf = async (name: string): Promise<StreamDescriptionSummary> => {
			const s = (await send(() => client.send(new DescribeStreamSummaryCommand({ StreamName: name })))).StreamDescriptionSummary;
			if (!s) throw new Error('The stream does not exist (any more)');
			return s;
		};

		async function overview(): Promise<Extract<CloudQueueResponse, { op: 'overview' }>> {
			const listed = await listNames();
			const summaries = new Map<string, StreamDescriptionSummary>();
			await eachLimit(listed.names.slice(0, MAX_DESCRIBE), 8, async name => {
				try {
					summaries.set(name, await summaryOf(name));
				} catch {
					// Deleted meanwhile, or no permission for this one: listed without its numbers.
				}
			});
			const entities = listed.names.map(name => rowOf(name, summaries.get(name) ?? null)).sort((a, b) => a.name.localeCompare(b.name));
			return { op: 'overview', service: 'kinesis', scope: region, entities, truncated: listed.truncated || listed.names.length > MAX_DESCRIBE };
		}

		async function shardsOf(name: string): Promise<Shard[]> {
			const all: Shard[] = [];
			let token: string | undefined;
			do {
				const page = await send(() => client.send(new ListShardsCommand(token ? { NextToken: token } : { StreamName: name })));
				all.push(...(page.Shards ?? []));
				token = page.NextToken;
			} while (token && all.length < 10_000);
			return all;
		}

		async function consumersOf(arn: string | undefined): Promise<string[]> {
			if (!arn) return [];
			try {
				const result = await client.send(new ListStreamConsumersCommand({ StreamARN: arn, MaxResults: 100 }));
				return (result.Consumers ?? []).map(c => c.ConsumerName ?? '').filter(Boolean);
			} catch {
				// Not offered (emulators) or not allowed.
				return [];
			}
		}

		async function entity(name: string): Promise<CqEntityDetail> {
			const summary = await summaryOf(name);
			const [shards, consumers] = await Promise.all([shardsOf(name).catch(() => [] as Shard[]), consumersOf(summary.StreamARN)]);
			const shardList = shards.map(shardOf).sort((a, b) => Number(b.open) - Number(a.open) || a.id.localeCompare(b.id));
			const row = rowOf(name, summary);
			const facts = factsOf(summary);
			const closed = shardList.filter(s => !s.open).length;
			if (closed) facts.splice(3, 0, { key: 'closedShards', value: String(closed) });
			return {
				...row,
				facts,
				raw: JSON.parse(JSON.stringify(summary)) as Record<string, unknown>,
				can: {
					peek: summary.StreamStatus !== 'CREATING' && summary.StreamStatus !== 'DELETING',
					peekDeadLetter: false,
					send: summary.StreamStatus === 'ACTIVE' || summary.StreamStatus === 'UPDATING',
					purge: false,
					purgeDeadLetter: false,
					redrive: false,
					resubmit: false,
					seek: false,
				},
				...(summary.StreamStatus === 'CREATING' || summary.StreamStatus === 'DELETING' ? { noPeekWhy: 'streamNotReady' } : {}),
				maxReceiveCount: null,
				maxDeliveries: null,
				subscriptionNames: [],
				moveTasks: null,
				retainAcked: false,
				shardList,
				consumerNames: consumers.sort(),
			};
		}

		/** Up to `count` records of one shard from the position. */
		async function readShard(name: string, shardId: string, position: CqPosition, at: number | undefined, count: number): Promise<CqMessage[]> {
			const start = await send(() => client.send(new GetShardIteratorCommand({ StreamName: name, ShardId: shardId, ShardIteratorType: position as ShardIteratorType, ...(position === 'AT_TIMESTAMP' && at ? { Timestamp: new Date(at) } : {}) })));
			let iterator = start.ShardIterator;
			const out: CqMessage[] = [];
			const deadline = Date.now() + LATEST_WAIT_MS;
			for (let round = 0; iterator && out.length < count; round++) {
				const page = await send(() => client.send(new GetRecordsCommand({ ShardIterator: iterator, Limit: Math.min(10_000, count - out.length) })));
				for (const r of page.Records ?? []) out.push(messageOf(r, shardId));
				iterator = page.NextShardIterator;
				// Caught up with the shard: nothing more to read (LATEST waits a moment for new records).
				if (page.MillisBehindLatest === 0 && !(page.Records ?? []).length) {
					if (position !== 'LATEST' || Date.now() > deadline || out.length) break;
					await sleep(1000);
					continue;
				}
				if (round >= READ_ROUNDS && position !== 'LATEST') break;
				if (position === 'LATEST' && Date.now() > deadline) break;
			}
			return out.slice(0, count);
		}

		async function peek(name: string, request: Extract<CloudQueueRequest, { op: 'peek' }>): Promise<CqMessage[]> {
			const count = Math.min(CQ_PEEK_MAX, request.count);
			const position = request.position ?? 'TRIM_HORIZON';
			const shards = (await shardsOf(name)).map(shardOf);
			let picked = request.shard ? shards.filter(s => s.id === request.shard) : shards;
			if (request.shard && !picked.length) throw new Error('The shard does not exist (any more)');
			// From now on: only open shards are written to. From the start: closed shards hold the oldest records.
			if (position === 'LATEST' && !request.shard) picked = picked.filter(s => s.open);
			const all: CqMessage[] = [];
			await eachLimit(picked.slice(0, MAX_SHARDS_READ), 4, async s => {
				all.push(...(await readShard(name, s.id, position, request.at, count)));
			});
			// Across shards in the order they arrived (the sequence number orders within a shard only).
			const time = (m: CqMessage): number => Date.parse(m.system.arrived ?? '') || 0;
			return all.sort((a, b) => time(a) - time(b) || a.id.localeCompare(b.id)).slice(0, count);
		}

		async function put(name: string, request: Extract<CloudQueueRequest, { op: 'send' }>): Promise<string> {
			const m = request.message;
			const key = m.partitionKey?.trim();
			if (!key) throw new Error('Kinesis needs a partition key (it picks the shard)');
			const result = await send(() => client.send(new PutRecordCommand({ StreamName: name, Data: Buffer.from(m.body, 'utf8'), PartitionKey: key, ...(m.explicitHashKey?.trim() ? { ExplicitHashKey: m.explicitHashKey.trim() } : {}) })));
			return [result.ShardId, result.SequenceNumber].filter(Boolean).join(' · ');
		}

		// Proves the credentials and the endpoint.
		try {
			await client.send(new ListStreamsCommand({ Limit: 1 }));
		} catch (err) {
			client.destroy();
			throw friendly(err);
		}

		return {
			...QUEUE_SESSION_STUBS,
			serverVersion: aws ? `Amazon Kinesis Data Streams · ${region}` : `Kinesis (${host}:${port}) · ${region}`,
			ping: async () => void (await send(() => client.send(new ListStreamsCommand({ Limit: 1 })))),
			async listSchemas(): Promise<SchemaInfo[]> {
				const o = await overview();
				return [
					{
						name: region,
						tables: o.entities.map(e => ({
							name: CQ_STREAM_PREFIX + e.name,
							kind: 'table' as const,
							rowEstimate: 0,
							sizeBytes: 0,
							note: [e.shards !== null && e.shards !== undefined ? `${e.shards} ${e.shards === 1 ? 'shard' : 'shards'}` : '', e.flags.includes('onDemand') ? 'on-demand' : '', e.status && e.status !== 'ACTIVE' ? e.status : '']
								.filter(Boolean)
								.join(' · '),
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
						return { op: 'entity', entity: await entity(nodeOf(request.table, ['stream']).name) };
					case 'peek': {
						if (request.deadLetter || request.ack) throw new Error('Kinesis streams have no dead letters and no acknowledgements');
						return { op: 'peek', messages: await peek(nodeOf(request.table, ['stream']).name, request), effect: 'read' };
					}
					case 'send':
						return { op: 'send', id: await put(nodeOf(request.table, ['stream']).name, request) };
					default:
						throw new Error('Kinesis can not do this. Records stay until the retention period ends');
				}
			},
			close: async () => client.destroy(),
		};
	},
};
