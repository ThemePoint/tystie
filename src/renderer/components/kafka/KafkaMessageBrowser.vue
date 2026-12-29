<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Copy, Eye, Loader2 } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { BrowseFrom, KafkaMessage, KafkaPartition, KafkaPayload } from '../../../shared/kafka';
	import { formatBytes } from '../../format';
	import { showToast } from '../../composables/useToast';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { cleanError } from '../query/useStatementRunner';
	import UiCodeView from '../ui/UiCodeView.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { formatStamp, fromLocalInput, payloadSummary, payloadView, toLocalInput } from './kafkaFormat';

	/**
	 * Reads messages of a topic for a look: the newest or oldest, from an offset or from a time, of one
	 * partition or all. Main reads them with plain fetch requests, outside any consumer group, so no
	 * group's offsets move.
	 */
	const props = defineProps<{ connection: Connection; topic: string; partitions: KafkaPartition[] }>();
	const { t } = useI18n();

	const ALL = 'all';
	const partition = ref<string>(ALL);
	const partitionOptions = computed(() => [{ value: ALL, label: t('kafka.browse.allPartitions') }, ...props.partitions.map(p => ({ value: String(p.partition), label: t('kafka.browse.partitionN', { n: p.partition }) }))]);
	type From = BrowseFrom['from'];
	const from = ref<From>('latest');
	const fromOptions = computed(() => (['latest', 'earliest', 'offset', 'timestamp'] as const).map(value => ({ value, label: t(`kafka.browse.from.${value}`) })));
	const offset = ref<string>('0');
	const time = ref<string>(toLocalInput(Date.now() - 3_600_000));
	const limit = ref<string>('50');
	const limitOptions = ['20', '50', '100', '500'].map(v => ({ value: v, label: t('kafka.browse.count', { n: v }) }));

	const total = computed(() => props.partitions.reduce((n, p) => n + p.messages, 0));
	const valid = computed(() => (from.value === 'offset' ? /^\d+$/.test(offset.value.trim()) : from.value === 'timestamp' ? fromLocalInput(time.value) !== null : true));

	const messages = ref<KafkaMessage[] | null>(null);
	const capped = ref<boolean>(false);
	const busy = ref<boolean>(false);
	const open = ref<string | null>(null);
	const keyOf = (m: KafkaMessage): string => `${m.partition}:${m.offset}`;
	async function read(): Promise<void> {
		if (!valid.value || busy.value) return;
		busy.value = true;
		const start: BrowseFrom = from.value === 'offset' ? { from: 'offset', offset: offset.value.trim() } : from.value === 'timestamp' ? { from: 'timestamp', timestamp: fromLocalInput(time.value)! } : { from: from.value };
		try {
			const result = await window.api.connections.kafka(props.connection.id, { op: 'browse', topic: props.topic, partition: partition.value === ALL ? null : Number(partition.value), start, limit: Number(limit.value) });
			if (result.op === 'browse') {
				messages.value = result.messages;
				capped.value = result.capped;
				open.value = result.messages[0] ? keyOf(result.messages[0]) : null;
			}
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			busy.value = false;
		}
	}
	/** Shown again after something changed (a message produced): only if a look was taken already. */
	function reload(): void {
		if (messages.value) void read();
	}
	defineExpose({ reload });
	watch(
		() => props.topic,
		() => {
			messages.value = null;
			partition.value = ALL;
		},
	);

	const sizeOf = (p: KafkaPayload | null): number => p?.bytes ?? 0;
	const copyText = (p: KafkaPayload): string => (p.encoding === 'base64' ? p.text : payloadView(p).text);
</script>

<template>
	<section>
		<div class="flex flex-wrap items-center gap-2">
			<button type="button" class="btn-primary h-8! px-3! text-xs whitespace-nowrap" :disabled="busy || !valid" @click="read">
				<Loader2 v-if="busy" class="size-3.5 animate-spin" /><Eye v-else class="size-3.5" />{{ t(messages ? 'kafka.browse.again' : 'kafka.browse.read') }}
			</button>
			<UiSelect v-model="limit" variant="quiet" :options="limitOptions" :label="t('kafka.browse.howMany')" />
			<UiSelect v-model="from" variant="quiet" :options="fromOptions" :label="t('kafka.browse.where')" />
			<UiSelect v-if="partitions.length > 1" v-model="partition" variant="quiet" :options="partitionOptions" :label="t('kafka.browse.partition')" />
		</div>
		<div v-if="from === 'offset' || from === 'timestamp'" class="mt-2 flex items-center gap-2">
			<input v-if="from === 'offset'" v-model="offset" class="field-input h-8 w-40 font-mono text-xs tabular-nums" inputmode="numeric" :aria-label="t('kafka.browse.offset')" :aria-invalid="!valid" @keydown.enter="read" />
			<input v-else v-model="time" type="datetime-local" step="1" class="field-input h-8 w-56 text-xs tabular-nums" :aria-label="t('kafka.browse.time')" :aria-invalid="!valid" @keydown.enter="read" />
			<span class="text-xs text-zinc-500">{{ t(from === 'offset' ? (partition === ALL ? 'kafka.browse.offsetAll' : 'kafka.browse.offsetHint') : 'kafka.browse.timeHint') }}</span>
		</div>
		<p class="hint mt-2">{{ total ? t('kafka.browse.hint') : t('kafka.browse.none') }}</p>

		<div v-if="messages" class="mt-3 overflow-hidden rounded-lg border border-zinc-200">
			<p v-if="!messages.length" class="px-4 py-6 text-center text-xs text-zinc-500">{{ t('kafka.browse.empty') }}</p>
			<div v-for="m in messages" :key="keyOf(m)" class="border-zinc-100 not-first:border-t">
				<button type="button" class="message-row" :aria-expanded="open === keyOf(m)" @click="open = open === keyOf(m) ? null : keyOf(m)">
					<ChevronRight class="size-3.5 shrink-0 text-zinc-400 transition-transform" :class="{ 'rotate-90': open === keyOf(m) }" />
					<span class="w-16 shrink-0 font-mono text-[11px] text-zinc-400 tabular-nums" :title="t('kafka.browse.partitionOffset')">{{ m.partition }}·{{ m.offset }}</span>
					<span v-if="m.key" class="max-w-[30%] shrink-0 truncate font-mono text-zinc-800" :title="m.key.text">{{ payloadSummary(m.key) }}</span>
					<span class="min-w-0 flex-1 truncate font-mono text-zinc-500">{{ m.value ? payloadSummary(m.value) : t('kafka.browse.tombstone') }}</span>
					<span class="shrink-0 text-zinc-400 tabular-nums">{{ formatBytes(sizeOf(m.value)) }}</span>
				</button>
				<div v-if="open === keyOf(m)" class="flex flex-col gap-3 border-t border-zinc-100 bg-zinc-50/60 p-3 text-xs" data-selectable>
					<template v-if="m.value">
						<p v-if="m.value.schemaId !== undefined" class="text-zinc-600">{{ t('kafka.browse.schema', { id: m.value.schemaId }) }}</p>
						<p v-else-if="m.value.encoding === 'base64'" class="text-zinc-600">{{ t('kafka.browse.binary', { size: formatBytes(m.value.bytes) }) }}</p>
						<UiCodeView :text="payloadView(m.value).text" :language="payloadView(m.value).kind === 'json' ? 'json' : 'text'" fit :max-height="360" class="rounded-md border border-zinc-200 bg-white" />
						<p v-if="m.value.truncated" class="text-amber-700">{{ t('kafka.browse.truncated', { size: formatBytes(m.value.bytes) }) }}</p>
					</template>
					<p v-else class="text-zinc-600">{{ t('kafka.browse.tombstoneHint') }}</p>
					<dl class="facts">
						<dt>{{ t('kafka.browse.key') }}</dt>
						<dd :title="m.key?.text">{{ m.key ? (m.key.encoding === 'base64' ? `0x ${payloadSummary(m.key)}` : m.key.text) : '—' }}</dd>
						<dt>{{ t('kafka.browse.partition') }}</dt>
						<dd>{{ m.partition }}</dd>
						<dt>{{ t('kafka.browse.offset') }}</dt>
						<dd>{{ m.offset }}</dd>
						<dt>{{ t('kafka.browse.time') }}</dt>
						<dd>{{ formatStamp(m.timestamp) }}</dd>
						<template v-for="(h, i) in m.headers" :key="i">
							<dt :title="h.key">{{ h.key }}</dt>
							<dd :title="h.value?.text">{{ h.value ? (h.value.encoding === 'base64' ? `0x ${payloadSummary(h.value)}` : h.value.text) : '—' }}</dd>
						</template>
					</dl>
					<button v-if="m.value" type="button" class="action self-start" @click="copyToClipboard(copyText(m.value))"><Copy class="size-3.5" />{{ t('kafka.browse.copyValue') }}</button>
				</div>
			</div>
		</div>
		<p v-if="capped" class="hint mt-2 text-amber-700!">{{ t('kafka.browse.capped') }}</p>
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
