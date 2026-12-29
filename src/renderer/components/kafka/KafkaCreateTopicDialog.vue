<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { Connection } from '../../../shared/ipc';
	import { TOPIC_NAME, type KafkaTopicRow } from '../../../shared/kafka';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';

	/** Creates a topic: partitions, replication factor (at most the brokers there are), retention and cleanup policy. */
	const props = defineProps<{ connection: Connection; topics: KafkaTopicRow[]; brokers: number }>();
	const emit = defineEmits<{ close: []; created: [name: string] }>();
	const { t } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const name = ref<string>('');
	const partitions = ref<string>('3');
	const replication = ref<string>(String(Math.min(3, Math.max(1, props.brokers))));
	const policy = ref<'delete' | 'compact'>('delete');
	const DEFAULT = 'default';
	const retention = ref<string>(DEFAULT);
	const retentionOptions = computed(() =>
		[
			[DEFAULT, 'default'],
			[String(3_600_000), 'hour'],
			[String(86_400_000), 'day'],
			[String(7 * 86_400_000), 'week'],
			[String(30 * 86_400_000), 'month'],
			['-1', 'forever'],
		].map(([value, key]) => ({ value, label: t(`kafka.create.retention.${key}`) })),
	);

	const whole = (v: string, min: number, max: number): boolean => /^\d+$/.test(v.trim()) && Number(v) >= min && Number(v) <= max;
	const nameError = computed(() => {
		const n = name.value.trim();
		if (!n) return '';
		if (!TOPIC_NAME.test(n) || n === '.' || n === '..') return t('kafka.create.invalidName');
		if (props.topics.some(x => x.name === n)) return t('kafka.create.exists');
		if (props.topics.some(x => x.name.replace(/\./g, '_') === n.replace(/\./g, '_'))) return t('kafka.create.collides');
		return '';
	});
	const replicationError = computed(() => (props.brokers && Number(replication.value) > props.brokers ? t('kafka.create.tooFewBrokers', { n: props.brokers }, props.brokers) : ''));
	const valid = computed(() => !!name.value.trim() && !nameError.value && whole(partitions.value, 1, 10_000) && whole(replication.value, 1, 32) && !replicationError.value);

	const busy = ref<boolean>(false);
	const error = ref<string>('');
	async function create(): Promise<void> {
		if (!valid.value || busy.value) return;
		busy.value = true;
		error.value = '';
		const n = name.value.trim();
		try {
			await window.api.connections.kafka(props.connection.id, {
				op: 'createTopic',
				name: n,
				partitions: Number(partitions.value),
				replicationFactor: Number(replication.value),
				retentionMs: retention.value === DEFAULT ? null : Number(retention.value),
				cleanupPolicy: policy.value,
			});
			showToast(t('kafka.create.done', { name: n }), 'success', 2500);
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
	<UiDialog ref="dialog" :title="t('kafka.create.title')" :close-label="t('kafka.cancel')" width="max-w-lg" @close="emit('close')">
		<form class="flex flex-col gap-4" @submit.prevent="create">
			<label class="block">
				<span class="field-label">{{ t('kafka.columns.topic') }}</span>
				<input v-model="name" class="field-input font-mono text-xs" spellcheck="false" placeholder="orders.shipped" :aria-invalid="!!nameError" autofocus />
				<p v-if="nameError" class="field-error">{{ nameError }}</p>
			</label>
			<div class="grid grid-cols-2 gap-3">
				<label class="block">
					<span class="field-label">{{ t('kafka.columns.partitions') }}</span>
					<input v-model="partitions" class="field-input text-xs tabular-nums" inputmode="numeric" :aria-invalid="!whole(partitions, 1, 10_000)" />
				</label>
				<label class="block">
					<span class="field-label">{{ t('kafka.create.replication') }}</span>
					<input v-model="replication" class="field-input text-xs tabular-nums" inputmode="numeric" :aria-invalid="!whole(replication, 1, 32) || !!replicationError" />
				</label>
			</div>
			<p v-if="replicationError" class="field-error -mt-2">{{ replicationError }}</p>
			<p class="-mt-2 text-xs text-zinc-500">{{ t('kafka.create.partitionsHint') }}</p>

			<fieldset>
				<legend class="field-label">{{ t('kafka.create.policy') }}</legend>
				<div class="grid grid-cols-2 gap-1.5">
					<label v-for="p in ['delete', 'compact'] as const" :key="p" class="type-option" :class="{ chosen: policy === p }">
						<input v-model="policy" type="radio" :value="p" class="sr-only" />
						<span class="font-medium text-zinc-900">{{ p }}</span>
					</label>
				</div>
				<p class="mt-1.5 text-xs text-zinc-500">{{ t(`kafka.create.policies.${policy}`) }}</p>
			</fieldset>
			<div>
				<span class="field-label">{{ t('kafka.columns.retention') }}</span>
				<UiSelect v-model="retention" variant="field" block :options="retentionOptions" :label="t('kafka.columns.retention')" />
			</div>
			<p v-if="error" class="field-error">{{ error }}</p>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('kafka.cancel') }}</button>
			<button type="button" class="btn-primary" :disabled="!valid || busy" @click="create">{{ t('kafka.create.submit') }}</button>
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
