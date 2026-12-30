<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Eraser, Eye, History, Loader2, RotateCcw, Send, Undo2, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { CQ_POSITIONS, CQ_RESUBMIT_MAX, cqNode, type CloudQueueService, type CqEntityDetail, type CqEntityRow, type CqMessage, type CqNode, type CqPeekEffect, type CqPosition } from '../../../shared/cloudQueue';
	import { formatBytes, formatCount, formatDateTime } from '../../format';
	import { useConfirm } from '../../composables/useConfirm';
	import { isProtected } from '../../composables/useEnvironments';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiCodeView from '../ui/UiCodeView.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import CloudQueueSendForm from './CloudQueueSendForm.vue';
	import ValueDecoder from '../data/ValueDecoder.vue';
	import { decodable } from '../data/valueFormats';
	import { bodyView, countText, summaryOf } from './cloudQueueFormat';

	/**
	 * The queue, topic or subscription picked in the cloud queue dashboard: its counts, a look at the
	 * next messages (each service's own way, said plainly), the dead letters, sending, its relations
	 * and settings. Reloads with the dashboard (`tick`).
	 */
	const props = defineProps<{ connection: Connection; service: CloudQueueService; table: string; tick: number; entities: CqEntityRow[] }>();
	const emit = defineEmits<{ changed: []; close: []; open: [node: CqNode] }>();
	const { t, te } = useI18n();
	const { confirm } = useConfirm();
	const writable = computed(() => !props.connection.readOnly);
	const node = computed(() => cqNode(props.table));

	const entity = ref<CqEntityDetail | null>(null);
	const error = ref<string>('');
	let loading = false;
	async function load(): Promise<void> {
		if (loading) return;
		loading = true;
		const table = props.table;
		try {
			const result = await window.api.connections.cloudQueue(props.connection.id, { op: 'entity', table });
			if (result.op === 'entity' && table === props.table) entity.value = result.entity;
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading = false;
		}
	}
	watch(() => props.tick, load);
	watch(
		() => [props.connection.id, props.table],
		() => {
			entity.value = null;
			messages.value = null;
			prefill.value = null;
			sendOpen.value = false;
			source.value = 'active';
			void load();
		},
	);

	/** Whether a related entity is listed (then its name opens it). */
	const known = (kind: CqNode['kind'], name: string, topic?: string): boolean => props.entities.some(e => e.kind === kind && e.name === name && (topic === undefined || e.topic === topic));
	const kindLabel = computed(() => (node.value ? t(`cloudQueue.kind.${node.value.kind}`) : ''));

	/** The numbers under the name, by what the service counts. */
	const counts = computed(() => {
		const e = entity.value;
		if (!e) return [];
		const out: string[] = [];
		if (e.kind === 'topic') out.push(t('cloudQueue.counts.subscriptions', { n: countText(e.subscriptions) }, e.subscriptions ?? 2));
		if (e.kind === 'stream') {
			if (e.shards !== null && e.shards !== undefined) out.push(t('cloudQueue.counts.shards', { n: countText(e.shards) }, e.shards));
			if (e.consumers) out.push(t('cloudQueue.counts.consumers', { n: countText(e.consumers) }, e.consumers));
		}
		if (e.active !== null) out.push(t(`cloudQueue.counts.active.${props.service}`, { n: countText(e.active) }));
		if (e.inFlight !== null) out.push(t('cloudQueue.counts.inFlight', { n: countText(e.inFlight) }));
		if (e.scheduled !== null && (e.scheduled || props.service !== 'sqs')) out.push(t(`cloudQueue.counts.scheduled.${props.service}`, { n: countText(e.scheduled) }));
		if (e.deadLetter !== null) out.push(t('cloudQueue.counts.deadLetter', { n: countText(e.deadLetter) }));
		return out;
	});

	/** Asks first; on protected environments the name must be typed. */
	function ask(title: string, message: string, confirmLabel: string, destructive: boolean = true): Promise<boolean> {
		const name = entity.value?.name ?? '';
		return confirm({ title, message, confirmLabel, cancelLabel: t('cloudQueue.cancel'), destructive, ...(isProtected(props.connection) ? { typeToConfirm: name, typeLabel: t('cloudQueue.typeName', { name }) } : {}) });
	}
	async function act(run: () => Promise<unknown>, done: string): Promise<boolean> {
		try {
			await run();
			showToast(done, 'success', 3000);
			return true;
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
			return false;
		}
	}
	const request = window.api.connections.cloudQueue;

	// ---- messages ----
	/** Service Bus: the entity itself or its dead-letter sub-queue. */
	const source = ref<'active' | 'deadLetter'>('active');
	const sources = computed(() => {
		const e = entity.value;
		if (!e) return [];
		return [
			...(e.can.peek ? [{ value: 'active' as const, label: t('cloudQueue.peek.active', { n: countText(e.active) }) }] : []),
			...(e.can.peekDeadLetter ? [{ value: 'deadLetter' as const, label: t('cloudQueue.peek.deadLetter', { n: countText(e.deadLetter) }) }] : []),
		];
	});
	watch(sources, list => {
		if (list.length && !list.some(s => s.value === source.value)) source.value = list[0]!.value;
	});
	const canPeek = computed(() => !!entity.value && (source.value === 'deadLetter' ? entity.value.can.peekDeadLetter : entity.value.can.peek));
	const peekCount = ref<string>('10');
	const peekOptions = ['10', '25', '50', '100'].map(v => ({ value: v, label: t('cloudQueue.peek.count', { n: v }) }));
	/** Pub/Sub: acknowledge what was pulled (removes it); off by default and on every new pick. */
	const ack = ref<boolean>(false);
	watch(
		() => props.table,
		() => (ack.value = false),
	);
	const messages = ref<CqMessage[] | null>(null);
	const effect = ref<CqPeekEffect | null>(null);
	const peeking = ref<boolean>(false);
	const openMessage = ref<number | null>(null);
	/** What looking does, said before the first look. */
	const peekNote = computed(() => {
		const e = entity.value;
		if (!e) return '';
		if (props.service === 'sqs') return e.maxReceiveCount !== null && e.deadLetterTarget ? t('cloudQueue.peek.noteSqsRedrive', { n: e.maxReceiveCount, dlq: e.deadLetterTarget }) : t('cloudQueue.peek.noteSqs');
		if (props.service === 'kinesis') return position.value === 'LATEST' ? `${t('cloudQueue.peek.noteKinesis')} ${t('cloudQueue.peek.noteLatest')}` : t('cloudQueue.peek.noteKinesis');
		if (props.service === 'pubsub') return e.maxDeliveries !== null && e.deadLetterTarget ? t('cloudQueue.peek.notePubsubDeadLetter', { n: e.maxDeliveries, topic: e.deadLetterTarget }) : t('cloudQueue.peek.notePubsub');
		return t('cloudQueue.peek.noteServicebus');
	});
	async function peek(): Promise<void> {
		const e = entity.value;
		if (!e) return;
		const acknowledge = props.service === 'pubsub' && ack.value && writable.value;
		if (acknowledge && !(await ask(t('cloudQueue.peek.ackTitle', { name: e.name }), t('cloudQueue.peek.ackMessage', { n: peekCount.value }), t('cloudQueue.peek.ackConfirm')))) return;
		peeking.value = true;
		try {
			const at = new Date(peekAt.value).getTime();
			const stream = props.service === 'kinesis' ? { position: position.value, ...(position.value === 'AT_TIMESTAMP' ? { at } : {}), ...(shard.value ? { shard: shard.value } : {}) } : {};
			const result = await request(props.connection.id, { op: 'peek', table: props.table, count: Number(peekCount.value), deadLetter: source.value === 'deadLetter', ack: acknowledge, ...stream });
			if (result.op === 'peek') {
				messages.value = result.messages;
				effect.value = result.effect;
				openMessage.value = result.messages.length ? 0 : null;
				if (result.effect === 'acked') emit('changed');
			}
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			peeking.value = false;
		}
	}
	// Kinesis: where reading starts, and from which shard.
	const position = ref<CqPosition>('TRIM_HORIZON');
	const positionOptions = computed(() => CQ_POSITIONS.map(p => ({ value: p, label: t(`cloudQueue.peek.positions.${p}`) })));
	const peekAt = ref<string>('');
	const shard = ref<string>('');
	const shardOptions = computed(() => [{ value: '', label: t('cloudQueue.peek.allShards') }, ...(entity.value?.shardList ?? []).map(s => ({ value: s.id, label: `${s.id}${s.open ? '' : ` · ${t('cloudQueue.shards.closed')}`}` }))]);
	watch(
		() => props.table,
		() => {
			position.value = 'TRIM_HORIZON';
			shard.value = '';
		},
	);
	const peekReady = computed(() => canPeek.value && (props.service !== 'kinesis' || position.value !== 'AT_TIMESTAMP' || Number.isFinite(new Date(peekAt.value).getTime())));
	function readShard(id: string): void {
		shard.value = id;
		void peek();
	}
	/** A body as a cell for the value decoder: binary as `\x` + hex, text as it is. */
	function cellOf(m: CqMessage): string {
		if (m.encoding === 'string') return m.body;
		const bytes = Uint8Array.from(atob(m.body), c => c.charCodeAt(0));
		return `\\x${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
	}
	const entries = (record: Record<string, string>): [string, string][] => Object.entries(record);
	const systemLabel = (k: string): string => (te(`cloudQueue.system.${k}`) ? t(`cloudQueue.system.${k}`) : k);

	// ---- sending ----
	const sendOpen = ref<boolean>(false);
	const prefill = ref<{ body: string; attributes: Record<string, string> } | null>(null);
	function resend(m: CqMessage): void {
		prefill.value = { body: m.body, attributes: { ...m.attributes } };
		sendOpen.value = true;
	}
	const canResend = computed(() => writable.value && !!entity.value?.can.send);
	function sent(): void {
		void load();
		emit('changed');
	}

	// ---- changes ----
	async function purge(deadLetter: boolean): Promise<void> {
		const e = entity.value;
		if (!e) return;
		const n = deadLetter ? e.deadLetter : e.active;
		const message = deadLetter ? t('cloudQueue.purge.messageDeadLetter', { n: countText(n) }) : t(`cloudQueue.purge.message.${props.service}`, { n: countText(n) });
		if (!(await ask(t(deadLetter ? 'cloudQueue.purge.titleDeadLetter' : 'cloudQueue.purge.title', { name: e.name }), message, t('cloudQueue.purge.confirm')))) return;
		try {
			const result = await request(props.connection.id, { op: 'purge', table: props.table, deadLetter });
			const removed = result.op === 'purge' ? result.removed : null;
			showToast(removed === null ? t('cloudQueue.purge.done') : t('cloudQueue.purge.removed', { n: formatCount(removed) }, removed), 'success', 3000);
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
			return;
		}
		messages.value = null;
		await load();
		emit('changed');
	}

	// SQS: the messages of this dead-letter queue back to where they came from.
	const rate = ref<string>('');
	const rateValid = computed(() => rate.value === '' || (/^\d+$/.test(rate.value) && Number(rate.value) >= 1 && Number(rate.value) <= 500));
	const runningTask = computed(() => entity.value?.moveTasks?.find(x => x.status === 'RUNNING') ?? null);
	async function redrive(): Promise<void> {
		const e = entity.value;
		if (!e || !rateValid.value) return;
		if (!(await ask(t('cloudQueue.redrive.title', { name: e.name }), t('cloudQueue.redrive.message', { n: countText(e.active), sources: e.deadLetterSources.join(', ') }), t('cloudQueue.redrive.confirm'), false))) return;
		if (await act(() => request(props.connection.id, { op: 'redrive', table: props.table, maxPerSecond: rate.value ? Number(rate.value) : null }), t('cloudQueue.redrive.started'))) {
			await load();
			emit('changed');
		}
	}
	async function cancelRedrive(handle: string): Promise<void> {
		if (await act(() => request(props.connection.id, { op: 'cancelRedrive', table: props.table, handle }), t('cloudQueue.redrive.cancelled'))) await load();
	}

	// Service Bus: dead-lettered messages sent again.
	const resubmitCount = computed(() => Math.min(CQ_RESUBMIT_MAX, entity.value?.deadLetter || 100));
	async function resubmit(): Promise<void> {
		const e = entity.value;
		if (!e) return;
		const target = e.kind === 'subscription' ? (e.topic ?? '') : e.name;
		if (
			!(await ask(t('cloudQueue.resubmit.title', { name: e.name }), t(e.kind === 'subscription' ? 'cloudQueue.resubmit.messageTopic' : 'cloudQueue.resubmit.message', { n: resubmitCount.value, target }), t('cloudQueue.resubmit.confirm'), false))
		)
			return;
		try {
			const result = await request(props.connection.id, { op: 'resubmit', table: props.table, count: resubmitCount.value });
			if (result.op === 'resubmit') showToast(t(result.failed ? 'cloudQueue.resubmit.doneFailed' : 'cloudQueue.resubmit.done', { n: result.moved, failed: result.failed }, result.moved), result.failed ? 'error' : 'success', 5000);
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		}
		messages.value = null;
		await load();
		emit('changed');
	}

	// Pub/Sub: a subscription back (or forward) to a point in time.
	const seekAt = ref<string>('');
	async function seek(): Promise<void> {
		const e = entity.value;
		const time = new Date(seekAt.value).getTime();
		if (!e || !Number.isFinite(time)) return;
		if (!(await ask(t('cloudQueue.seek.title', { name: e.name }), t(time > Date.now() ? 'cloudQueue.seek.messageFuture' : 'cloudQueue.seek.message', { time: formatDateTime(new Date(time).toISOString()) }), t('cloudQueue.seek.confirm')))) return;
		if (await act(() => request(props.connection.id, { op: 'seek', table: props.table, time }), t('cloudQueue.seek.done'))) {
			messages.value = null;
			emit('changed');
		}
	}

	// ---- settings ----
	const factLabel = (key: string): string => (key.startsWith('label:') ? t('cloudQueue.facts.label', { name: key.slice(6) }) : te(`cloudQueue.facts.${key}`) ? t(`cloudQueue.facts.${key}`) : key);
	const factValue = (value: string): string => (te(`cloudQueue.values.${value}`) ? t(`cloudQueue.values.${value}`) : value);
	const rawOpen = ref<boolean>(false);
	const rawText = computed(() => (entity.value ? JSON.stringify(entity.value.raw, null, 2) : ''));

	void load();
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<header class="flex shrink-0 items-start gap-2 border-b border-zinc-200 px-4 py-3">
			<div class="min-w-0 flex-1">
				<p class="text-[11px] text-zinc-500"
					>{{ kindLabel }}<template v-if="node?.topic"> · {{ node.topic }}</template></p
				>
				<h2 class="truncate text-[13px] font-semibold text-zinc-900" :title="node?.name">{{ node?.name }}</h2>
				<p v-if="entity" class="mt-1 flex flex-wrap items-center gap-x-3 font-mono text-[11px] text-zinc-500 tabular-nums">
					<span v-for="c in counts" :key="c">{{ c }}</span>
					<span v-for="f in entity.flags" :key="f" class="rounded bg-zinc-100 px-1 font-sans text-zinc-600">{{ t(`cloudQueue.flags.${f}`) }}</span>
				</p>
			</div>
			<button v-if="writable && entity?.can.purge" type="button" class="icon-button" :title="t('cloudQueue.purge.button')" @click="purge(false)"><Eraser class="size-3.5" /></button>
			<button type="button" class="icon-button" :title="t('cloudQueue.close')" @click="emit('close')"><X class="size-3.5" /></button>
		</header>

		<p v-if="error && !entity" class="m-4 rounded-md bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<div v-else-if="!entity" class="grid flex-1 place-items-center text-zinc-400"><Loader2 class="size-4 animate-spin" /></div>

		<div v-else class="min-h-0 flex-1 overflow-y-auto">
			<div class="flex flex-col gap-6 px-4 py-4">
				<!-- The next messages -->
				<section v-if="entity.can.peek || entity.can.peekDeadLetter">
					<div class="flex flex-wrap items-center gap-2">
						<button type="button" class="btn-primary h-8! px-3! text-xs whitespace-nowrap" :disabled="peeking || !peekReady" @click="peek">
							<Loader2 v-if="peeking" class="size-3.5 animate-spin" /><Eye v-else class="size-3.5" />{{
								t(service === 'pubsub' ? (ack && writable ? 'cloudQueue.peek.pullAck' : 'cloudQueue.peek.pull') : service === 'kinesis' ? 'cloudQueue.peek.read' : messages ? 'cloudQueue.peek.again' : 'cloudQueue.peek.button')
							}}
						</button>
						<UiSelect v-model="peekCount" variant="quiet" :options="peekOptions" :label="t('cloudQueue.peek.howMany')" />
						<template v-if="service === 'kinesis'">
							<UiSelect v-model="position" variant="quiet" :options="positionOptions" :label="t('cloudQueue.peek.position')" />
							<UiSelect v-if="(entity.shardList?.length ?? 0) > 1" v-model="shard" variant="quiet" :options="shardOptions" :label="t('cloudQueue.peek.shard')" />
						</template>
						<UiSelect v-if="sources.length > 1" v-model="source" variant="quiet" :options="sources" :label="t('cloudQueue.peek.from')" />
					</div>
					<label v-if="service === 'pubsub' && writable" class="mt-2 flex items-center gap-2 text-xs text-zinc-700"><UiCheckbox v-model="ack" :label="t('cloudQueue.peek.ack')" />{{ t('cloudQueue.peek.ack') }}</label>
					<label v-if="service === 'kinesis' && position === 'AT_TIMESTAMP'" class="mt-2 flex items-center gap-2 text-xs text-zinc-700"
						>{{ t('cloudQueue.peek.at') }}<input v-model="peekAt" type="datetime-local" step="1" class="field-input h-8 w-56 text-xs"
					/></label>
					<p class="hint mt-2">{{ peekNote }}</p>
					<p v-if="entity.noPeekWhy && !entity.can.peek && source === 'deadLetter'" class="hint mt-1">{{ t(`cloudQueue.why.${entity.noPeekWhy}`) }}</p>

					<div v-if="messages" class="mt-3 overflow-hidden rounded-lg border border-zinc-200">
						<p v-if="!messages.length" class="px-4 py-6 text-center text-xs text-zinc-500">{{ t(service === 'kinesis' ? 'cloudQueue.peek.emptyStream' : 'cloudQueue.peek.empty') }}</p>
						<div v-for="(m, i) in messages" :key="m.id + i" class="border-zinc-100 not-first:border-t">
							<button type="button" class="message-row" :aria-expanded="openMessage === i" @click="openMessage = openMessage === i ? null : i">
								<ChevronRight class="size-3.5 shrink-0 text-zinc-400 transition-transform" :class="{ 'rotate-90': openMessage === i }" />
								<span class="min-w-0 flex-1 truncate font-mono text-zinc-600">{{ summaryOf(m) || t('cloudQueue.peek.binary') }}</span>
								<span class="shrink-0 text-zinc-400 tabular-nums">{{ formatBytes(m.bytes) }}</span>
							</button>
							<div v-if="openMessage === i" class="flex flex-col gap-3 border-t border-zinc-100 bg-zinc-50/60 p-3 text-xs" data-selectable>
								<p v-if="bodyView(m).kind === 'binary' && (m.truncated || !decodable(cellOf(m)))" class="text-zinc-500">{{ t('cloudQueue.peek.binaryBody', { size: formatBytes(m.bytes) }) }}</p>
								<UiCodeView v-else-if="bodyView(m).kind !== 'binary'" :text="bodyView(m).text" :language="bodyView(m).kind === 'json' ? 'json' : 'text'" fit :max-height="320" class="rounded-md border border-zinc-200 bg-white" />
								<ValueDecoder v-if="!m.truncated && decodable(cellOf(m))" :value="cellOf(m)" class="bg-white" />
								<p v-if="m.truncated" class="text-zinc-500">{{ t('cloudQueue.peek.truncated', { size: formatBytes(m.bytes) }) }}</p>
								<dl class="facts">
									<dt>{{ t('cloudQueue.system.id') }}</dt>
									<dd :title="m.id">{{ m.id || '—' }}</dd>
									<template v-for="[k, v] in entries(m.system)" :key="'s' + k">
										<dt :title="k">{{ systemLabel(k) }}</dt>
										<dd :title="v">{{ v }}</dd>
									</template>
								</dl>
								<template v-if="Object.keys(m.attributes).length">
									<h4 class="font-medium text-zinc-700">{{ t(service === 'servicebus' ? 'cloudQueue.send.properties' : 'cloudQueue.send.attributes') }}</h4>
									<dl class="facts">
										<template v-for="[k, v] in entries(m.attributes)" :key="'a' + k">
											<dt :title="k">{{ k }}</dt>
											<dd :title="v">{{ v }}</dd>
										</template>
									</dl>
								</template>
								<button v-if="canResend && m.encoding === 'string' && !m.truncated" type="button" class="action self-start" @click="resend(m)"><Send class="size-3.5" />{{ t('cloudQueue.peek.resend') }}</button>
							</div>
						</div>
					</div>
					<p v-if="messages && effect === 'acked'" class="hint mt-2">{{ t('cloudQueue.peek.effectAcked', { n: messages.length }, messages.length) }}</p>
				</section>
				<p v-else-if="entity.noPeekWhy" class="hint">{{ t(`cloudQueue.why.${entity.noPeekWhy}`) }}</p>

				<!-- SQS: this is a dead-letter queue -->
				<section v-if="service === 'sqs' && entity.deadLetterSources.length">
					<h3 class="section-title">{{ t('cloudQueue.redrive.section') }}</h3>
					<p class="hint mb-2">{{ t('cloudQueue.redrive.hint') }}</p>
					<form v-if="writable && entity.can.redrive" class="flex items-center gap-2" @submit.prevent="redrive">
						<input v-model="rate" class="field-input h-8 w-40 font-mono text-xs" inputmode="numeric" :placeholder="t('cloudQueue.redrive.rate')" :title="t('cloudQueue.redrive.rateHint')" />
						<button type="submit" class="action h-8!" :disabled="!rateValid || !!runningTask || entity.active === 0"><Undo2 class="size-3.5" />{{ t('cloudQueue.redrive.button') }}</button>
					</form>
					<p v-if="entity.moveTasks === null" class="hint mt-2">{{ t('cloudQueue.redrive.noTasks') }}</p>
					<ul v-else-if="entity.moveTasks.length" class="mt-2 text-xs">
						<li v-for="(task, i) in entity.moveTasks" :key="task.handle ?? i" class="list-row" :title="task.failure ?? undefined">
							<span class="w-24 shrink-0" :class="task.status === 'FAILED' ? 'text-danger' : task.status === 'RUNNING' ? 'text-zinc-900' : 'text-zinc-500'">{{ t(`cloudQueue.redrive.status.${task.status}`, task.status) }}</span>
							<span class="min-w-0 flex-1 truncate text-zinc-600 tabular-nums">{{
								task.total === null || task.total < task.moved ? t('cloudQueue.redrive.movedOnly', { n: formatCount(task.moved) }) : t('cloudQueue.redrive.moved', { n: formatCount(task.moved), total: formatCount(task.total) })
							}}</span>
							<span v-if="task.started" class="shrink-0 text-zinc-400">{{ formatDateTime(new Date(task.started).toISOString()) }}</span>
							<button v-if="writable && task.status === 'RUNNING' && task.handle" type="button" class="quiet-button" @click="cancelRedrive(task.handle)">{{ t('cloudQueue.redrive.cancel') }}</button>
						</li>
					</ul>
				</section>

				<!-- Service Bus: the dead-letter sub-queue -->
				<section v-if="service === 'servicebus' && entity.kind !== 'topic' && (entity.can.resubmit || entity.can.purgeDeadLetter)">
					<h3 class="section-title">{{ t('cloudQueue.resubmit.section') }}</h3>
					<p class="hint mb-2">{{ t('cloudQueue.resubmit.hint', { n: countText(entity.deadLetter) }) }}</p>
					<div v-if="writable" class="flex flex-wrap gap-2">
						<button v-if="entity.can.resubmit" type="button" class="action h-8!" :disabled="entity.deadLetter === 0" @click="resubmit"><RotateCcw class="size-3.5" />{{ t('cloudQueue.resubmit.button', { n: resubmitCount }) }}</button>
						<button v-if="entity.can.purgeDeadLetter" type="button" class="action h-8!" :disabled="entity.deadLetter === 0" @click="purge(true)"><Eraser class="size-3.5" />{{ t('cloudQueue.purge.buttonDeadLetter') }}</button>
					</div>
				</section>

				<!-- Pub/Sub: seek -->
				<section v-if="entity.can.seek && writable">
					<h3 class="section-title">{{ t('cloudQueue.seek.section') }}</h3>
					<p class="hint mb-2">{{ t(entity.retainAcked ? 'cloudQueue.seek.hintRetained' : 'cloudQueue.seek.hint') }}</p>
					<form class="flex items-center gap-2" @submit.prevent="seek">
						<input v-model="seekAt" type="datetime-local" class="field-input h-8 w-52 text-xs" />
						<button type="submit" class="action h-8!" :disabled="!seekAt"><History class="size-3.5" />{{ t('cloudQueue.seek.button') }}</button>
					</form>
				</section>

				<!-- Kinesis: the shards -->
				<section v-if="entity.shardList?.length">
					<h3 class="section-title">{{ t('cloudQueue.shards.title') }}</h3>
					<ul class="text-xs">
						<li v-for="s in entity.shardList" :key="s.id" class="list-row" :title="s.startSequence">
							<span class="min-w-0 flex-1 truncate font-mono text-zinc-800">{{ s.id }}</span>
							<span class="shrink-0" :class="s.open ? 'text-zinc-600' : 'text-zinc-400'">{{ t(s.open ? 'cloudQueue.shards.open' : 'cloudQueue.shards.closed') }}</span>
							<span class="w-32 shrink-0 truncate font-mono text-[11px] text-zinc-400" :title="s.hashRange">{{ s.hashRange }}</span>
							<span v-if="s.parent" class="w-24 shrink-0 truncate text-zinc-400">{{ t('cloudQueue.shards.parent', { id: s.parent }) }}</span>
							<button type="button" class="quiet-button" :disabled="peeking" :title="t('cloudQueue.shards.read')" @click="readShard(s.id)"><Eye class="size-3.5" /></button>
						</li>
					</ul>
				</section>

				<!-- Sending -->
				<section v-if="entity.can.send && writable">
					<button type="button" class="section-toggle" :aria-expanded="sendOpen" @click="sendOpen = !sendOpen">
						<ChevronRight class="size-3.5 text-zinc-400 transition-transform" :class="{ 'rotate-90': sendOpen }" />{{
							t(entity.kind === 'topic' ? 'cloudQueue.send.sectionTopic' : entity.kind === 'stream' ? 'cloudQueue.send.sectionKinesis' : 'cloudQueue.send.section')
						}}
					</button>
					<CloudQueueSendForm v-if="sendOpen" class="mt-3" :connection="connection" :service="service" :table="table" :entity="entity" :prefill="prefill" @sent="sent" />
				</section>

				<!-- Relations -->
				<section v-if="entity.topic || entity.deadLetterTarget || entity.deadLetterSources.length || entity.subscriptionNames.length || entity.consumerNames?.length">
					<h3 class="section-title">{{ t('cloudQueue.relations.title') }}</h3>
					<dl class="facts text-xs">
						<template v-if="entity.kind === 'subscription' && entity.topic">
							<dt>{{ t('cloudQueue.relations.topic') }}</dt>
							<dd>
								<button v-if="known('topic', entity.topic)" type="button" class="link" @click="emit('open', { kind: 'topic', name: entity.topic })">{{ entity.topic }}</button><template v-else>{{ entity.topic }}</template>
							</dd>
						</template>
						<template v-if="entity.deadLetterTarget">
							<dt>{{ t(`cloudQueue.relations.deadLetterTarget.${service}`) }}</dt>
							<dd>
								<button
									v-if="known(service === 'pubsub' ? 'topic' : 'queue', entity.deadLetterTarget)"
									type="button"
									class="link"
									@click="emit('open', { kind: service === 'pubsub' ? 'topic' : 'queue', name: entity.deadLetterTarget })"
									>{{ entity.deadLetterTarget }}</button><template v-else>{{ entity.deadLetterTarget }}</template>
								<span v-if="entity.maxReceiveCount !== null || entity.maxDeliveries !== null" class="ml-2 text-zinc-500">{{ t('cloudQueue.relations.after', { n: entity.maxReceiveCount ?? entity.maxDeliveries }) }}</span>
							</dd>
						</template>
						<template v-if="entity.deadLetterSources.length">
							<dt>{{ t('cloudQueue.relations.deadLetterFor') }}</dt>
							<dd class="flex flex-wrap gap-x-2">
								<button v-for="s in entity.deadLetterSources" :key="s" type="button" class="link" @click="emit('open', { kind: 'queue', name: s })">{{ s }}</button>
							</dd>
						</template>
						<template v-if="entity.consumerNames?.length">
							<dt>{{ t('cloudQueue.relations.consumers') }}</dt>
							<dd class="whitespace-normal!">{{ entity.consumerNames.join(', ') }}</dd>
						</template>
						<template v-if="entity.subscriptionNames.length">
							<dt>{{ t('cloudQueue.relations.subscriptions') }}</dt>
							<dd class="flex flex-wrap gap-x-2 whitespace-normal!">
								<button v-for="s in entity.subscriptionNames" :key="s" type="button" class="link" @click="emit('open', { kind: 'subscription', name: s, topic: entity.name })">{{ s }}</button>
							</dd>
						</template>
					</dl>
				</section>

				<!-- How it is set up -->
				<section>
					<h3 class="section-title">{{ t('cloudQueue.facts.title') }}</h3>
					<dl class="facts text-xs" data-selectable>
						<template v-for="f in entity.facts" :key="f.key">
							<dt :title="factLabel(f.key)">{{ factLabel(f.key) }}</dt>
							<dd :title="f.value">{{ factValue(f.value) }}</dd>
						</template>
					</dl>
					<button type="button" class="section-toggle mt-3" :aria-expanded="rawOpen" @click="rawOpen = !rawOpen">
						<ChevronRight class="size-3.5 text-zinc-400 transition-transform" :class="{ 'rotate-90': rawOpen }" />{{ t('cloudQueue.facts.raw') }}
					</button>
					<UiCodeView v-if="rawOpen" :text="rawText" language="json" fit :max-height="420" class="mt-2 rounded-md border border-zinc-200" />
				</section>
			</div>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.icon-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:pointer-events-none disabled:opacity-40;
	}
	.action {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium whitespace-nowrap text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40;
	}
	.quiet-button {
		@apply inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.section-title {
		@apply mb-2 text-xs font-medium text-zinc-900;
	}
	.section-toggle {
		@apply flex items-center gap-1 text-xs font-medium text-zinc-900;
	}
	.hint {
		@apply text-xs text-zinc-500;
	}
	.message-row {
		@apply flex h-8 w-full items-center gap-2 px-3 text-left text-xs transition-colors hover:bg-zinc-50;
	}
	.list-row {
		@apply flex h-8 items-center gap-3 border-b border-zinc-100 last:border-b-0;
	}
	.link {
		@apply text-zinc-800 underline decoration-zinc-300 underline-offset-2 hover:decoration-zinc-600;
	}
	.facts {
		@apply grid grid-cols-[minmax(6rem,9rem)_1fr] gap-x-4 gap-y-1.5;
	}
	.facts dt {
		@apply truncate text-zinc-500;
	}
	.facts dd {
		@apply min-w-0 truncate font-mono text-zinc-800;
	}
</style>
