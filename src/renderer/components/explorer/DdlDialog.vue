<script setup lang="ts">
	import { isProtected } from '../../composables/useEnvironments';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { dialectOf } from '../../../shared/platforms';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ClipboardCopy, TriangleAlert } from 'lucide-vue-next';
	import UiDialog from '../ui/UiDialog.vue';
	import type { DdlAction } from '../../../shared/ddl';
	import { useExplorer } from '../../composables/useExplorer';
	import { useTabs } from '../../composables/useTabs';
	import { useColumnCache } from '../query/columnCache';
	import { cleanError } from '../query/useStatementRunner';

	/** Rename, truncate or drop a table or view: shows the exact statement, runs it after confirmation. */
	const props = defineProps<{ connectionId: string; action: DdlAction }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const tabs = useTabs();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const connection = computed(() => explorer.connections.value.find(c => c.id === props.connectionId));
	const production = computed(() => isProtected(connection.value));
	const kindLabel = computed(() => t(`ddl.kind.${props.action.kind === 'table' ? 'table' : 'view'}`));
	const newName = ref<string>(props.action.table);
	const cascade = ref<boolean>(false);
	const typed = ref<string>('');
	const sql = ref<string>('');
	const previewError = ref<string>('');
	const error = ref<string>('');
	const busy = ref<boolean>(false);
	const destructive = computed(() => props.action.action !== 'rename');
	/** Production asks for the name to be typed; elsewhere a click is enough. */
	const confirmed = computed(() => !production.value || typed.value.trim() === props.action.table);

	const current = (): DdlAction => ({ ...props.action, ...(props.action.action === 'rename' ? { newName: newName.value } : {}), ...(cascade.value ? { cascade: true } : {}) });
	let previewTimer: ReturnType<typeof setTimeout> | undefined;
	watch(
		[newName, cascade],
		() => {
			clearTimeout(previewTimer);
			previewTimer = setTimeout(async () => {
				try {
					sql.value = await window.api.connections.ddl(props.connectionId, current(), false);
					previewError.value = '';
				} catch (err) {
					sql.value = '';
					previewError.value = cleanError(err);
				}
			}, 150);
		},
		{ immediate: true },
	);

	async function submit(): Promise<void> {
		if (!sql.value || !confirmed.value || busy.value) return;
		busy.value = true;
		error.value = '';
		const { schema, table } = props.action;
		try {
			await window.api.connections.ddl(props.connectionId, current(), true);
			useColumnCache().delete(props.connectionId);
			const key = `t:${props.connectionId}|${schema}|${table}`;
			const wasOpen = tabs.tabs.value.some(tab => tab.key === key);
			if (props.action.action !== 'truncate') tabs.close([key]);
			await explorer.refresh(props.connectionId);
			if (props.action.action === 'rename' && wasOpen) explorer.selectTable({ connectionId: props.connectionId, schema, table: newName.value.trim() });
			dialog.value?.close();
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
	}
	const copy = (): Promise<boolean> => copyToClipboard(sql.value);
	/** Vector databases: how many entries emptying or deleting a collection takes with it, counted first. */
	const entries = ref<number | null>(null);
	if (connection.value && dialectOf(connection.value.engine) === 'vector' && destructive.value)
		window.api.connections
			.tableCount(props.connectionId, props.action.schema, props.action.table)
			.then(n => (entries.value = n))
			.catch(() => (entries.value = null));
</script>

<template>
	<UiDialog ref="dialog" :title="t(`ddl.title.${action.action}`, { kind: kindLabel })" :close-label="t('ddl.cancel')" width="max-w-xl" @close="emit('close')">
		<form id="ddl-form" class="flex flex-col gap-4" @submit.prevent="submit">
			<p class="text-zinc-600">
				{{ t(`ddl.explain.${action.action}`, { kind: kindLabel }) }}
				<span class="font-mono text-zinc-900">{{ action.schema && (connection && dialectOf(connection.engine)) !== 'sqlite' ? `${action.schema}.` : '' }}{{ action.table }}</span>
				<template v-if="entries !== null">{{ ' ' + t('vector.ddlCount', { n: entries.toLocaleString() }, entries) }}</template>
			</p>
			<label v-if="action.action === 'rename'" class="block">
				<span class="field-label">{{ t('ddl.newName') }}</span>
				<input v-model="newName" class="field-input font-mono" spellcheck="false" maxlength="128" autofocus @focus="($event.target as HTMLInputElement).select()" />
			</label>
			<label v-if="(connection && dialectOf(connection.engine)) === 'postgres' && action.action !== 'rename'" class="flex items-start gap-2 text-xs text-zinc-600">
				<UiCheckbox v-model="cascade" class="mt-px" />
				<span>{{ t('ddl.cascade') }}</span>
			</label>

			<div>
				<div class="mb-1.5 flex items-center">
					<span class="field-label mb-0">{{ t('ddl.statement') }}</span>
					<button type="button" class="ml-auto inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-900" :disabled="!sql" @click="copy"><ClipboardCopy class="size-3.5" /> {{ t('ddl.copy') }}</button>
				</div>
				<pre class="overflow-auto rounded-lg border border-zinc-200 bg-zinc-50 p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-zinc-800" data-selectable>{{ sql || '…' }}</pre>
				<p v-if="previewError" class="field-error">{{ previewError }}</p>
			</div>

			<div v-if="production" class="flex flex-col gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700">
				<p class="flex items-start gap-2"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('ddl.production', { name: connection?.name ?? '' }) }}</p>
				<label class="block">
					<span class="mb-1 block">{{ t('ddl.typeName', { name: action.table }) }}</span>
					<input v-model="typed" class="field-input bg-white font-mono" spellcheck="false" :placeholder="action.table" />
				</label>
			</div>
			<p v-else-if="destructive" class="text-xs text-zinc-500">{{ t('ddl.irreversible') }}</p>
			<p v-if="error" class="field-error" data-selectable>{{ error }}</p>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('ddl.cancel') }}</button>
			<button type="submit" form="ddl-form" :class="destructive || production ? 'btn-danger' : 'btn-primary'" :disabled="!sql || !confirmed || busy">
				{{ busy ? t('ddl.running') : t(`ddl.run.${action.action}`) }}
			</button>
		</template>
	</UiDialog>
</template>
