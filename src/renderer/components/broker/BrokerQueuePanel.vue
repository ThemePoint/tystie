<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowRightLeft, ChevronRight, Eraser, Eye, Loader2, Plus, Send, Trash2, TriangleAlert, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { BrokerExchangeRow, BrokerMessage, BrokerQueue, BrokerQueueRow } from '../../../shared/broker';
	import { formatBytes, formatCount, formatDateTime } from '../../format';
	import { useConfirm } from '../../composables/useConfirm';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiCodeView from '../ui/UiCodeView.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import MoveDialog from './MoveDialog.vue';
	import PublishDialog from './PublishDialog.vue';
	import RateChart from './RateChart.vue';
	import { bodyOf, HEALTH_DOT, healthOf, summaryOf } from './brokerFormat';

	/**
	 * The queue picked in the dashboard: its state in one line, a look at the next messages (fetched
	 * and put back), throughput, where messages come from, who takes them, and how it is set up.
	 * Reloads whenever the dashboard does (`tick`).
	 */
	const props = defineProps<{ connection: Connection; vhost: string; name: string; tick: number; queues: BrokerQueueRow[]; exchanges: BrokerExchangeRow[] }>();
	const emit = defineEmits<{ changed: []; deleted: []; close: []; policy: [name: string] }>();
	const { t } = useI18n();
	const { confirm } = useConfirm();
	const writable = computed(() => !props.connection.readOnly);

	const queue = ref<BrokerQueue | null>(null);
	const error = ref<string>('');
	let loading = false;
	async function load(): Promise<void> {
		if (loading) return;
		loading = true;
		const name = props.name;
		try {
			const result = await window.api.connections.broker(props.connection.id, { op: 'queue', vhost: props.vhost, name });
			if (result.op === 'queue' && name === props.name) queue.value = result.queue;
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading = false;
		}
	}
	watch(() => props.tick, load);
	watch(
		() => [props.connection.id, props.vhost, props.name],
		() => {
			queue.value = null;
			messages.value = null;
			binding.value = null;
			void load();
		},
	);

	const stream = computed(() => queue.value?.type === 'stream');
	const health = computed(() => (queue.value ? healthOf({ ...queue.value, consumers: queue.value.consumers.length }) : 'idle'));
	const facts = computed(() => {
		const q = queue.value;
		if (!q) return [];
		const yes = (v: boolean): string => t(v ? 'broker.yes' : 'broker.no');
		return [
			[t('broker.facts.type'), q.type],
			[t('broker.facts.node'), q.node],
			[t('broker.facts.durable'), yes(q.durable)],
			[t('broker.facts.autoDelete'), yes(q.autoDelete)],
			[t('broker.facts.exclusive'), yes(q.exclusive)],
			[t('broker.stats.size'), formatBytes(q.bytes)],
			...(q.policy ? [[t('broker.facts.policy'), q.policy]] : []),
			...(q.idleSince ? [[t('broker.facts.idleSince'), formatDateTime(q.idleSince.replace(' ', 'T'))]] : []),
			...Object.entries(q.arguments).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
		];
	});

	// ---- messages ----
	const peekCount = ref<string>('10');
	const peekOptions = ['10', '50', '100'].map(v => ({ value: v, label: t('broker.messages.count', { n: v }) }));
	const messages = ref<BrokerMessage[] | null>(null);
	const peeking = ref<boolean>(false);
	const openMessage = ref<number | null>(null);
	async function peek(): Promise<void> {
		peeking.value = true;
		try {
			const result = await window.api.connections.broker(props.connection.id, { op: 'peek', vhost: props.vhost, name: props.name, count: Number(peekCount.value) });
			if (result.op === 'peek') {
				messages.value = result.messages;
				openMessage.value = result.messages.length ? 0 : null;
			}
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			peeking.value = false;
		}
	}
	const entries = (record: Record<string, unknown>): [string, string][] => Object.entries(record).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]);
	const propsOf = (m: BrokerMessage): [string, string][] => entries(Object.fromEntries(Object.entries(m.properties).filter(([k]) => k !== 'headers')));
	const headersOf = (m: BrokerMessage): [string, string][] => entries((m.properties.headers as Record<string, unknown> | undefined) ?? {});

	const moving = ref<boolean>(false);
	async function moved(): Promise<void> {
		messages.value = null;
		await load();
		emit('changed');
	}
	const publishing = ref<{ body?: string; properties?: Record<string, unknown> } | null>(null);

	// ---- changes ----
	async function act(run: () => Promise<unknown>, done: string): Promise<boolean> {
		try {
			await run();
			showToast(done, 'success', 2500);
			return true;
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
			return false;
		}
	}
	async function purge(): Promise<void> {
		const n = queue.value?.ready ?? 0;
		const ok = await confirm({ title: t('broker.purge.title', { name: props.name }), message: t('broker.purge.message', { n: formatCount(n) }, n), confirmLabel: t('broker.purge.confirm'), cancelLabel: t('broker.cancel'), destructive: true });
		if (!ok) return;
		if (await act(() => window.api.connections.broker(props.connection.id, { op: 'purge', vhost: props.vhost, name: props.name }), t('broker.purge.done'))) {
			messages.value = null;
			await load();
			emit('changed');
		}
	}
	async function removeQueue(): Promise<void> {
		const ok = await confirm({ title: t('broker.deleteQueue.title', { name: props.name }), message: t('broker.deleteQueue.message'), confirmLabel: t('broker.deleteQueue.confirm'), cancelLabel: t('broker.cancel'), destructive: true });
		if (!ok) return;
		if (await act(() => window.api.connections.broker(props.connection.id, { op: 'deleteQueue', vhost: props.vhost, name: props.name }), t('broker.deleteQueue.done'))) emit('deleted');
	}

	// ---- bindings ----
	const sources = computed(() => props.exchanges.map(x => ({ value: x.name, label: x.name })));
	const binding = ref<{ source: string; key: string } | null>(null);
	async function addBinding(): Promise<void> {
		const b = binding.value;
		if (!b?.source) return;
		if (await act(() => window.api.connections.broker(props.connection.id, { op: 'bind', vhost: props.vhost, source: b.source, destination: props.name, destinationType: 'queue', routingKey: b.key }), t('broker.bindings.added'))) {
			binding.value = null;
			await load();
		}
	}
	async function removeBinding(source: string, propertiesKey: string): Promise<void> {
		if (await act(() => window.api.connections.broker(props.connection.id, { op: 'unbind', vhost: props.vhost, source, destination: props.name, destinationType: 'queue', propertiesKey }), t('broker.bindings.removed'))) await load();
	}

	void load();
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<header class="flex shrink-0 items-start gap-2 border-b border-zinc-200 px-4 py-3">
			<div class="min-w-0 flex-1">
				<h2 class="truncate text-[13px] font-semibold text-zinc-900" :title="name">{{ name }}</h2>
				<p v-if="queue" class="mt-1 flex flex-wrap items-center gap-x-3 font-mono text-[11px] text-zinc-500 tabular-nums">
					<span class="flex items-center gap-1.5" :class="queue.state === 'running' ? 'text-zinc-700' : 'text-rose-600'"><span class="size-1.5 rounded-full" :class="HEALTH_DOT[health]" />{{ queue.state }}</span>
					<span>{{ t('broker.dashboard.readyN', { n: formatCount(queue.ready) }) }}</span>
					<span>{{ t('broker.dashboard.unackedN', { n: formatCount(queue.unacked) }) }}</span>
					<span>{{ t('broker.dashboard.consumersN', { n: formatCount(queue.consumers.length) }, queue.consumers.length) }}</span>
				</p>
			</div>
			<template v-if="writable && queue">
				<button type="button" class="icon-button" :disabled="stream || !queue.ready" :title="t('broker.purge.button')" @click="purge"><Eraser class="size-3.5" /></button>
				<button type="button" class="icon-button hover:bg-danger-soft! hover:text-danger!" :title="t('broker.deleteQueue.button')" @click="removeQueue"><Trash2 class="size-3.5" /></button>
			</template>
			<button type="button" class="icon-button" :title="t('broker.dashboard.close')" @click="emit('close')"><X class="size-3.5" /></button>
		</header>

		<p v-if="error && !queue" class="m-4 rounded-md bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<div v-else-if="!queue" class="grid flex-1 place-items-center text-zinc-400"><Loader2 class="size-4 animate-spin" /></div>

		<div v-else class="min-h-0 flex-1 overflow-y-auto">
			<div class="flex flex-col gap-6 px-4 py-4">
				<p v-if="health === 'waiting' || health === 'stopped'" class="flex gap-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">
					<TriangleAlert class="mt-px size-3.5 shrink-0" />{{ t(`broker.dashboard.verdict.${health}`, { n: formatCount(queue.ready), state: queue.state }, queue.ready) }}
				</p>

				<!-- The next messages -->
				<section>
					<p v-if="stream" class="hint">{{ t('broker.messages.stream') }}</p>
					<template v-else>
						<div class="flex flex-wrap items-center gap-2">
							<button type="button" class="btn-primary h-8! px-3! text-xs whitespace-nowrap" :disabled="peeking || !queue.ready" @click="peek">
								<Loader2 v-if="peeking" class="size-3.5 animate-spin" /><Eye v-else class="size-3.5" />{{ t(messages ? 'broker.messages.again' : 'broker.messages.peek') }}
							</button>
							<UiSelect v-model="peekCount" variant="quiet" :options="peekOptions" :label="t('broker.messages.howMany')" />
							<button v-if="writable" type="button" class="action ml-auto h-8!" :disabled="!queue.ready" :title="t('broker.move.hint')" @click="moving = true"><ArrowRightLeft class="size-3.5" />{{ t('broker.move.open') }}</button>
						</div>
						<p class="hint mt-2">{{ t(!queue.ready && !messages ? 'broker.messages.none' : 'broker.messages.hint') }}</p>
					</template>

					<div v-if="messages" class="mt-3 overflow-hidden rounded-lg border border-zinc-200">
						<p v-if="!messages.length" class="px-4 py-6 text-center text-xs text-zinc-500">{{ t('broker.messages.empty') }}</p>
						<div v-for="(m, i) in messages" :key="i" class="border-zinc-100 not-first:border-t">
							<button type="button" class="message-row" :aria-expanded="openMessage === i" @click="openMessage = openMessage === i ? null : i">
								<ChevronRight class="size-3.5 shrink-0 text-zinc-400 transition-transform" :class="{ 'rotate-90': openMessage === i }" />
								<span class="min-w-0 flex-1 truncate font-mono text-zinc-600">{{ summaryOf(m) || t('broker.messages.binary') }}</span>
								<span class="shrink-0 text-zinc-400 tabular-nums">{{ formatBytes(m.bytes) }}</span>
							</button>
							<div v-if="openMessage === i" class="flex flex-col gap-3 border-t border-zinc-100 bg-zinc-50/60 p-3 text-xs" data-selectable>
								<p v-if="bodyOf(m).kind === 'binary'" class="text-zinc-500">{{ t('broker.messages.binaryBody', { size: formatBytes(m.bytes) }) }}</p>
								<UiCodeView v-else :text="bodyOf(m).text" :language="bodyOf(m).kind === 'json' ? 'json' : 'text'" fit :max-height="320" class="rounded-md border border-zinc-200 bg-white" />
								<dl class="facts">
									<dt>{{ t('broker.exchange') }}</dt>
									<dd>{{ m.exchange || t('broker.defaultExchange') }}</dd>
									<dt>{{ t('broker.routingKey') }}</dt>
									<dd>{{ m.routingKey || '—' }}</dd>
									<template v-for="[k, v] in [...propsOf(m), ...headersOf(m)]" :key="k">
										<dt>{{ k }}</dt>
										<dd :title="v">{{ v }}</dd>
									</template>
									<template v-if="m.redelivered">
										<dt>{{ t('broker.messages.redeliveredLabel') }}</dt>
										<dd :title="t('broker.messages.redeliveredHint')">{{ t('broker.yes') }}</dd>
									</template>
								</dl>
								<button v-if="writable && bodyOf(m).kind !== 'binary'" type="button" class="action self-start" @click="publishing = { body: m.payload, properties: m.properties }"
									><Send class="size-3.5" />{{ t('broker.messages.resend') }}</button
								>
							</div>
						</div>
					</div>
				</section>

				<section>
					<h3 class="section-title">{{ t('broker.chart.title') }}</h3>
					<RateChart
						compact
						:series="[
							{ label: t('broker.chart.in'), rate: queue.rates.publish, tone: 'lead' },
							{ label: t('broker.chart.out'), rate: queue.rates.deliver, tone: 'quiet' },
						]"
					/>
				</section>

				<!-- Where messages come from -->
				<section>
					<div class="mb-1 flex items-center">
						<h3 class="section-title mr-auto mb-0!">{{ t('broker.bindings.title') }}</h3>
						<button v-if="writable && !binding" type="button" class="quiet-button" :disabled="!sources.length" @click="binding = { source: sources[0]?.value ?? '', key: '' }"
							><Plus class="size-3.5" />{{ t('broker.bindings.add') }}</button
						>
					</div>
					<ul class="text-xs">
						<li v-for="b in queue.bindings" :key="b.source + b.propertiesKey" class="list-row">
							<span class="min-w-0 flex-1 truncate text-zinc-800">{{ b.source || t('broker.defaultExchange') }}</span>
							<span class="max-w-[50%] truncate font-mono text-zinc-500">{{ b.routingKey || '—' }}</span>
							<button v-if="writable && b.source" type="button" class="row-button" :title="t('broker.bindings.remove')" @click="removeBinding(b.source, b.propertiesKey)"><X class="size-3.5" /></button>
							<span v-else-if="writable" class="w-6" />
						</li>
					</ul>
					<form v-if="binding" class="mt-2 flex flex-col gap-2" @submit.prevent="addBinding">
						<UiSelect v-model="binding.source" variant="field" searchable :options="sources" :label="t('broker.bindings.from')" />
						<div class="flex gap-2">
							<input v-model="binding.key" class="field-input h-8 font-mono text-xs" spellcheck="false" :placeholder="t('broker.routingKey')" autofocus @keydown.esc="binding = null" />
							<button type="submit" class="action h-8!">{{ t('broker.bindings.save') }}</button>
						</div>
					</form>
				</section>

				<!-- Who takes them -->
				<section>
					<h3 class="section-title">{{ t('broker.consumers.title') }}</h3>
					<p v-if="!queue.consumers.length" class="hint">{{ t('broker.consumers.none') }}</p>
					<ul v-else class="text-xs">
						<li v-for="c in queue.consumers" :key="c.tag + c.channel" class="list-row" :title="c.tag">
							<span class="min-w-0 flex-1 truncate text-zinc-800">{{ c.client }}</span>
							<span class="shrink-0 text-zinc-500 tabular-nums">{{ t('broker.consumers.prefetchN', { n: c.prefetch || '∞' }) }}</span>
							<span class="shrink-0 text-zinc-500">{{ t(c.ackRequired ? 'broker.consumers.manual' : 'broker.consumers.auto') }}</span>
						</li>
					</ul>
				</section>

				<!-- How it is set up -->
				<section>
					<h3 class="section-title">{{ t('broker.facts.title') }}</h3>
					<dl class="facts text-xs" data-selectable>
						<template v-for="[label, value] in facts" :key="label">
							<dt>{{ label }}</dt>
							<dd v-if="label === t('broker.facts.policy')"
								><button type="button" class="link" @click="emit('policy', value)">{{ value }}</button></dd
							>
							<dd v-else :title="value">{{ value }}</dd>
						</template>
					</dl>
				</section>
			</div>
		</div>

		<MoveDialog v-if="moving && queue" :connection="connection" :vhost="vhost" :source="name" :ready="queue.ready" :queues="queues" :exchanges="exchanges" @close="moving = false" @moved="moved" />
		<PublishDialog v-if="publishing" :connection="connection" :vhost="vhost" exchange="" :routing-key="name" :initial-body="publishing.body" :initial-properties="publishing.properties" @close="publishing = null" @sent="emit('changed')" />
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
	.hint {
		@apply text-xs text-zinc-500;
	}
	.message-row {
		@apply flex h-8 w-full items-center gap-2 px-3 text-left text-xs transition-colors hover:bg-zinc-50;
	}
	.list-row {
		@apply flex h-8 items-center gap-3 border-b border-zinc-100 last:border-b-0;
	}
	.row-button {
		@apply grid size-6 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800;
	}
	.link {
		@apply text-zinc-800 underline decoration-zinc-300 underline-offset-2 hover:decoration-zinc-600;
	}
	.facts {
		@apply grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-4 gap-y-1.5;
	}
	.facts dt {
		@apply truncate text-zinc-500;
	}
	.facts dd {
		@apply min-w-0 truncate font-mono text-zinc-800;
	}
</style>
