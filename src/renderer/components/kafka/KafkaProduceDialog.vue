<script setup lang="ts">
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Plus, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { PRODUCE_MAX_BYTES } from '../../../shared/kafka';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { shortcut } from '../../keys';

	/**
	 * Writes one message to a topic: key (optional, picks the partition unless one is chosen), value
	 * (checked when it is meant to be JSON) and headers. An empty value can be sent as a tombstone.
	 */
	const props = defineProps<{ connection: Connection; topic: string; partitions: number }>();
	const emit = defineEmits<{ close: []; sent: [] }>();
	const { t } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const key = ref<string>('');
	const value = ref<string>('{\n  \n}');
	const json = ref<boolean>(true);
	const tombstone = ref<boolean>(false);
	const AUTO = 'auto';
	const partition = ref<string>(AUTO);
	const partitionOptions = computed(() => [{ value: AUTO, label: t('kafka.produce.byKey') }, ...Array.from({ length: props.partitions }, (_, i) => ({ value: String(i), label: t('kafka.browse.partitionN', { n: i }) }))]);
	type Header = { key: string; value: string };
	const headers = ref<Header[]>([]);

	const valueError = computed(() => {
		const size = new TextEncoder().encode(key.value + (tombstone.value ? '' : value.value) + headers.value.map(h => h.key + h.value).join('')).length;
		if (size > PRODUCE_MAX_BYTES) return t('kafka.produce.tooLarge');
		if (tombstone.value || !json.value || !value.value.trim()) return '';
		try {
			JSON.parse(value.value);
			return '';
		} catch (err) {
			return t('kafka.produce.invalidJson', { message: (err as Error).message });
		}
	});

	const busy = ref<boolean>(false);
	const error = ref<string>('');
	async function send(): Promise<void> {
		if (busy.value || valueError.value) return;
		busy.value = true;
		error.value = '';
		try {
			const result = await window.api.connections.kafka(props.connection.id, {
				op: 'produce',
				topic: props.topic,
				partition: partition.value === AUTO ? null : Number(partition.value),
				key: key.value === '' ? null : key.value,
				value: tombstone.value ? null : value.value,
				headers: headers.value.filter(h => h.key.trim()).map(h => ({ key: h.key.trim(), value: h.value })),
			});
			if (result.op === 'produce') showToast(t('kafka.produce.done', { partition: result.partition, offset: result.offset }), 'success', 3000);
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
	<UiDialog ref="dialog" :title="t('kafka.produce.title', { topic })" :close-label="t('kafka.cancel')" width="max-w-2xl" @close="emit('close')">
		<form class="flex flex-col gap-4" @submit.prevent="send">
			<div class="grid grid-cols-[1fr_12rem] gap-3">
				<label class="block">
					<span class="field-label">{{ t('kafka.browse.key') }}</span>
					<input v-model="key" class="field-input font-mono text-xs" spellcheck="false" :placeholder="t('kafka.produce.keyPlaceholder')" />
				</label>
				<div>
					<span class="field-label">{{ t('kafka.browse.partition') }}</span>
					<UiSelect v-model="partition" variant="field" block :options="partitionOptions" :label="t('kafka.browse.partition')" />
				</div>
			</div>

			<div>
				<div class="mb-1.5 flex items-center justify-between">
					<span class="field-label mb-0">{{ t('kafka.produce.value') }}</span>
					<span class="flex items-center gap-4 text-xs text-zinc-600">
						<label class="flex items-center gap-1.5"><UiCheckbox v-model="json" :label="t('kafka.produce.json')" :disabled="tombstone" />{{ t('kafka.produce.json') }}</label>
						<label class="flex items-center gap-1.5"><UiCheckbox v-model="tombstone" :label="t('kafka.produce.tombstone')" />{{ t('kafka.produce.tombstone') }}</label>
					</span>
				</div>
				<textarea v-if="!tombstone" v-model="value" rows="10" spellcheck="false" class="field-input h-auto resize-y py-2 font-mono text-xs leading-relaxed" :aria-invalid="!!valueError" autofocus @keydown.meta.enter.prevent="send" />
				<p v-else class="rounded-md bg-zinc-50 px-3 py-2 text-xs text-zinc-600">{{ t('kafka.produce.tombstoneHint') }}</p>
				<p v-if="valueError" class="field-error">{{ valueError }}</p>
			</div>

			<div>
				<div class="mb-1.5 flex items-center justify-between">
					<span class="field-label mb-0">{{ t('kafka.produce.headers') }}</span>
					<button type="button" class="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900" @click="headers.push({ key: '', value: '' })">
						<Plus class="size-3" />{{ t('kafka.produce.addHeader') }}
					</button>
				</div>
				<p v-if="!headers.length" class="text-xs text-zinc-400">{{ t('kafka.produce.noHeaders') }}</p>
				<div v-for="(h, i) in headers" :key="i" class="mb-1.5 flex items-center gap-2">
					<input v-model="h.key" class="field-input h-8 w-44 font-mono text-xs" spellcheck="false" :placeholder="t('kafka.produce.headerName')" />
					<input v-model="h.value" class="field-input h-8 flex-1 font-mono text-xs" spellcheck="false" :placeholder="t('kafka.produce.headerValue')" />
					<button type="button" class="grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800" :title="t('kafka.produce.removeHeader')" @click="headers.splice(i, 1)"
						><X class="size-3.5"
					/></button>
				</div>
			</div>
			<p v-if="error" class="field-error">{{ error }}</p>
		</form>
		<template #footer>
			<span class="mr-auto text-xs text-zinc-400"
				><kbd class="font-mono">{{ shortcut('Mod-Return') }}</kbd> {{ t('kafka.produce.send') }}</span
			>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('kafka.cancel') }}</button>
			<button type="button" class="btn-primary" :disabled="busy || !!valueError" @click="send">{{ busy ? t('kafka.produce.sending') : t('kafka.produce.send') }}</button>
		</template>
	</UiDialog>
</template>
