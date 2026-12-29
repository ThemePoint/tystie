<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Plus, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { PUBLISH_MAX_BYTES } from '../../../shared/broker';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { shortcut } from '../../keys';

	/**
	 * Sends one message: to an exchange with a routing key, or (exchange '') straight into a queue
	 * through the default exchange. JSON bodies are checked before they go out; the answer says
	 * whether a binding took the message.
	 */
	const props = defineProps<{ connection: Connection; vhost: string; exchange: string; routingKey?: string; exchangeType?: string; initialBody?: string; initialProperties?: Record<string, unknown> }>();
	const emit = defineEmits<{ close: []; sent: [] }>();
	const { t } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	/** Into a queue directly: the routing key is the queue's name and is not edited. */
	const direct = computed(() => props.exchange === '');
	const routingKey = ref<string>(props.routingKey ?? '');
	const ignoresKey = computed(() => props.exchangeType === 'fanout' || props.exchangeType === 'headers');

	const initialType = String(props.initialProperties?.content_type ?? 'application/json');
	const contentType = ref<string>(['application/json', 'text/plain'].includes(initialType) ? initialType : 'application/json');
	const typeOptions = computed(() => [
		{ value: 'application/json', label: 'JSON' },
		{ value: 'text/plain', label: t('broker.publish.plainText') },
	]);
	const body = ref<string>(props.initialBody ?? (contentType.value === 'application/json' ? '{\n  \n}' : ''));
	const persistent = ref<boolean>(props.initialProperties ? props.initialProperties.delivery_mode === 2 : true);

	type Header = { key: string; value: string };
	const initialHeaders = Object.entries((props.initialProperties?.headers as Record<string, unknown> | undefined) ?? {}).map(([key, value]) => ({ key, value: typeof value === 'string' ? value : JSON.stringify(value) }));
	const headers = ref<Header[]>(initialHeaders);
	const addHeader = (): void => void headers.value.push({ key: '', value: '' });

	const bodyError = computed(() => {
		if (new TextEncoder().encode(body.value).length > PUBLISH_MAX_BYTES) return t('broker.publish.tooLarge');
		if (contentType.value !== 'application/json' || !body.value.trim()) return '';
		try {
			JSON.parse(body.value);
			return '';
		} catch (err) {
			return t('broker.publish.invalidJson', { message: (err as Error).message });
		}
	});
	/** Header values as typed; numbers, booleans and JSON stay what they are. */
	const headerValue = (raw: string): unknown => {
		try {
			return JSON.parse(raw);
		} catch {
			return raw;
		}
	};

	const busy = ref<boolean>(false);
	const error = ref<string>('');
	async function send(): Promise<void> {
		if (busy.value || bodyError.value) return;
		busy.value = true;
		error.value = '';
		try {
			const properties: Record<string, unknown> = { content_type: contentType.value, delivery_mode: persistent.value ? 2 : 1 };
			const named = headers.value.filter(h => h.key.trim());
			if (named.length) properties.headers = Object.fromEntries(named.map(h => [h.key.trim(), headerValue(h.value)]));
			const result = await window.api.connections.broker(props.connection.id, { op: 'publish', vhost: props.vhost, exchange: props.exchange, routingKey: routingKey.value, payload: body.value, properties });
			if (result.op !== 'publish') return;
			if (result.routed) showToast(t('broker.publish.routed'), 'success', 2500);
			else showToast(t('broker.publish.unrouted'), 'error', 6000);
			emit('sent');
			dialog.value?.close();
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t('broker.publish.title')" :close-label="t('broker.cancel')" width="max-w-2xl" @close="emit('close')">
		<form class="flex flex-col gap-4" @submit.prevent="send">
			<!-- Where it goes, in words: a queue directly, or an exchange that routes by the key. -->
			<i18n-t :keypath="direct ? 'broker.publish.toQueue' : ignoresKey ? 'broker.publish.toExchangeAll' : 'broker.publish.toExchange'" tag="p" class="text-[13px] text-zinc-600">
				<template #name>
					<span class="font-mono text-zinc-900">{{ direct ? routingKey : exchange }}</span>
				</template>
				<template #type>{{ exchangeType }}</template>
			</i18n-t>
			<label v-if="!direct && !ignoresKey" class="block">
				<span class="field-label">{{ t('broker.routingKey') }}</span>
				<input v-model="routingKey" class="field-input font-mono text-xs" spellcheck="false" :placeholder="exchangeType === 'topic' ? 'order.created' : t('broker.publish.keyPlaceholder')" />
			</label>

			<div>
				<div class="mb-1.5 flex items-center justify-between">
					<span class="field-label mb-0">{{ t('broker.publish.body') }}</span>
					<UiSelect v-model="contentType" variant="quiet" align="right" :options="typeOptions" :label="t('broker.publish.contentType')" />
				</div>
				<textarea v-model="body" rows="10" spellcheck="false" class="field-input h-auto resize-y py-2 font-mono text-xs leading-relaxed" :aria-invalid="!!bodyError" autofocus @keydown.meta.enter.prevent="send" />
				<p v-if="bodyError" class="field-error">{{ bodyError }}</p>
			</div>

			<div>
				<div class="mb-1.5 flex items-center justify-between">
					<span class="field-label mb-0">{{ t('broker.headers') }}</span>
					<button type="button" class="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" @click="addHeader"><Plus class="size-3" />{{ t('broker.publish.addHeader') }}</button>
				</div>
				<p v-if="!headers.length" class="text-xs text-zinc-400">{{ t('broker.publish.noHeaders') }}</p>
				<div v-for="(h, i) in headers" :key="i" class="mb-1.5 flex items-center gap-2">
					<input v-model="h.key" class="field-input h-8 w-44 font-mono text-xs" spellcheck="false" :placeholder="t('broker.publish.headerName')" />
					<input v-model="h.value" class="field-input h-8 flex-1 font-mono text-xs" spellcheck="false" :placeholder="t('broker.publish.headerValue')" />
					<button type="button" class="grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" :title="t('broker.publish.removeHeader')" @click="headers.splice(i, 1)"
						><X class="size-3.5"
					/></button>
				</div>
			</div>

			<label class="flex items-center gap-2 text-[13px] text-zinc-700">
				<UiCheckbox v-model="persistent" :label="t('broker.publish.persistent')" />{{ t('broker.publish.persistent') }}
				<span class="text-xs text-zinc-400">{{ t('broker.publish.persistentHint') }}</span>
			</label>
			<p v-if="error" class="field-error">{{ error }}</p>
		</form>
		<template #footer>
			<span class="mr-auto text-xs text-zinc-400"
				><kbd class="font-mono">{{ shortcut('Mod-Return') }}</kbd> {{ t('broker.publish.send') }}</span
			>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('broker.cancel') }}</button>
			<button type="button" class="btn-primary" :disabled="busy || !!bodyError || (!direct && !ignoresKey && !routingKey && exchangeType === 'direct')" @click="send">{{ busy ? t('broker.publish.sending') : t('broker.publish.send') }}</button>
		</template>
	</UiDialog>
</template>
