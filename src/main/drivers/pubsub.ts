import { GoogleAuth } from 'google-auth-library';
import type { Connection, SchemaInfo } from '../../shared/ipc';
import { CQ_PEEK_MAX, CQ_SUBSCRIPTION_PREFIX, CQ_TOPIC_PREFIX, formatSeconds, isCloudQueueWrite, type CloudQueueRequest, type CloudQueueResponse, type CqEntityDetail, type CqEntityRow, type CqFact, type CqMessage } from '../../shared/cloudQueue';
import { bodyOf, emptyRow, nodeOf, QUEUE_SESSION_STUBS } from './cloudQueueCommon';
import { CONNECT_TIMEOUT_MS, type Driver, type DriverSession, type Endpoint } from './types';

/**
 * Google Cloud Pub/Sub through its REST API (the client library would bring gRPC and its protos
 * along; google-auth-library is here already). The project is the one schema, its topics
 * (`t:<topic>`) and subscriptions (`s:<topic>/<subscription>`) the tables.
 *
 * Reading pulls from a subscription and releases the messages right away (ack deadline 0), so they
 * are delivered again; acknowledging them instead is an explicit choice (a write). Counts come from
 * Cloud Monitoring (num_undelivered_messages) when the login may read it; the API itself has none.
 * Without a login the driver talks plain HTTP to the emulator.
 */

const SCOPES = ['https://www.googleapis.com/auth/pubsub', 'https://www.googleapis.com/auth/monitoring.read'];
const DEFAULT_HOST = 'pubsub.googleapis.com';
/** Topics and subscriptions read at most. */
const MAX_ENTITIES = 5000;
/** Counts from Cloud Monitoring are kept this long (the metric itself is sampled once a minute). */
const COUNTS_TTL_MS = 30_000;

interface PsTopic {
	name: string;
	labels?: Record<string, string>;
	messageRetentionDuration?: string;
	kmsKeyName?: string;
	schemaSettings?: { schema?: string; encoding?: string };
	state?: string;
	messageStoragePolicy?: { allowedPersistenceRegions?: string[] };
}
interface PsSubscription {
	name: string;
	topic: string;
	pushConfig?: { pushEndpoint?: string };
	bigqueryConfig?: { table?: string };
	cloudStorageConfig?: { bucket?: string };
	ackDeadlineSeconds?: number;
	retainAckedMessages?: boolean;
	messageRetentionDuration?: string;
	enableMessageOrdering?: boolean;
	expirationPolicy?: { ttl?: string };
	filter?: string;
	deadLetterPolicy?: { deadLetterTopic?: string; maxDeliveryAttempts?: number };
	retryPolicy?: { minimumBackoff?: string; maximumBackoff?: string };
	detached?: boolean;
	enableExactlyOnceDelivery?: boolean;
	state?: string;
	labels?: Record<string, string>;
}
interface PsReceived {
	ackId: string;
	deliveryAttempt?: number;
	message: { data?: string; attributes?: Record<string, string>; messageId?: string; publishTime?: string; orderingKey?: string };
}

/** `projects/p/topics/t` → `t`. */
const lastOf = (name: string): string => name.split('/').pop() ?? name;
/** `604800s` → `7 d`. */
const duration = (d: string | undefined): string | null => {
	const m = /^(\d+(?:\.\d+)?)s$/.exec(d ?? '');
	return m ? formatSeconds(Number(m[1])) : null;
};
/** A subscription that delivers by itself (push, BigQuery, Cloud Storage) can not be pulled from. */
const delivers = (s: PsSubscription): boolean => !!s.pushConfig?.pushEndpoint || !!s.bigqueryConfig?.table || !!s.cloudStorageConfig?.bucket;

function subscriptionRow(s: PsSubscription, counts: Map<string, number> | null): CqEntityRow {
	const row = emptyRow('subscription', lastOf(s.name), lastOf(s.topic));
	if (s.pushConfig?.pushEndpoint) row.flags.push('push');
	if (s.bigqueryConfig?.table || s.cloudStorageConfig?.bucket) row.flags.push('export');
	if (s.enableMessageOrdering) row.flags.push('ordering');
	if (s.filter) row.flags.push('filter');
	if (s.enableExactlyOnceDelivery) row.flags.push('exactlyOnce');
	if (s.detached || (s.state && s.state !== 'ACTIVE' && s.state !== 'STATE_UNSPECIFIED')) row.flags.push('disabled');
	row.deadLetterTarget = s.deadLetterPolicy?.deadLetterTopic ? lastOf(s.deadLetterPolicy.deadLetterTopic) : null;
	row.active = counts ? (counts.get(row.name) ?? 0) : null;
	return row;
}

function subscriptionFacts(s: PsSubscription): CqFact[] {
	const facts: CqFact[] = [{ key: 'topic', value: s.topic }];
	facts.push({ key: 'delivery', value: s.pushConfig?.pushEndpoint ? 'push' : s.bigqueryConfig?.table ? 'BigQuery' : s.cloudStorageConfig?.bucket ? 'Cloud Storage' : 'pull' });
	if (s.pushConfig?.pushEndpoint) facts.push({ key: 'pushEndpoint', value: s.pushConfig.pushEndpoint });
	if (s.bigqueryConfig?.table) facts.push({ key: 'exportTarget', value: s.bigqueryConfig.table });
	if (s.cloudStorageConfig?.bucket) facts.push({ key: 'exportTarget', value: `gs://${s.cloudStorageConfig.bucket}` });
	if (s.ackDeadlineSeconds !== undefined) facts.push({ key: 'ackDeadline', value: formatSeconds(s.ackDeadlineSeconds) });
	if (s.filter) facts.push({ key: 'filter', value: s.filter });
	if (s.deadLetterPolicy?.deadLetterTopic) facts.push({ key: 'deadLetterTopic', value: s.deadLetterPolicy.deadLetterTopic });
	if (s.deadLetterPolicy?.deadLetterTopic) facts.push({ key: 'maxDeliveryAttempts', value: String(s.deadLetterPolicy.maxDeliveryAttempts ?? 5) });
	const retention = duration(s.messageRetentionDuration);
	if (retention) facts.push({ key: 'retention', value: retention });
	facts.push({ key: 'retainAcked', value: s.retainAckedMessages ? 'on' : 'off' });
	facts.push({ key: 'ordering', value: s.enableMessageOrdering ? 'on' : 'off' });
	facts.push({ key: 'exactlyOnce', value: s.enableExactlyOnceDelivery ? 'on' : 'off' });
	if (s.retryPolicy) facts.push({ key: 'retryBackoff', value: `${duration(s.retryPolicy.minimumBackoff) ?? '10 s'} – ${duration(s.retryPolicy.maximumBackoff) ?? '10 min'}` });
	const ttl = duration(s.expirationPolicy?.ttl);
	facts.push({ key: 'expiration', value: s.expirationPolicy && !s.expirationPolicy.ttl ? 'never' : (ttl ?? '31 d') });
	if (s.state) facts.push({ key: 'state', value: s.state });
	if (s.detached) facts.push({ key: 'detached', value: 'yes' });
	for (const [k, v] of Object.entries(s.labels ?? {})) facts.push({ key: `label:${k}`, value: v });
	return facts;
}

function topicFacts(t: PsTopic, subscriptions: number): CqFact[] {
	const facts: CqFact[] = [{ key: 'subscriptions', value: String(subscriptions) }];
	const retention = duration(t.messageRetentionDuration);
	if (retention) facts.push({ key: 'retention', value: retention });
	if (t.schemaSettings?.schema) facts.push({ key: 'schema', value: `${lastOf(t.schemaSettings.schema)}${t.schemaSettings.encoding ? ` (${t.schemaSettings.encoding})` : ''}` });
	if (t.kmsKeyName) facts.push({ key: 'encryption', value: `KMS (${t.kmsKeyName})` });
	if (t.messageStoragePolicy?.allowedPersistenceRegions?.length) facts.push({ key: 'storageRegions', value: t.messageStoragePolicy.allowedPersistenceRegions.join(', ') });
	if (t.state) facts.push({ key: 'state', value: t.state });
	for (const [k, v] of Object.entries(t.labels ?? {})) facts.push({ key: `label:${k}`, value: v });
	return facts;
}

function messageOf(r: PsReceived): CqMessage {
	const m = r.message;
	const system: Record<string, string> = {};
	if (m.publishTime) system.publishTime = m.publishTime;
	if (m.orderingKey) system.orderingKey = m.orderingKey;
	if (r.deliveryAttempt !== undefined) system.deliveryAttempt = String(r.deliveryAttempt);
	return { id: m.messageId ?? '', ...bodyOf(Buffer.from(m.data ?? '', 'base64')), attributes: { ...(m.attributes ?? {}) }, system };
}

/** The key file pasted as the password; never echoed in errors. */
function serviceAccount(text: string | undefined): Record<string, unknown> {
	try {
		const key = JSON.parse(text ?? '') as Record<string, unknown>;
		if (key && typeof key === 'object' && typeof key.client_email === 'string' && typeof key.private_key === 'string') return key;
	} catch {
		// Reported below without the content.
	}
	throw new Error('The service account key must be the JSON key file of a service account (with client_email and private_key)');
}

export const pubsubDriver: Driver = {
	async open(connection: Connection, endpoint: Endpoint): Promise<DriverSession> {
		const host = (endpoint.host ?? connection.host ?? '').trim() || DEFAULT_HOST;
		const port = endpoint.port ?? connection.port ?? 443;
		const emulatorEnv = process.env.PUBSUB_EMULATOR_HOST?.trim();
		const emulator = connection.auth === 'none';
		// Without a login: the emulator at the host, or at PUBSUB_EMULATOR_HOST when the host was left at Google's.
		const root = emulator && host === DEFAULT_HOST && emulatorEnv ? `http://${emulatorEnv}` : `${emulator && port !== 443 ? 'http' : 'https'}://${host.includes(':') ? `[${host}]` : host}${port === 443 ? '' : `:${port}`}`;
		const key = connection.auth === 'password' ? serviceAccount(endpoint.password) : null;
		const auth = emulator ? null : new GoogleAuth({ scopes: SCOPES, ...(key ? { credentials: key } : {}) });
		const project = connection.database?.trim() || (key && typeof key.project_id === 'string' ? key.project_id : '') || (auth ? await auth.getProjectId().catch(() => '') : '');
		if (!project) throw new Error('Enter the Google Cloud project whose topics and subscriptions to show');
		const base = `${root}/v1/projects/${encodeURIComponent(project)}`;

		async function call<T>(url: string, init: { method?: string; body?: unknown; timeout?: number } = {}): Promise<T> {
			const headers = new Headers({ 'Content-Type': 'application/json' });
			if (auth) {
				const client = await auth.getClient();
				new Headers((await client.getRequestHeaders()) as HeadersInit).forEach((v, k) => headers.set(k, v));
			}
			let response: Response;
			try {
				response = await fetch(url, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body), signal: AbortSignal.timeout(init.timeout ?? 30_000) });
			} catch (err) {
				const cause = (err as { cause?: { code?: string } }).cause?.code;
				throw new Error(cause === 'ECONNREFUSED' ? `Nothing answers at ${root}` : `Pub/Sub could not be reached at ${root}: ${(err as Error).message}`);
			}
			if (!response.ok) {
				const body = (await response.json().catch(() => ({}))) as { error?: { message?: string; status?: string } };
				throw new Error(body.error?.message ?? `HTTP ${response.status}`);
			}
			return (await response.json().catch(() => ({}))) as T;
		}
		async function pages<T>(path: string, field: string): Promise<{ items: T[]; truncated: boolean }> {
			const items: T[] = [];
			let token: string | undefined;
			do {
				const page = await call<Record<string, unknown> & { nextPageToken?: string }>(`${base}/${path}?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`);
				items.push(...((page[field] as T[] | undefined) ?? []));
				token = page.nextPageToken || undefined;
			} while (token && items.length < MAX_ENTITIES);
			return { items, truncated: !!token };
		}
		const topicUrl = (topic: string): string => `${base}/topics/${encodeURIComponent(topic)}`;
		const subscriptionUrl = (sub: string): string => `${base}/subscriptions/${encodeURIComponent(sub)}`;

		// ---- counts (Cloud Monitoring) ----
		let counts: { at: number; values: Map<string, number> | null; why?: string } | null = null;
		async function undelivered(): Promise<{ values: Map<string, number> | null; why?: string }> {
			if (emulator) return { values: null, why: 'pubsubEmulator' };
			if (counts && Date.now() - counts.at < COUNTS_TTL_MS) return counts;
			const now = Date.now();
			const query = new URLSearchParams({
				filter: 'metric.type = "pubsub.googleapis.com/subscription/num_undelivered_messages"',
				'interval.startTime': new Date(now - 10 * 60_000).toISOString(),
				'interval.endTime': new Date(now).toISOString(),
			});
			try {
				const values = new Map<string, number>();
				let token: string | undefined;
				do {
					const page = await call<{ timeSeries?: { resource?: { labels?: Record<string, string> }; points?: { value?: { int64Value?: string } }[] }[]; nextPageToken?: string }>(
						`https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(project)}/timeSeries?${query}${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`,
						{ timeout: 15_000 },
					);
					// Points come newest first.
					for (const series of page.timeSeries ?? []) {
						const id = series.resource?.labels?.subscription_id;
						if (id && !values.has(id)) values.set(id, Number(series.points?.[0]?.value?.int64Value ?? 0));
					}
					token = page.nextPageToken || undefined;
				} while (token);
				counts = { at: now, values };
			} catch {
				// No monitoring.viewer role, or the API is off in the project.
				counts = { at: now, values: null, why: 'pubsubMonitoring' };
			}
			return counts;
		}

		async function overview(): Promise<Extract<CloudQueueResponse, { op: 'overview' }>> {
			const [topics, subscriptions, c] = await Promise.all([pages<PsTopic>('topics', 'topics'), pages<PsSubscription>('subscriptions', 'subscriptions'), undelivered()]);
			const perTopic = new Map<string, number>();
			for (const s of subscriptions.items) perTopic.set(lastOf(s.topic), (perTopic.get(lastOf(s.topic)) ?? 0) + 1);
			const deadLetterTopics = new Set(subscriptions.items.map(s => (s.deadLetterPolicy?.deadLetterTopic ? lastOf(s.deadLetterPolicy.deadLetterTopic) : '')).filter(Boolean));
			const entities: CqEntityRow[] = [
				...topics.items.map(t => {
					const row = emptyRow('topic', lastOf(t.name));
					row.subscriptions = perTopic.get(row.name) ?? 0;
					if (deadLetterTopics.has(row.name)) row.flags.push('dlq');
					return row;
				}),
				...subscriptions.items.map(s => subscriptionRow(s, c.values)),
			];
			return { op: 'overview', service: 'pubsub', scope: project, entities: entities.sort((a, b) => a.name.localeCompare(b.name)), truncated: topics.truncated || subscriptions.truncated, ...(c.why ? { noCountsWhy: c.why } : {}) };
		}

		const noAbilities = { peek: false, peekDeadLetter: false, send: false, purge: false, purgeDeadLetter: false, redrive: false, resubmit: false, seek: false };
		async function entity(table: string): Promise<CqEntityDetail> {
			const node = nodeOf(table, ['topic', 'subscription']);
			if (node.kind === 'topic') {
				const [t, subs] = await Promise.all([call<PsTopic>(topicUrl(node.name)), call<{ subscriptions?: string[] }>(`${topicUrl(node.name)}/subscriptions?pageSize=1000`)]);
				const names = (subs.subscriptions ?? []).map(lastOf).sort();
				const row = emptyRow('topic', node.name);
				row.subscriptions = names.length;
				return {
					...row,
					facts: topicFacts(t, names.length),
					raw: t as unknown as Record<string, unknown>,
					can: { ...noAbilities, send: true },
					maxReceiveCount: null,
					maxDeliveries: null,
					subscriptionNames: names,
					moveTasks: null,
					retainAcked: false,
				};
			}
			const [s, c] = await Promise.all([call<PsSubscription>(subscriptionUrl(node.name)), undelivered()]);
			const pullable = !delivers(s) && !s.detached;
			return {
				...subscriptionRow(s, c.values),
				facts: subscriptionFacts(s),
				raw: s as unknown as Record<string, unknown>,
				can: { ...noAbilities, peek: pullable, purge: !s.detached, seek: !s.detached },
				...(pullable ? {} : { noPeekWhy: s.detached ? 'detached' : 'pushSubscription' }),
				maxReceiveCount: null,
				maxDeliveries: s.deadLetterPolicy?.deadLetterTopic ? (s.deadLetterPolicy.maxDeliveryAttempts ?? 5) : null,
				subscriptionNames: [],
				moveTasks: null,
				retainAcked: !!s.retainAckedMessages,
			};
		}

		async function pull(sub: string, count: number, ack: boolean): Promise<CqMessage[]> {
			const seen = new Map<string, { ackId: string; message: CqMessage }>();
			const ackIds: string[] = [];
			try {
				// returnImmediately may answer with fewer than there are: a few rounds, until one brings nothing new.
				for (let round = 0; round < 5 && seen.size < count; round++) {
					const result = await call<{ receivedMessages?: PsReceived[] }>(`${subscriptionUrl(sub)}:pull`, { method: 'POST', body: { maxMessages: count - seen.size, returnImmediately: true } });
					const received = result.receivedMessages ?? [];
					let fresh = 0;
					for (const r of received) {
						ackIds.push(r.ackId);
						const id = r.message.messageId ?? r.ackId;
						if (!seen.has(id)) {
							seen.set(id, { ackId: r.ackId, message: messageOf(r) });
							fresh++;
						}
					}
					if (!fresh) break;
				}
			} finally {
				// Never left leased: released for redelivery, or acknowledged when asked to.
				for (let i = 0; i < ackIds.length; i += 1000) {
					const part = ackIds.slice(i, i + 1000);
					if (ack) await call(`${subscriptionUrl(sub)}:acknowledge`, { method: 'POST', body: { ackIds: part } });
					else await call(`${subscriptionUrl(sub)}:modifyAckDeadline`, { method: 'POST', body: { ackIds: part, ackDeadlineSeconds: 0 } }).catch(() => undefined);
				}
			}
			return [...seen.values()].map(x => x.message);
		}

		const ping = async (): Promise<void> => void (await call(`${base}/topics?pageSize=1`, { timeout: CONNECT_TIMEOUT_MS }));
		await ping();

		return {
			...QUEUE_SESSION_STUBS,
			serverVersion: emulator ? `Pub/Sub emulator (${root.replace(/^https?:\/\//, '')}) · ${project}` : `Google Cloud Pub/Sub · ${project}`,
			ping,
			async listSchemas(): Promise<SchemaInfo[]> {
				const o = await overview();
				return [
					{
						name: project,
						tables: o.entities.map(e => ({
							name: e.kind === 'topic' ? CQ_TOPIC_PREFIX + e.name : `${CQ_SUBSCRIPTION_PREFIX}${e.topic}/${e.name}`,
							kind: 'table' as const,
							rowEstimate: e.active ?? 0,
							sizeBytes: 0,
							note: e.kind === 'subscription' ? (e.topic ?? '') : e.flags.includes('dlq') ? 'DLQ' : '',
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
					case 'peek': {
						if (request.deadLetter) throw new Error('Pub/Sub dead-letters into a topic. Read it through one of its subscriptions');
						const messages = await pull(nodeOf(request.table, ['subscription']).name, Math.min(CQ_PEEK_MAX, request.count), request.ack);
						return { op: 'peek', messages, effect: request.ack ? 'acked' : 'released' };
					}
					case 'send': {
						const m = request.message;
						const result = await call<{ messageIds?: string[] }>(`${topicUrl(nodeOf(request.table, ['topic']).name)}:publish`, {
							method: 'POST',
							body: {
								messages: [
									{
										data: Buffer.from(m.body, 'utf8').toString('base64'),
										...(m.attributes.length ? { attributes: Object.fromEntries(m.attributes.map(a => [a.key, a.value])) } : {}),
										...(m.orderingKey ? { orderingKey: m.orderingKey } : {}),
									},
								],
							},
						});
						return { op: 'send', id: result.messageIds?.[0] ?? '' };
					}
					// Seeking to now acknowledges everything published before: Pub/Sub's purge.
					case 'purge':
					case 'seek': {
						if (request.op === 'purge' && request.deadLetter) throw new Error('Pub/Sub has no dead-letter sub-queues');
						const time = new Date(request.op === 'seek' ? request.time : Date.now()).toISOString();
						await call(`${subscriptionUrl(nodeOf(request.table, ['subscription']).name)}:seek`, { method: 'POST', body: { time } });
						return request.op === 'purge' ? { op: 'purge', removed: null } : { op: 'done' };
					}
					default:
						throw new Error('Pub/Sub can not do this');
				}
			},
			close: async () => undefined,
		};
	},
};
