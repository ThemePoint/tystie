<script setup lang="ts">
	import { computed, onBeforeUnmount, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Copy, Play, Square, Trash2 } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { SUBJECT, TAIL_MAX, type NatsAccountInfo, type NatsServerInfo, type NatsTailMessage } from '../../../shared/nats';
	import { formatBytes, formatCount } from '../../format';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { cleanError } from '../query/useStatementRunner';
	import UiCodeView from '../ui/UiCodeView.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { formatStamp, payloadSummary, payloadView } from '../kafka/kafkaFormat';

	/**
	 * Core NATS: what the server says about itself (and the JetStream account), and a live subscription
	 * on a subject (wildcards allowed) that stops by itself after a set number of messages. Main buffers
	 * the messages, this view polls them while it runs. Subscribing only reads, so it works read-only too.
	 */
	const props = defineProps<{ connection: Connection; server: NatsServerInfo | null; account: NatsAccountInfo | null; tick: number }>();
	const { t } = useI18n();

	// ---- live subscription ----
	const subject = ref<string>('>');
	const queue = ref<string>('');
	const max = ref<string>('200');
	const maxOptions = ['50', '200', String(TAIL_MAX)].map(v => ({ value: v, label: t('nats.tail.max', { n: v }) }));
	const subjectValid = computed(() => SUBJECT.test(subject.value.trim()));
	const queueValid = computed(() => !queue.value.trim() || /^[^\s.*>]{1,255}$/.test(queue.value.trim()));

	const id = ref<string | null>(null);
	const running = ref<boolean>(false);
	const messages = ref<NatsTailMessage[]>([]);
	const total = ref<number>(0);
	const dropped = ref<number>(0);
	const error = ref<string>('');
	const open = ref<number | null>(null);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let generation = 0;

	async function start(): Promise<void> {
		if (!subjectValid.value || !queueValid.value) return;
		await stop();
		const mine = ++generation;
		messages.value = [];
		total.value = 0;
		dropped.value = 0;
		open.value = null;
		error.value = '';
		try {
			const result = await window.api.connections.nats(props.connection.id, { op: 'tailStart', subject: subject.value.trim(), queue: queue.value.trim() || null, max: Number(max.value) });
			if (result.op !== 'tailStart' || mine !== generation) return;
			id.value = result.id;
			running.value = true;
			poll(mine);
		} catch (err) {
			error.value = cleanError(err);
		}
	}
	function poll(mine: number): void {
		timer = setTimeout(async () => {
			if (mine !== generation || !id.value) return;
			try {
				const after = messages.value.at(-1)?.n ?? 0;
				const result = await window.api.connections.nats(props.connection.id, { op: 'tailRead', id: id.value, after });
				if (result.op !== 'tailRead' || mine !== generation) return;
				if (result.messages.length) messages.value = [...messages.value, ...result.messages].slice(-TAIL_MAX);
				total.value = result.total;
				dropped.value = result.dropped;
				running.value = result.running;
				if (result.running) poll(mine);
			} catch (err) {
				error.value = cleanError(err);
				running.value = false;
			}
		}, 600);
	}
	async function stop(): Promise<void> {
		clearTimeout(timer);
		generation++;
		const was = id.value;
		id.value = null;
		running.value = false;
		if (was) await window.api.connections.nats(props.connection.id, { op: 'tailStop', id: was }).catch(() => undefined);
	}
	function clear(): void {
		messages.value = [];
		open.value = null;
	}
	onBeforeUnmount(() => void stop());
	watch(
		() => props.connection.id,
		() => void stop(),
	);
	/** Newest first, as a live list reads. */
	const shown = computed(() => [...messages.value].reverse());

	const facts = computed(() => {
		const s = props.server;
		if (!s) return [];
		return [
			{ key: 'version', value: s.version },
			{ key: 'serverName', value: s.serverName },
			{ key: 'serverId', value: s.serverId },
			{ key: 'address', value: `${s.host}:${s.port}` },
			{ key: 'cluster', value: s.cluster ?? '—' },
			{ key: 'connections', value: s.connections === null ? t('nats.server.unknown') : `${formatCount(s.connections)} (${t(`nats.server.from.${s.connectionsFrom}`)})` },
			{ key: 'rtt', value: s.rttMs === null ? '—' : `${s.rttMs} ms` },
			{ key: 'maxPayload', value: formatBytes(s.maxPayload) },
			{ key: 'jetstream', value: s.jetstream ? t('nats.yes') : t('nats.no') },
			{ key: 'headers', value: s.headers ? t('nats.yes') : t('nats.no') },
			{ key: 'tls', value: s.tls ? t('nats.yes') : t('nats.no') },
			{ key: 'client', value: [s.clientId === null ? '' : `#${s.clientId}`, s.clientIp ?? ''].filter(Boolean).join(' · ') || '—' },
			{ key: 'go', value: s.go },
			...(s.connectUrls.length ? [{ key: 'connectUrls', value: s.connectUrls.join(', ') }] : []),
		];
	});
	const limit = (n: number): string => (n < 0 ? t('nats.unlimited') : formatBytes(n));
</script>

<template>
	<div class="flex min-h-0">
		<aside class="w-80 shrink-0 overflow-y-auto border-r border-zinc-200 px-4 py-4">
			<h3 class="section-title">{{ t('nats.server.title') }}</h3>
			<dl class="facts text-xs" data-selectable>
				<template v-for="f in facts" :key="f.key">
					<dt>{{ t(`nats.server.${f.key}`) }}</dt>
					<dd :title="f.value">{{ f.value }}</dd>
				</template>
			</dl>
			<template v-if="account">
				<h3 class="section-title mt-6">{{ t('nats.server.account') }}</h3>
				<dl class="facts text-xs" data-selectable>
					<dt>{{ t('nats.server.storage') }}</dt>
					<dd>{{ formatBytes(account.storage) }} / {{ limit(account.maxStorage) }}</dd>
					<dt>{{ t('nats.server.memory') }}</dt>
					<dd>{{ formatBytes(account.memory) }} / {{ limit(account.maxMemory) }}</dd>
					<dt>{{ t('nats.server.streams') }}</dt>
					<dd>{{ formatCount(account.streams) }}</dd>
					<dt>{{ t('nats.server.consumers') }}</dt>
					<dd>{{ formatCount(account.consumers) }}</dd>
					<dt>{{ t('nats.server.api') }}</dt>
					<dd>{{ t('nats.server.apiCalls', { n: formatCount(account.apiTotal), errors: formatCount(account.apiErrors) }) }}</dd>
					<template v-if="account.domain">
						<dt>{{ t('nats.server.domain') }}</dt>
						<dd>{{ account.domain }}</dd>
					</template>
				</dl>
			</template>
		</aside>

		<section class="flex min-w-0 flex-1 flex-col">
			<form class="flex shrink-0 flex-wrap items-center gap-2 border-b border-zinc-200 px-4 py-2.5" @submit.prevent="start">
				<input v-model="subject" class="field-input h-8 min-w-48 flex-1 font-mono text-xs" spellcheck="false" :placeholder="t('nats.tail.subjectPlaceholder')" :aria-label="t('nats.tail.subject')" :aria-invalid="!subjectValid" />
				<input v-model="queue" class="field-input h-8 w-36 font-mono text-xs" spellcheck="false" :placeholder="t('nats.tail.queue')" :aria-label="t('nats.tail.queue')" :aria-invalid="!queueValid" :title="t('nats.tail.queueHint')" />
				<UiSelect v-model="max" variant="quiet" :options="maxOptions" :label="t('nats.tail.howMany')" />
				<button v-if="!running" type="submit" class="btn-primary h-8! px-3! text-xs whitespace-nowrap" :disabled="!subjectValid || !queueValid"><Play class="size-3.5" />{{ t('nats.tail.start') }}</button>
				<button v-else type="button" class="btn-secondary h-8! px-3! text-xs whitespace-nowrap" @click="stop"><Square class="size-3.5" />{{ t('nats.tail.stop') }}</button>
				<button v-if="messages.length && !running" type="button" class="icon-button" :title="t('nats.tail.clear')" @click="clear"><Trash2 class="size-3.5" /></button>
			</form>
			<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>

			<div class="min-h-0 flex-1 overflow-y-auto">
				<p v-if="!shown.length" class="px-4 py-10 text-center text-xs text-zinc-400">{{ running ? t('nats.tail.waiting', { subject: subject.trim() }) : t('nats.tail.hint') }}</p>
				<div v-for="m in shown" :key="m.n" class="border-b border-zinc-100">
					<button type="button" class="message-row" :aria-expanded="open === m.n" @click="open = open === m.n ? null : m.n">
						<ChevronRight class="size-3.5 shrink-0 text-zinc-400 transition-transform" :class="{ 'rotate-90': open === m.n }" />
						<span class="w-20 shrink-0 font-mono text-[11px] text-zinc-400 tabular-nums">{{ new Date(m.time).toLocaleTimeString() }}</span>
						<span class="max-w-[35%] shrink-0 truncate font-mono text-zinc-800" :title="m.subject">{{ m.subject }}</span>
						<span class="min-w-0 flex-1 truncate font-mono text-zinc-500">{{ payloadSummary(m.payload) }}</span>
						<span v-if="m.headers.length" class="badge">{{ t('nats.tail.headersN', { n: m.headers.length }, m.headers.length) }}</span>
						<span class="shrink-0 text-zinc-400 tabular-nums">{{ formatBytes(m.payload.bytes) }}</span>
					</button>
					<div v-if="open === m.n" class="flex flex-col gap-3 border-t border-zinc-100 bg-zinc-50/60 px-4 py-3 text-xs" data-selectable>
						<UiCodeView v-if="m.payload.bytes" :text="payloadView(m.payload).text" :language="payloadView(m.payload).kind === 'json' ? 'json' : 'text'" fit :max-height="320" class="rounded-md border border-zinc-200 bg-white" />
						<p v-else class="text-zinc-500">{{ t('nats.browse.emptyPayload') }}</p>
						<p v-if="m.payload.truncated" class="text-amber-700">{{ t('nats.browse.truncated', { size: formatBytes(m.payload.bytes) }) }}</p>
						<dl class="facts">
							<dt>{{ t('nats.browse.subject') }}</dt>
							<dd>{{ m.subject }}</dd>
							<dt>{{ t('nats.browse.time') }}</dt>
							<dd>{{ formatStamp(m.time) }}</dd>
							<template v-if="m.reply">
								<dt>{{ t('nats.tail.reply') }}</dt>
								<dd :title="m.reply">{{ m.reply }}</dd>
							</template>
							<template v-for="(h, i) in m.headers" :key="i">
								<dt :title="h.key">{{ h.key }}</dt>
								<dd :title="h.value">{{ h.value }}</dd>
							</template>
						</dl>
						<button v-if="m.payload.bytes" type="button" class="action self-start" @click="copyToClipboard(m.payload.encoding === 'base64' ? m.payload.text : payloadView(m.payload).text)">
							<Copy class="size-3.5" />{{ t('nats.browse.copy') }}
						</button>
					</div>
				</div>
			</div>
			<div class="flex h-9 shrink-0 items-center gap-4 border-t border-zinc-200 px-4 text-[11px] whitespace-nowrap text-zinc-500 tabular-nums">
				<span v-if="running" class="flex items-center gap-1.5 text-emerald-700"><span class="size-1.5 rounded-full bg-emerald-500" />{{ t('nats.tail.running') }}</span>
				<span v-else-if="total">{{ t('nats.tail.stopped') }}</span>
				<span>{{ t('nats.tail.received', { n: formatCount(total), max: max }) }}</span>
				<span v-if="dropped" class="text-amber-700">{{ t('nats.tail.dropped', { n: formatCount(dropped) }) }}</span>
			</div>
		</section>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.icon-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900;
	}
	.action {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium whitespace-nowrap text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900;
	}
	.section-title {
		@apply mb-2 text-xs font-medium text-zinc-900;
	}
	.badge {
		@apply shrink-0 rounded bg-zinc-100 px-1.5 py-px text-[10px] text-zinc-600;
	}
	.message-row {
		@apply flex h-8 w-full items-center gap-2 px-4 text-left text-xs transition-colors hover:bg-zinc-50;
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
