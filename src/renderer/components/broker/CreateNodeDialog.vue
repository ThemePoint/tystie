<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { BrokerExchangeRow, BrokerQueueRow, QueueArguments } from '../../../shared/broker';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';

	/**
	 * Creates a queue (with an optional binding and the common arguments: TTL, max length, dead
	 * letters) or an exchange (optionally bound to another exchange) in one step.
	 */
	const props = defineProps<{ connection: Connection; vhost: string; kind: 'queue' | 'exchange'; queues: BrokerQueueRow[]; exchanges: BrokerExchangeRow[] }>();
	const emit = defineEmits<{ close: []; created: [kind: 'queue' | 'exchange', name: string] }>();
	const { t } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const isQueue = computed(() => props.kind === 'queue');

	const name = ref<string>('');
	const queueType = ref<'quorum' | 'classic' | 'stream'>('quorum');
	const exchangeType = ref<'direct' | 'topic' | 'fanout' | 'headers'>('topic');
	const types = computed(() => (isQueue.value ? (['quorum', 'classic', 'stream'] as const) : (['direct', 'topic', 'fanout', 'headers'] as const)));
	const type = computed<string>({
		get: () => (isQueue.value ? queueType.value : exchangeType.value),
		set: v => (isQueue.value ? (queueType.value = v as typeof queueType.value) : (exchangeType.value = v as typeof exchangeType.value)),
	});
	const durable = ref<boolean>(true);

	// Optional binding: a new queue gets messages from an exchange; a new exchange from another one.
	const NONE = '';
	const sources = computed(() => [{ value: NONE, label: t('broker.create.noBinding') }, ...props.exchanges.map(x => ({ value: x.name, label: `${x.name} (${x.type})` }))]);
	const bindFrom = ref<string>(NONE);
	const bindKey = ref<string>('');
	const sourceType = computed(() => props.exchanges.find(x => x.name === bindFrom.value)?.type);
	const keyless = computed(() => sourceType.value === 'fanout' || sourceType.value === 'headers');

	// Queue arguments, behind "More options".
	const more = ref<boolean>(false);
	const ttl = ref<string>('');
	const maxLength = ref<string>('');
	const deadLetter = ref<string>(NONE);
	const deadLetterKey = ref<string>('');
	const deadLetterOptions = computed(() => [{ value: NONE, label: t('broker.create.noDeadLetter') }, ...props.exchanges.map(x => ({ value: x.name, label: x.name }))]);
	const whole = (v: string): boolean => v.trim() === '' || /^\d+$/.test(v.trim());

	const nameError = computed(() => {
		const n = name.value.trim();
		if (!n) return '';
		if (n.startsWith('amq.')) return t('broker.create.reserved');
		if ((isQueue.value ? props.queues : props.exchanges).some(x => x.name === n)) return t(isQueue.value ? 'broker.create.queueExists' : 'broker.create.exchangeExists');
		return '';
	});
	const valid = computed(() => !!name.value.trim() && !nameError.value && whole(ttl.value) && whole(maxLength.value));

	const busy = ref<boolean>(false);
	const error = ref<string>('');
	async function create(): Promise<void> {
		if (!valid.value || busy.value) return;
		busy.value = true;
		error.value = '';
		const n = name.value.trim();
		const call = window.api.connections.broker;
		try {
			if (isQueue.value) {
				const args: QueueArguments = {};
				if (ttl.value.trim()) args['x-message-ttl'] = Number(ttl.value);
				if (maxLength.value.trim()) args['x-max-length'] = Number(maxLength.value);
				if (deadLetter.value) args['x-dead-letter-exchange'] = deadLetter.value;
				if (deadLetter.value && deadLetterKey.value.trim()) args['x-dead-letter-routing-key'] = deadLetterKey.value.trim();
				await call(props.connection.id, { op: 'createQueue', vhost: props.vhost, name: n, type: queueType.value, durable: durable.value, arguments: Object.keys(args).length ? args : undefined });
			} else {
				await call(props.connection.id, { op: 'createExchange', vhost: props.vhost, name: n, type: exchangeType.value, durable: durable.value });
			}
		} catch (err) {
			error.value = cleanError(err);
			busy.value = false;
			return;
		}
		// Created; a failing binding is reported but does not undo it.
		if (bindFrom.value) {
			try {
				await call(props.connection.id, { op: 'bind', vhost: props.vhost, source: bindFrom.value, destination: n, destinationType: props.kind, routingKey: keyless.value ? '' : bindKey.value.trim() });
			} catch (err) {
				showToast(t('broker.create.bindFailed', { message: cleanError(err) }), 'error', 8000);
			}
		}
		showToast(t(isQueue.value ? 'broker.create.queueDone' : 'broker.create.exchangeDone', { name: n }), 'success', 2500);
		emit('created', props.kind, n);
		dialog.value?.close();
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t(isQueue ? 'broker.create.queueTitle' : 'broker.create.exchangeTitle')" :close-label="t('broker.cancel')" width="max-w-lg" @close="emit('close')">
		<form class="flex flex-col gap-4" @submit.prevent="create">
			<label class="block">
				<span class="field-label">{{ t('broker.dashboard.name') }}</span>
				<input v-model="name" class="field-input font-mono text-xs" spellcheck="false" :placeholder="isQueue ? 'orders.shipped' : 'payments'" :aria-invalid="!!nameError" autofocus />
				<p v-if="nameError" class="field-error">{{ nameError }}</p>
			</label>

			<fieldset>
				<legend class="field-label">{{ t('broker.dashboard.type') }}</legend>
				<div class="grid gap-1.5" :class="isQueue ? 'grid-cols-3' : 'grid-cols-4'">
					<label v-for="ty in types" :key="ty" class="type-option" :class="{ chosen: type === ty }">
						<input v-model="type" type="radio" :value="ty" class="sr-only" />
						<span class="font-medium text-zinc-900">{{ ty }}</span>
					</label>
				</div>
				<p class="mt-1.5 text-xs text-zinc-500">{{ t(`broker.create.types.${type}`) }}</p>
			</fieldset>

			<label v-if="!isQueue || queueType === 'classic'" class="flex items-center gap-2 text-[13px] text-zinc-700">
				<UiCheckbox v-model="durable" :label="t('broker.facts.durable')" />{{ t('broker.facts.durable') }}
				<span class="text-xs text-zinc-400">{{ t('broker.create.durableHint') }}</span>
			</label>

			<div>
				<span class="field-label">{{ t(isQueue ? 'broker.create.bindQueue' : 'broker.create.bindExchange') }}</span>
				<div class="flex gap-2">
					<div class="min-w-0 flex-1"><UiSelect v-model="bindFrom" variant="field" block searchable :options="sources" :label="t('broker.bindings.from')" /></div>
					<input v-if="bindFrom && !keyless" v-model="bindKey" class="field-input w-44! font-mono text-xs" spellcheck="false" :placeholder="sourceType === 'topic' ? 'order.*' : t('broker.routingKey')" :aria-label="t('broker.routingKey')" />
				</div>
			</div>

			<div v-if="isQueue && queueType !== 'stream'">
				<button type="button" class="flex items-center gap-1 text-xs font-medium text-zinc-600 hover:text-zinc-900" :aria-expanded="more" @click="more = !more">
					<ChevronRight class="size-3.5 transition-transform" :class="{ 'rotate-90': more }" />{{ t('broker.create.more') }}
				</button>
				<div v-if="more" class="mt-3 grid grid-cols-2 gap-3">
					<label class="block">
						<span class="field-label">{{ t('broker.create.ttl') }}</span>
						<input v-model="ttl" class="field-input text-xs tabular-nums" inputmode="numeric" placeholder="60000" :aria-invalid="!whole(ttl)" />
					</label>
					<label class="block">
						<span class="field-label">{{ t('broker.create.maxLength') }}</span>
						<input v-model="maxLength" class="field-input text-xs tabular-nums" inputmode="numeric" placeholder="10000" :aria-invalid="!whole(maxLength)" />
					</label>
					<div>
						<span class="field-label">{{ t('broker.create.deadLetter') }}</span>
						<UiSelect v-model="deadLetter" variant="field" block :options="deadLetterOptions" :label="t('broker.create.deadLetter')" />
					</div>
					<label v-if="deadLetter" class="block">
						<span class="field-label">{{ t('broker.create.deadLetterKey') }}</span>
						<input v-model="deadLetterKey" class="field-input font-mono text-xs" spellcheck="false" :placeholder="name.trim() || 'orders'" />
					</label>
					<p class="col-span-2 text-xs text-zinc-500">{{ t('broker.create.moreHint') }}</p>
				</div>
			</div>
			<p v-if="error" class="field-error">{{ error }}</p>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('broker.cancel') }}</button>
			<button type="button" class="btn-primary" :disabled="!valid || busy" @click="create">{{ t('broker.create.submit') }}</button>
		</template>
	</UiDialog>
</template>

<style scoped>
	@reference '../../style.css';

	.type-option {
		@apply flex h-9 cursor-pointer items-center justify-center rounded-lg border border-zinc-200 text-xs transition-colors hover:border-zinc-300;
	}
	.type-option.chosen {
		@apply border-zinc-900 bg-zinc-50;
	}
	.type-option:has(:focus-visible) {
		@apply ring-2 ring-zinc-400;
	}
</style>
