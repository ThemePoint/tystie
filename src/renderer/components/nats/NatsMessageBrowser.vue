<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Copy, Eye, Loader2, Trash2 } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { SUBJECT, type NatsBrowseFrom, type NatsMessage, type NatsPayload } from '../../../shared/nats';
	import { formatBytes } from '../../format';
	import { showToast } from '../../composables/useToast';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { cleanError } from '../query/useStatementRunner';
	import UiCodeView from '../ui/UiCodeView.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { formatStamp, fromLocalInput, payloadSummary, payloadView, toLocalInput } from '../kafka/kafkaFormat';
	import { useNatsConfirm } from './natsFormat';

	/**
	 * Reads messages of a stream for a look: the newest or oldest, from a sequence or a time, optionally
	 * of one subject (wildcards allowed). Main reads them through an ordered consumer that is deleted
	 * afterwards, so no durable consumer moves. A message can be deleted (asked first).
	 */
	const props = defineProps<{ connection: Connection; stream: string; firstSeq: number; lastSeq: number; total: number }>();
	const emit = defineEmits<{ changed: [] }>();
	const { t } = useI18n();
	const ask = useNatsConfirm(() => props.connection);
	const writable = computed(() => !props.connection.readOnly);

	type From = NatsBrowseFrom['from'];
	const from = ref<From>('latest');
	const fromOptions = computed(() => (['latest', 'earliest', 'seq', 'time'] as const).map(value => ({ value, label: t(`nats.browse.from.${value}`) })));
	const seq = ref<string>(String(props.firstSeq || 1));
	const time = ref<string>(toLocalInput(Date.now() - 3_600_000));
	const subject = ref<string>('');
	const limit = ref<string>('50');
	const limitOptions = ['20', '50', '100', '500'].map(v => ({ value: v, label: t('nats.browse.count', { n: v }) }));

	const subjectValid = computed(() => !subject.value.trim() || SUBJECT.test(subject.value.trim()));
	const valid = computed(() => subjectValid.value && (from.value === 'seq' ? /^[1-9]\d*$/.test(seq.value.trim()) : from.value === 'time' ? fromLocalInput(time.value) !== null : true));

	const messages = ref<NatsMessage[] | null>(null);
	const capped = ref<boolean>(false);
	const busy = ref<boolean>(false);
	const open = ref<number | null>(null);
	async function read(): Promise<void> {
		if (!valid.value || busy.value) return;
		busy.value = true;
		const start: NatsBrowseFrom = from.value === 'seq' ? { from: 'seq', seq: Number(seq.value.trim()) } : from.value === 'time' ? { from: 'time', time: fromLocalInput(time.value)! } : { from: from.value };
		try {
			const result = await window.api.connections.nats(props.connection.id, { op: 'browse', stream: props.stream, subject: subject.value.trim() || null, start, limit: Number(limit.value) });
			if (result.op === 'browse') {
				messages.value = result.messages;
				capped.value = result.capped;
				open.value = result.messages.length === 1 ? result.messages[0].seq : null;
			}
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			busy.value = false;
		}
	}
	function reload(): void {
		if (messages.value) void read();
	}
	defineExpose({ reload });
	watch(
		() => props.stream,
		() => {
			messages.value = null;
			subject.value = '';
		},
	);

	async function remove(m: NatsMessage): Promise<void> {
		const ok = await ask({ title: t('nats.browse.deleteTitle', { seq: m.seq }), message: t('nats.browse.deleteMessage', { stream: props.stream }), confirmLabel: t('nats.browse.delete'), destructive: true });
		if (!ok) return;
		try {
			await window.api.connections.nats(props.connection.id, { op: 'deleteMessage', stream: props.stream, seq: m.seq });
			messages.value = messages.value?.filter(x => x.seq !== m.seq) ?? null;
			showToast(t('nats.browse.deleted', { seq: m.seq }), 'success', 2500);
			emit('changed');
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		}
	}

	const copyText = (p: NatsPayload): string => (p.encoding === 'base64' ? p.text : payloadView(p).text);
</script>

<template>
	<section>
		<div class="flex flex-wrap items-center gap-2">
			<button type="button" class="btn-primary h-8! px-3! text-xs whitespace-nowrap" :disabled="busy || !valid" @click="read">
				<Loader2 v-if="busy" class="size-3.5 animate-spin" /><Eye v-else class="size-3.5" />{{ t(messages ? 'nats.browse.again' : 'nats.browse.read') }}
			</button>
			<UiSelect v-model="limit" variant="quiet" :options="limitOptions" :label="t('nats.browse.howMany')" />
			<UiSelect v-model="from" variant="quiet" :options="fromOptions" :label="t('nats.browse.where')" />
		</div>
		<div class="mt-2 flex flex-wrap items-center gap-2">
			<input
				v-model="subject"
				class="field-input h-8 min-w-40 flex-1 font-mono text-xs"
				spellcheck="false"
				:placeholder="t('nats.browse.subjectPlaceholder')"
				:aria-label="t('nats.browse.subject')"
				:aria-invalid="!subjectValid"
				@keydown.enter="read"
			/>
			<input v-if="from === 'seq'" v-model="seq" class="field-input h-8 w-36 font-mono text-xs tabular-nums" inputmode="numeric" :aria-label="t('nats.browse.seq')" :aria-invalid="!valid" @keydown.enter="read" />
			<input v-else-if="from === 'time'" v-model="time" type="datetime-local" step="1" class="field-input h-8 w-56 text-xs tabular-nums" :aria-label="t('nats.browse.time')" :aria-invalid="!valid" @keydown.enter="read" />
		</div>
		<p class="hint mt-2">{{ total ? t('nats.browse.hint', { first: firstSeq, last: lastSeq }) : t('nats.browse.none') }}</p>

		<div v-if="messages" class="mt-3 overflow-hidden rounded-lg border border-zinc-200">
			<p v-if="!messages.length" class="px-4 py-6 text-center text-xs text-zinc-500">{{ t('nats.browse.empty') }}</p>
			<div v-for="m in messages" :key="m.seq" class="border-zinc-100 not-first:border-t">
				<button type="button" class="message-row" :aria-expanded="open === m.seq" @click="open = open === m.seq ? null : m.seq">
					<ChevronRight class="size-3.5 shrink-0 text-zinc-400 transition-transform" :class="{ 'rotate-90': open === m.seq }" />
					<span class="w-14 shrink-0 font-mono text-[11px] text-zinc-400 tabular-nums" :title="t('nats.browse.seq')">{{ m.seq }}</span>
					<span class="max-w-[35%] shrink-0 truncate font-mono text-zinc-800" :title="m.subject">{{ m.subject }}</span>
					<span class="min-w-0 flex-1 truncate font-mono text-zinc-500">{{ payloadSummary(m.payload) }}</span>
					<span class="shrink-0 text-zinc-400 tabular-nums">{{ formatBytes(m.payload.bytes) }}</span>
				</button>
				<div v-if="open === m.seq" class="flex flex-col gap-3 border-t border-zinc-100 bg-zinc-50/60 p-3 text-xs" data-selectable>
					<p v-if="m.payload.encoding === 'base64'" class="text-zinc-600">{{ t('nats.browse.binary', { size: formatBytes(m.payload.bytes) }) }}</p>
					<p v-if="!m.payload.bytes" class="text-zinc-500">{{ t('nats.browse.emptyPayload') }}</p>
					<UiCodeView v-else :text="payloadView(m.payload).text" :language="payloadView(m.payload).kind === 'json' ? 'json' : 'text'" fit :max-height="360" class="rounded-md border border-zinc-200 bg-white" />
					<p v-if="m.payload.truncated" class="text-amber-700">{{ t('nats.browse.truncated', { size: formatBytes(m.payload.bytes) }) }}</p>
					<dl class="facts">
						<dt>{{ t('nats.browse.seq') }}</dt>
						<dd>{{ m.seq }}</dd>
						<dt>{{ t('nats.browse.subject') }}</dt>
						<dd :title="m.subject">{{ m.subject }}</dd>
						<dt>{{ t('nats.browse.time') }}</dt>
						<dd>{{ formatStamp(m.time) }}</dd>
						<template v-for="(h, i) in m.headers" :key="i">
							<dt :title="h.key">{{ h.key }}</dt>
							<dd :title="h.value">{{ h.value }}</dd>
						</template>
					</dl>
					<div class="flex gap-2">
						<button v-if="m.payload.bytes" type="button" class="action" @click="copyToClipboard(copyText(m.payload))"><Copy class="size-3.5" />{{ t('nats.browse.copy') }}</button>
						<button v-if="writable" type="button" class="action hover:border-danger/40! hover:text-danger!" @click="remove(m)"><Trash2 class="size-3.5" />{{ t('nats.browse.delete') }}</button>
					</div>
				</div>
			</div>
		</div>
		<p v-if="capped" class="hint mt-2 text-amber-700!">{{ t('nats.browse.capped') }}</p>
	</section>
</template>

<style scoped>
	@reference '../../style.css';

	.hint {
		@apply text-xs text-zinc-500;
	}
	.action {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium whitespace-nowrap text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40;
	}
	.message-row {
		@apply flex h-8 w-full items-center gap-2 px-3 text-left text-xs transition-colors hover:bg-zinc-50;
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
