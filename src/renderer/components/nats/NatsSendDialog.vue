<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Plus, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { NATS_PUBLISH_MAX_BYTES, type NatsTailMessage } from '../../../shared/nats';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiCodeView from '../ui/UiCodeView.vue';
	import UiDialog from '../ui/UiDialog.vue';
	import { formatStamp, payloadView } from '../kafka/kafkaFormat';
	import { useNatsConfirm } from './natsFormat';
	import { shortcut } from '../../keys';

	/**
	 * Sends one message: published (core NATS, or through JetStream for the stream's acknowledgement) or
	 * as a request, whose reply is shown here. Subject, headers and payload (checked when meant as JSON).
	 */
	const props = defineProps<{ connection: Connection; mode: 'publish' | 'request'; subject?: string; jetstream?: boolean; jetstreamOn: boolean }>();
	const emit = defineEmits<{ close: []; sent: [] }>();
	const { t } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const ask = useNatsConfirm(() => props.connection);

	const subject = ref<string>(props.subject ?? '');
	const payload = ref<string>('{\n  \n}');
	const json = ref<boolean>(true);
	const viaJetstream = ref<boolean>(!!props.jetstream && props.jetstreamOn);
	const timeout = ref<string>('2000');
	type Header = { key: string; value: string };
	const headers = ref<Header[]>([]);

	const subjectError = computed(() =>
		!subject.value.trim()
			? ''
			: /\s/.test(subject.value.trim()) ||
				  subject.value
						.trim()
						.split('.')
						.some(x => x === '*' || x === '>' || !x)
				? t('nats.send.badSubject')
				: '',
	);
	const payloadError = computed(() => {
		const size = new TextEncoder().encode(payload.value + headers.value.map(h => h.key + h.value).join('')).length;
		if (size > NATS_PUBLISH_MAX_BYTES) return t('nats.send.tooLarge');
		if (!json.value || !payload.value.trim()) return '';
		try {
			JSON.parse(payload.value);
			return '';
		} catch (err) {
			return t('nats.send.invalidJson', { message: (err as Error).message });
		}
	});
	const timeoutMs = computed(() => Number(timeout.value));
	const valid = computed(() => !!subject.value.trim() && !subjectError.value && !payloadError.value && (props.mode === 'publish' || (Number.isInteger(timeoutMs.value) && timeoutMs.value >= 100 && timeoutMs.value <= 60_000)));

	const busy = ref<boolean>(false);
	const error = ref<string>('');
	const reply = ref<{ message: NatsTailMessage; ms: number } | null>(null);
	async function send(): Promise<void> {
		if (busy.value || !valid.value) return;
		const target = subject.value.trim();
		const ok = await ask({ title: t(props.mode === 'publish' ? 'nats.send.confirmPublish' : 'nats.send.confirmRequest', { subject: target }), confirmLabel: t(props.mode === 'publish' ? 'nats.send.publish' : 'nats.send.request') });
		if (!ok) return;
		busy.value = true;
		error.value = '';
		const list = headers.value.filter(h => h.key.trim()).map(h => ({ key: h.key.trim(), value: h.value }));
		try {
			if (props.mode === 'publish') {
				const result = await window.api.connections.nats(props.connection.id, { op: 'publish', subject: target, payload: payload.value, headers: list, jetstream: viaJetstream.value });
				if (result.op === 'publish') showToast(result.stream ? t('nats.send.stored', { stream: result.stream, seq: result.seq }) : t('nats.send.published', { subject: target }), 'success', 3000);
				emit('sent');
				dialog.value?.close();
			} else {
				reply.value = null;
				const result = await window.api.connections.nats(props.connection.id, { op: 'request', subject: target, payload: payload.value, headers: list, timeoutMs: timeoutMs.value });
				if (result.op === 'request') reply.value = { message: result.reply, ms: result.ms };
			}
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t(mode === 'publish' ? 'nats.send.publishTitle' : 'nats.send.requestTitle')" :close-label="t('nats.cancel')" width="max-w-2xl" @close="emit('close')">
		<form class="flex flex-col gap-4" @submit.prevent="send">
			<div class="grid gap-3" :class="mode === 'request' ? 'grid-cols-[1fr_8rem]' : 'grid-cols-1'">
				<label class="block">
					<span class="field-label">{{ t('nats.send.subject') }}</span>
					<input v-model="subject" class="field-input font-mono text-xs" spellcheck="false" placeholder="orders.created" :aria-invalid="!!subjectError" autofocus />
					<p v-if="subjectError" class="field-error">{{ subjectError }}</p>
				</label>
				<label v-if="mode === 'request'" class="block">
					<span class="field-label">{{ t('nats.send.timeout') }}</span>
					<input v-model="timeout" class="field-input text-xs tabular-nums" inputmode="numeric" />
				</label>
			</div>

			<div>
				<div class="mb-1.5 flex items-center justify-between">
					<span class="field-label mb-0">{{ t('nats.send.payload') }}</span>
					<span class="flex items-center gap-4 text-xs text-zinc-600">
						<label class="flex items-center gap-1.5"><UiCheckbox v-model="json" :label="t('nats.send.json')" />{{ t('nats.send.json') }}</label>
						<label v-if="mode === 'publish' && jetstreamOn" class="flex items-center gap-1.5" :title="t('nats.send.jetstreamHint')"
							><UiCheckbox v-model="viaJetstream" :label="t('nats.send.jetstream')" />{{ t('nats.send.jetstream') }}</label
						>
					</span>
				</div>
				<textarea v-model="payload" rows="9" spellcheck="false" class="field-input h-auto resize-y py-2 font-mono text-xs leading-relaxed" :aria-invalid="!!payloadError" @keydown.meta.enter.prevent="send" />
				<p v-if="payloadError" class="field-error">{{ payloadError }}</p>
			</div>

			<div>
				<div class="mb-1.5 flex items-center justify-between">
					<span class="field-label mb-0">{{ t('nats.send.headers') }}</span>
					<button type="button" class="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" @click="headers.push({ key: '', value: '' })">
						<Plus class="size-3" />{{ t('nats.send.addHeader') }}
					</button>
				</div>
				<p v-if="!headers.length" class="text-xs text-zinc-400">{{ t('nats.send.noHeaders') }}</p>
				<div v-for="(h, i) in headers" :key="i" class="mb-1.5 flex items-center gap-2">
					<input v-model="h.key" class="field-input h-8 w-44 font-mono text-xs" spellcheck="false" :placeholder="t('nats.send.headerName')" />
					<input v-model="h.value" class="field-input h-8 flex-1 font-mono text-xs" spellcheck="false" :placeholder="t('nats.send.headerValue')" />
					<button type="button" class="grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" :title="t('nats.send.removeHeader')" @click="headers.splice(i, 1)"
						><X class="size-3.5"
					/></button>
				</div>
			</div>
			<p v-if="error" class="field-error">{{ error }}</p>

			<section v-if="reply" class="flex flex-col gap-2 rounded-lg border border-zinc-200 bg-zinc-50/60 p-3 text-xs" data-selectable>
				<p class="text-zinc-600">{{ t('nats.send.reply', { ms: reply.ms }) }}</p>
				<UiCodeView :text="payloadView(reply.message.payload).text" :language="payloadView(reply.message.payload).kind === 'json' ? 'json' : 'text'" fit :max-height="260" class="rounded-md border border-zinc-200 bg-white" />
				<dl class="facts">
					<dt>{{ t('nats.send.subject') }}</dt>
					<dd>{{ reply.message.subject }}</dd>
					<dt>{{ t('nats.browse.time') }}</dt>
					<dd>{{ formatStamp(reply.message.time) }}</dd>
					<template v-for="(h, i) in reply.message.headers" :key="i">
						<dt :title="h.key">{{ h.key }}</dt>
						<dd :title="h.value">{{ h.value }}</dd>
					</template>
				</dl>
			</section>
		</form>
		<template #footer>
			<span class="mr-auto text-xs text-zinc-400"
				><kbd class="font-mono">{{ shortcut('Mod-Return') }}</kbd> {{ t(mode === 'publish' ? 'nats.send.publish' : 'nats.send.request') }}</span
			>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t(reply ? 'nats.close' : 'nats.cancel') }}</button>
			<button type="button" class="btn-primary" :disabled="busy || !valid" @click="send">{{ busy ? t('nats.send.sending') : t(mode === 'publish' ? 'nats.send.publish' : 'nats.send.request') }}</button>
		</template>
	</UiDialog>
</template>

<style scoped>
	@reference '../../style.css';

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
