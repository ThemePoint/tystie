<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Copy, Pencil } from 'lucide-vue-next';
	import UiSelect from '../ui/UiSelect.vue';
	import UiCodeView from '../ui/UiCodeView.vue';
	import DocumentEditor from './DocumentEditor.vue';
	import { decode, VALUE_FORMATS, type Decoded, type ValueFormat } from './valueFormats';
	import { encode, writable } from './valueEncode';
	import { shortcut } from '../../keys';

	/**
	 * A serialized or binary value, read as a format (detected, or picked), below the field.
	 * `editable`: the decoded content can be changed and is written back in the same format (`save` with the new stored value).
	 * `initialFormat`: the format picked at first, when the caller knows better than detection (8 bytes that are valid text).
	 */
	const props = defineProps<{ value: string; editable?: boolean; initialFormat?: ValueFormat }>();
	const emit = defineEmits<{ save: [value: string] }>();
	const { t } = useI18n();

	const editing = ref<boolean>(false);
	const draft = ref<string>('');
	const saveError = ref<string>('');
	/** Written back only in a format that can be (not Java, pickle or a hex dump). */
	const canEdit = computed(() => props.editable && !!decoded.value && writable(decoded.value.formats) && decoded.value.formats.some(f => f !== 'text' && f !== 'json') && !decoded.value.text.includes('\n… '));
	function startEdit(): void {
		if (!decoded.value) return;
		draft.value = decoded.value.text;
		saveError.value = '';
		editing.value = true;
	}
	async function save(): Promise<void> {
		if (!decoded.value) return;
		try {
			const next = await encode(draft.value, decoded.value.formats);
			editing.value = false;
			if (next !== props.value) emit('save', next);
		} catch (err) {
			saveError.value = (err as Error).message;
		}
	}
	watch(
		() => props.value,
		() => (editing.value = false),
	);

	const format = ref<ValueFormat>(props.initialFormat ?? 'auto');
	const decoded = ref<Decoded | null>(null);
	const error = ref<string>('');
	watch(
		() => [props.value, format.value] as const,
		async ([value, chosen]) => {
			try {
				const result = await decode(value, chosen);
				// Only the latest answer counts (gzip decodes asynchronously).
				if (value !== props.value || chosen !== format.value) return;
				decoded.value = result;
				error.value = '';
			} catch (err) {
				if (value !== props.value || chosen !== format.value) return;
				decoded.value = null;
				error.value = t('data.decode.failed', { format: t(`data.decode.formats.${chosen}`), error: (err as Error).message });
			}
		},
		{ immediate: true },
	);
	const detected = computed(() => (decoded.value ? decoded.value.formats.map(f => t(`data.decode.formats.${f}`)).join(' → ') : ''));
	const options = computed(() => VALUE_FORMATS.map(f => ({ value: f, label: f === 'auto' ? t('data.decode.auto') : t(`data.decode.formats.${f}`) })));
	const copy = (): void => void (decoded.value && navigator.clipboard.writeText(decoded.value.text));
</script>

<template>
	<div class="mt-1.5 overflow-hidden rounded-md border border-zinc-200">
		<div class="flex h-8 items-center gap-2 border-b border-zinc-100 bg-zinc-50 pr-1 pl-2.5 text-[11px] text-zinc-500">
			<span class="font-medium text-zinc-600">{{ t('data.decode.title') }}</span>
			<span v-if="format === 'auto' && detected" class="truncate">{{ t('data.decode.detected', { format: detected }) }}</span>
			<span class="ml-auto" />
			<button v-if="canEdit && !editing" type="button" class="flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium text-zinc-600 hover:bg-zinc-200/60 hover:text-zinc-900" @click="startEdit"
				><Pencil class="size-3" />{{ t('data.decode.edit') }}</button
			>
			<UiSelect v-if="!editing" v-model="format" :options="options" :label="t('data.decode.format')" align="right" variant="quiet" />
			<button type="button" class="grid size-6 place-items-center rounded text-zinc-400 hover:bg-zinc-200/60 hover:text-zinc-800 disabled:opacity-40" :disabled="!decoded" :title="t('data.decode.copy')" @click="copy">
				<Copy class="size-3.5" />
			</button>
		</div>
		<p v-if="error" class="px-2.5 py-2 text-xs text-rose-600">{{ error }}</p>
		<template v-else-if="editing">
			<DocumentEditor v-model="draft" @save="save" @cancel="editing = false" />
			<p v-if="saveError" class="border-t border-zinc-100 px-2.5 py-1.5 text-xs text-rose-600">{{ saveError }}</p>
			<div class="flex items-center gap-2 border-t border-zinc-100 bg-zinc-50 px-2.5 py-1.5 text-[11px] text-zinc-500">
				<span class="mr-auto truncate">{{ t('data.decode.writesAs', { format: detected }) }}</span>
				<button type="button" class="rounded px-2 py-1 hover:bg-zinc-200/60 hover:text-zinc-900" @click="editing = false">{{ t('data.decode.cancel') }}</button>
				<button type="button" class="shrink-0 rounded bg-zinc-900 px-2 py-1 font-medium text-white hover:bg-zinc-700" :title="shortcut('Mod-Enter')" @click="save">{{ t('data.decode.save') }}</button>
			</div>
		</template>
		<UiCodeView v-else-if="decoded" :text="decoded.text" :language="decoded.language" fit :max-height="360" />
	</div>
</template>
