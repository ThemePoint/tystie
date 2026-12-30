<script setup lang="ts">
	import { computed, reactive, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Loader2, Plus, Send, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { CQ_SEND_MAX_BYTES, type CloudQueueService, type CqEntityDetail, type CqOutgoing } from '../../../shared/cloudQueue';
	import { useConfirm } from '../../composables/useConfirm';
	import { isProtected } from '../../composables/useEnvironments';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';

	/**
	 * Sends one message to the picked queue or topic, right in the panel: body, attributes (SQS message
	 * attributes, Pub/Sub attributes, Service Bus application properties) and what the service adds:
	 * FIFO group and deduplication id, delay, ordering key, Service Bus subject, session and ids.
	 * `prefill` (a peeked message) fills it in again.
	 */
	const props = defineProps<{ connection: Connection; service: CloudQueueService; table: string; entity: CqEntityDetail; prefill: { body: string; attributes: Record<string, string> } | null }>();
	const emit = defineEmits<{ sent: [] }>();
	const { t } = useI18n();
	const { confirm } = useConfirm();

	const fifo = computed(() => props.service === 'sqs' && props.entity.flags.includes('fifo'));
	const contentDedup = computed(() => props.entity.facts.find(f => f.key === 'contentDedup')?.value === 'on');
	const sessions = computed(() => props.entity.flags.includes('sessions'));

	const draft = reactive({
		body: '',
		attributes: [] as { key: string; value: string }[],
		groupId: '',
		dedupId: '',
		delay: '',
		orderingKey: '',
		contentType: '',
		subject: '',
		correlationId: '',
		sessionId: '',
		messageId: '',
		partitionKey: '',
		explicitHashKey: '',
	});
	function reset(): void {
		Object.assign(draft, { body: '', attributes: [], groupId: '', dedupId: '', delay: '', orderingKey: '', contentType: '', subject: '', correlationId: '', sessionId: '', messageId: '', partitionKey: '', explicitHashKey: '' });
	}
	watch(() => props.table, reset);
	watch(
		() => props.prefill,
		p => {
			if (!p) return;
			draft.body = p.body;
			// Kinesis: the record's partition key is no attribute, it goes back into its own field.
			const { partitionKey, ...rest } = p.attributes;
			if (props.service === 'kinesis') draft.partitionKey = partitionKey ?? '';
			draft.attributes = Object.entries(props.service === 'kinesis' ? rest : p.attributes).map(([key, value]) => ({ key, value }));
		},
		{ immediate: true },
	);

	const bytes = computed(() => new TextEncoder().encode(draft.body).length);
	const delayValid = computed(() => draft.delay === '' || (/^\d+$/.test(draft.delay) && Number(draft.delay) <= 900));
	const problem = computed<string | null>(() => {
		if (bytes.value > CQ_SEND_MAX_BYTES) return t('cloudQueue.send.tooLarge');
		if (props.service === 'kinesis' && !draft.partitionKey.trim()) return t('cloudQueue.send.needPartitionKey');
		if (draft.attributes.some(a => !a.key.trim() && a.value)) return t('cloudQueue.send.attributeKey');
		if (fifo.value && !draft.groupId.trim()) return t('cloudQueue.send.needGroup');
		if (fifo.value && !contentDedup.value && !draft.dedupId.trim()) return t('cloudQueue.send.needDedup');
		if (sessions.value && !draft.sessionId.trim()) return t('cloudQueue.send.needSession');
		if (!delayValid.value) return t('cloudQueue.send.badDelay');
		return null;
	});

	const sending = ref<boolean>(false);
	async function send(): Promise<void> {
		if (problem.value || sending.value) return;
		if (isProtected(props.connection)) {
			const ok = await confirm({ title: t('cloudQueue.send.confirmTitle'), message: t('cloudQueue.send.confirmProtected', { name: props.entity.name }), confirmLabel: t('cloudQueue.send.button'), cancelLabel: t('cloudQueue.cancel') });
			if (!ok) return;
		}
		const text = (v: string): string | undefined => v.trim() || undefined;
		// A plain object: IPC clones its arguments, a reactive proxy can not be.
		const message: CqOutgoing = {
			body: draft.body,
			attributes: draft.attributes.filter(a => a.key.trim()).map(a => ({ key: a.key.trim(), value: a.value })),
		};
		const extra: Partial<CqOutgoing> =
			props.service === 'sqs'
				? { groupId: fifo.value ? text(draft.groupId) : undefined, dedupId: fifo.value ? text(draft.dedupId) : undefined, delaySeconds: !fifo.value && draft.delay ? Number(draft.delay) : undefined }
				: props.service === 'kinesis'
					? { partitionKey: text(draft.partitionKey), explicitHashKey: text(draft.explicitHashKey) }
					: props.service === 'pubsub'
						? { orderingKey: text(draft.orderingKey) }
						: { contentType: text(draft.contentType), subject: text(draft.subject), correlationId: text(draft.correlationId), sessionId: text(draft.sessionId), messageId: text(draft.messageId) };
		for (const [k, v] of Object.entries(extra)) if (v !== undefined) (message as unknown as Record<string, unknown>)[k] = v;
		sending.value = true;
		try {
			const result = await window.api.connections.cloudQueue(props.connection.id, { op: 'send', table: props.table, message });
			showToast(result.op === 'send' && result.id ? t(props.service === 'kinesis' ? 'cloudQueue.send.doneRecord' : 'cloudQueue.send.doneId', { id: result.id }) : t('cloudQueue.send.done'), 'success', 3000);
			emit('sent');
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		} finally {
			sending.value = false;
		}
	}
</script>

<template>
	<form class="flex flex-col gap-3" @submit.prevent="send">
		<label class="block">
			<span class="field-label">{{ t(service === 'kinesis' ? 'cloudQueue.send.data' : 'cloudQueue.send.body') }}</span>
			<textarea v-model="draft.body" class="field-input h-28! resize-y py-1.5 font-mono text-xs" spellcheck="false" :placeholder="t('cloudQueue.send.bodyPlaceholder')" @keydown.meta.enter.prevent="send" />
		</label>

		<div v-if="service !== 'kinesis'">
			<div class="mb-1 flex items-center">
				<span class="field-label mr-auto mb-0!">{{ t(service === 'servicebus' ? 'cloudQueue.send.properties' : 'cloudQueue.send.attributes') }}</span>
				<button type="button" class="quiet-button" @click="draft.attributes.push({ key: '', value: '' })"><Plus class="size-3.5" />{{ t('cloudQueue.send.addAttribute') }}</button>
			</div>
			<p v-if="!draft.attributes.length" class="text-xs text-zinc-400">{{ t('cloudQueue.send.noAttributes') }}</p>
			<div v-for="(a, i) in draft.attributes" :key="i" class="mb-1.5 flex gap-1.5">
				<input v-model="a.key" class="field-input h-8 w-2/5 font-mono text-xs" spellcheck="false" :placeholder="t('cloudQueue.send.key')" />
				<input v-model="a.value" class="field-input h-8 min-w-0 flex-1 font-mono text-xs" spellcheck="false" :placeholder="t('cloudQueue.send.value')" />
				<button type="button" class="row-button" :title="t('cloudQueue.send.removeAttribute')" @click="draft.attributes.splice(i, 1)"><X class="size-3.5" /></button>
			</div>
		</div>

		<div v-if="service === 'sqs'" class="grid grid-cols-2 gap-2">
			<template v-if="fifo">
				<label class="block">
					<span class="field-label">{{ t('cloudQueue.send.groupId') }}</span>
					<input v-model="draft.groupId" class="field-input h-8 font-mono text-xs" spellcheck="false" />
				</label>
				<label class="block">
					<span class="field-label">{{ t('cloudQueue.send.dedupId') }}</span>
					<input v-model="draft.dedupId" class="field-input h-8 font-mono text-xs" spellcheck="false" :placeholder="contentDedup ? t('cloudQueue.send.dedupFromContent') : ''" />
				</label>
			</template>
			<label v-else class="block">
				<span class="field-label">{{ t('cloudQueue.send.delay') }}</span>
				<input v-model="draft.delay" class="field-input h-8 font-mono text-xs" inputmode="numeric" :placeholder="t('cloudQueue.send.delayPlaceholder')" />
			</label>
		</div>
		<div v-else-if="service === 'kinesis'" class="flex flex-col gap-2">
			<div class="grid grid-cols-2 gap-2">
				<label class="block">
					<span class="field-label">{{ t('cloudQueue.send.partitionKey') }}</span>
					<input v-model="draft.partitionKey" class="field-input h-8 font-mono text-xs" spellcheck="false" />
				</label>
				<label class="block">
					<span class="field-label">{{ t('cloudQueue.send.explicitHashKey') }}</span>
					<input v-model="draft.explicitHashKey" class="field-input h-8 font-mono text-xs" spellcheck="false" inputmode="numeric" :placeholder="t('cloudQueue.send.optional')" />
				</label>
			</div>
			<span class="block text-xs text-zinc-500">{{ t('cloudQueue.send.partitionHint') }}</span>
		</div>
		<label v-else-if="service === 'pubsub'" class="block">
			<span class="field-label">{{ t('cloudQueue.send.orderingKey') }}</span>
			<input v-model="draft.orderingKey" class="field-input h-8 font-mono text-xs" spellcheck="false" :placeholder="t('cloudQueue.send.optional')" />
			<span class="mt-1 block text-xs text-zinc-500">{{ t('cloudQueue.send.orderingHint') }}</span>
		</label>
		<div v-else class="grid grid-cols-2 gap-2">
			<label v-for="f in ['subject', 'contentType', 'correlationId', 'messageId', 'sessionId'] as const" :key="f" class="block">
				<span class="field-label">{{ t(`cloudQueue.send.${f}`) }}</span>
				<input v-model="draft[f]" class="field-input h-8 font-mono text-xs" spellcheck="false" :placeholder="f === 'sessionId' && sessions ? '' : t('cloudQueue.send.optional')" />
			</label>
		</div>

		<div class="flex items-center gap-3">
			<button type="submit" class="btn-primary h-8! px-3! text-xs whitespace-nowrap" :disabled="!!problem || sending">
				<Loader2 v-if="sending" class="size-3.5 animate-spin" /><Send v-else class="size-3.5" />{{ t(entity.kind === 'topic' ? 'cloudQueue.send.publish' : entity.kind === 'stream' ? 'cloudQueue.send.put' : 'cloudQueue.send.button') }}
			</button>
			<span class="min-w-0 truncate text-xs" :class="problem ? 'text-amber-700' : 'text-zinc-400'">{{ problem ?? t('cloudQueue.send.bytes', { n: bytes }) }}</span>
		</div>
	</form>
</template>

<style scoped>
	@reference '../../style.css';

	.quiet-button {
		@apply inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.row-button {
		@apply grid size-8 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800;
	}
</style>
