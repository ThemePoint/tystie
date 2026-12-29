<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { Connection } from '../../../shared/ipc';
	import { SHOVEL_ACK_MODES, type BrokerExchangeRow, type BrokerQueueRow, type ShovelEnd, type ShovelSpec } from '../../../shared/broker';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import ShovelEndFields from './ShovelEndFields.vue';

	/**
	 * Creates a dynamic shovel: from a queue or exchange (here or on another server) to another one,
	 * for good, once (empty what is there now) or for a number of messages.
	 */
	const props = defineProps<{ connection: Connection; vhost: string; queues: BrokerQueueRow[]; exchanges: BrokerExchangeRow[]; taken: string[] }>();
	const emit = defineEmits<{ close: []; created: [name: string] }>();
	const { t } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const name = ref<string>('');
	const source = ref<ShovelEnd>({ uri: '', kind: 'queue', name: '', key: '' });
	const sourceRemote = ref<boolean>(false);
	const destination = ref<ShovelEnd>({ uri: '', kind: 'queue', name: '', key: '' });
	const destinationRemote = ref<boolean>(false);
	const after = ref<'never' | 'queue-length' | 'count'>('never');
	const count = ref<string>('1000');
	const ackMode = ref<ShovelSpec['ackMode']>('on-confirm');
	// Emptying once only makes sense for a queue.
	watch(
		() => source.value.kind,
		kind => {
			if (kind === 'exchange' && after.value === 'queue-length') after.value = 'never';
		},
	);

	const nameError = computed(() => (props.taken.includes(name.value.trim()) ? t('broker.shovels.exists') : ''));
	const endValid = (e: ShovelEnd, remote: boolean): boolean => (!remote || /^amqps?:\/\/[^/]/.test(e.uri)) && (e.kind === 'exchange' || !!e.name.trim());
	const same = computed(() => !sourceRemote.value && !destinationRemote.value && source.value.kind === 'queue' && destination.value.kind === 'queue' && source.value.name === destination.value.name && !!source.value.name);
	const valid = computed(
		() => !!name.value.trim() && !nameError.value && endValid(source.value, sourceRemote.value) && endValid(destination.value, destinationRemote.value) && !same.value && (after.value !== 'count' || /^[1-9]\d*$/.test(count.value.trim())),
	);
	const afterOptions = computed(() => [
		{ value: 'never', label: t('broker.shovels.keeps') },
		...(source.value.kind === 'queue' ? [{ value: 'queue-length', label: t('broker.shovels.once') }] : []),
		{ value: 'count', label: t('broker.shovels.afterCount') },
	]);
	const ackOptions = computed(() => SHOVEL_ACK_MODES.map(m => ({ value: m, label: t(`broker.shovels.ack.${m}`) })));
	const remoteAny = computed(() => sourceRemote.value || destinationRemote.value);

	const busy = ref<boolean>(false);
	const error = ref<string>('');
	async function create(): Promise<void> {
		if (!valid.value || busy.value) return;
		busy.value = true;
		error.value = '';
		const n = name.value.trim();
		const clean = (e: ShovelEnd, remote: boolean): ShovelEnd => ({ uri: remote ? e.uri : '', kind: e.kind, name: e.name.trim(), key: e.kind === 'exchange' ? e.key.trim() : '' });
		try {
			await window.api.connections.broker(props.connection.id, {
				op: 'createShovel',
				vhost: props.vhost,
				shovel: { name: n, source: clean(source.value, sourceRemote.value), destination: clean(destination.value, destinationRemote.value), deleteAfter: after.value === 'count' ? Number(count.value) : after.value, ackMode: ackMode.value },
			});
			showToast(t('broker.shovels.created', { name: n }), 'success', 2500);
			emit('created', n);
			dialog.value?.close();
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t('broker.shovels.newTitle')" :close-label="t('broker.cancel')" width="max-w-lg" @close="emit('close')">
		<form class="flex flex-col gap-5" @submit.prevent="create">
			<label class="block">
				<span class="field-label">{{ t('broker.dashboard.name') }}</span>
				<input v-model="name" class="field-input font-mono text-xs" spellcheck="false" placeholder="orders-to-archive" :aria-invalid="!!nameError" autofocus />
				<p v-if="nameError" class="field-error">{{ nameError }}</p>
			</label>
			<ShovelEndFields v-model="source" v-model:remote="sourceRemote" :legend="t('broker.shovels.from')" :queues="queues" :exchanges="exchanges" />
			<ShovelEndFields v-model="destination" v-model:remote="destinationRemote" :legend="t('broker.shovels.to')" :queues="queues" :exchanges="exchanges" />
			<p v-if="same" class="field-error">{{ t('broker.shovels.same') }}</p>
			<div class="grid grid-cols-2 gap-3">
				<div>
					<span class="field-label">{{ t('broker.shovels.after') }}</span>
					<div class="flex gap-2">
						<div class="min-w-0 flex-1"><UiSelect v-model="after" variant="field" block :options="afterOptions" :label="t('broker.shovels.after')" /></div>
						<input v-if="after === 'count'" v-model="count" class="field-input w-24! text-xs tabular-nums" inputmode="numeric" :aria-label="t('broker.shovels.afterCount')" />
					</div>
				</div>
				<div>
					<span class="field-label">{{ t('broker.shovels.ackMode') }}</span>
					<UiSelect v-model="ackMode" variant="field" block :options="ackOptions" :label="t('broker.shovels.ackMode')" />
				</div>
			</div>
			<p class="text-xs text-zinc-500">{{ t(`broker.shovels.ackHint.${ackMode}`) }}</p>
			<p v-if="remoteAny" class="text-xs text-zinc-500">{{ t('broker.shovels.uriHint') }}</p>
			<p v-if="error" class="field-error">{{ error }}</p>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('broker.cancel') }}</button>
			<button type="button" class="btn-primary" :disabled="!valid || busy" @click="create">{{ t('broker.shovels.create') }}</button>
		</template>
	</UiDialog>
</template>
