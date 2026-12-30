<script setup lang="ts">
	import { computed, reactive, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ClipboardCopy, FolderOpen } from 'lucide-vue-next';
	import { BACKUP_FORMATS, BACKUP_OPTIONS, backupFamily, backupFileName, type BackupContent, type BackupFormat, type BackupOption, type BackupRequest, type BackupScope, type CommandPreview, type TableRef } from '../../../shared/backup';
	import UiDialog from '../ui/UiDialog.vue';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import IssueList from './IssueList.vue';
	import JobStatus from './JobStatus.vue';
	import { useBackupJob } from './useBackupJob';
	import { useExplorer } from '../../composables/useExplorer';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { cleanError } from '../query/useStatementRunner';

	/** Backs up a database, schemas or tables with the database's own dump tool (run by main). */
	const props = defineProps<{ connectionId: string; scope: BackupScope; schemas: string[]; tables: TableRef[] }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const job = useBackupJob();

	const connection = computed(() => explorer.connections.value.find(c => c.id === props.connectionId));
	const family = computed(() => (connection.value ? backupFamily(connection.value.engine) : null));
	const live = computed(() => explorer.statusOf(props.connectionId) === 'connected' || family.value === 'sqlite');
	const schemaList = computed(() => explorer.schemas.get(props.connectionId) ?? []);

	const scope = ref<BackupScope>(family.value === 'mysql' && !connection.value?.database && props.scope === 'database' ? 'schemas' : props.scope);
	const pickedSchemas = ref<Set<string>>(new Set(props.schemas));
	const tableKey = (x: TableRef): string => `${x.schema}\u0001${x.table}`;
	const pickedTables = ref<Set<string>>(new Set(props.tables.map(tableKey)));
	const format = ref<BackupFormat>(BACKUP_FORMATS[family.value ?? 'postgres'][0]);
	const content = ref<BackupContent>('both');
	const options = reactive<Partial<Record<BackupOption, boolean>>>(Object.fromEntries((BACKUP_OPTIONS[family.value ?? 'postgres'] ?? []).map(o => [o.id, o.default])));
	const file = ref<string>('');
	const filter = ref<string>('');
	const preview = ref<CommandPreview | null>(null);
	const error = ref<string>('');

	const scopes = computed<{ value: BackupScope; label: string }[]>(() => {
		const f = family.value;
		const c = connection.value;
		if (f === 'sqlite') return [{ value: 'database', label: t('backup.scope.database') }];
		const db = f === 'mongodb' ? t('backup.scope.server') : t('backup.scope.databaseNamed', { name: c?.database || 'postgres' });
		return [
			...(f !== 'mysql' || c?.database ? [{ value: 'database' as const, label: db }] : []),
			{ value: 'schemas', label: t(f === 'postgres' ? 'backup.scope.schemas' : 'backup.scope.databases') },
			{ value: 'tables', label: t(f === 'mongodb' ? 'backup.scope.collections' : 'backup.scope.tables') },
		];
	});
	const formats = computed(() => BACKUP_FORMATS[family.value ?? 'postgres'].map(value => ({ value, label: t(`backup.format.${value}`) })));
	const contents = computed(() => (['both', 'schema', 'data'] as const).map(value => ({ value, label: t(`backup.content.${value}`) })));
	const shownOptions = computed(() => (BACKUP_OPTIONS[family.value ?? 'postgres'] ?? []).filter(o => !o.formats || o.formats.includes(format.value)));

	const matches = (name: string): boolean => !filter.value || name.toLowerCase().includes(filter.value.toLowerCase());
	const tableGroups = computed(() => schemaList.value.map(s => ({ schema: s.name, tables: s.tables.filter(x => x.kind === 'table' && (matches(x.name) || matches(s.name))).map(x => x.name) })).filter(g => g.tables.length));
	const toggle = (set: Set<string>, key: string, on: boolean): void => {
		if (on) set.add(key);
		else set.delete(key);
	};
	const selectAll = (on: boolean): void => {
		if (scope.value === 'schemas') for (const s of schemaList.value.filter(x => matches(x.name))) toggle(pickedSchemas.value, s.name, on);
		else for (const g of tableGroups.value) for (const x of g.tables) toggle(pickedTables.value, tableKey({ schema: g.schema, table: x }), on);
	};
	const count = computed(() => (scope.value === 'schemas' ? pickedSchemas.value.size : scope.value === 'tables' ? pickedTables.value.size : 0));

	const baseName = computed(() => {
		const c = connection.value;
		if (scope.value === 'schemas' && pickedSchemas.value.size === 1) return [...pickedSchemas.value][0];
		if (scope.value === 'tables' && pickedTables.value.size === 1) return [...pickedTables.value][0].split('\u0001')[1];
		return c?.database || c?.name || 'backup';
	});
	const suggested = computed(() => backupFileName(baseName.value, format.value, !!options.gzip));

	const request = (): BackupRequest => ({
		connectionId: props.connectionId,
		scope: scope.value,
		schemas: scope.value === 'schemas' ? [...pickedSchemas.value] : [],
		tables:
			scope.value === 'tables'
				? [...pickedTables.value].map(k => {
						const [schema, table] = k.split('\u0001');
						return { schema, table };
					})
				: [],
		format: format.value,
		content: content.value,
		options: { ...options },
		file: file.value || `/${suggested.value}`,
	});

	let timer: ReturnType<typeof setTimeout> | undefined;
	watch(
		[scope, pickedSchemas, pickedTables, format, content, options, file, live],
		() => {
			clearTimeout(timer);
			if (!live.value) return void (preview.value = null);
			timer = setTimeout(async () => {
				try {
					preview.value = await window.api.backup.preview(request());
					error.value = '';
				} catch (err) {
					preview.value = null;
					error.value = cleanError(err);
				}
			}, 200);
		},
		{ immediate: true, deep: true },
	);

	async function chooseFile(): Promise<void> {
		const picked = await window.api.backup.pickTarget(file.value ? file.value.split(/[\\/]/).pop() || suggested.value : suggested.value);
		if (picked) file.value = picked;
	}

	const canStart = computed(() => live.value && !!file.value && !!preview.value && !preview.value.problems.length && !job.running.value);
	async function start(): Promise<void> {
		if (!canStart.value) return;
		error.value = '';
		try {
			await job.start(() => window.api.backup.start(request()));
		} catch (err) {
			error.value = cleanError(err);
		}
	}
	const copy = (): Promise<boolean> => copyToClipboard(preview.value?.command ?? '');
</script>

<template>
	<UiDialog ref="dialog" :title="t('backup.backupTitle')" :close-label="t('backup.close')" width="max-w-2xl" @close="emit('close')">
		<form id="backup-form" class="flex flex-col gap-4" @submit.prevent="start">
			<p class="text-zinc-600">
				<span class="font-medium text-zinc-900">{{ connection?.name }}</span>
				<span v-if="connection?.database" class="text-zinc-500"> · {{ connection.database }}</span>
			</p>
			<p v-if="!live" class="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{{ t('backup.notConnected') }}</p>

			<fieldset :disabled="job.running.value" class="flex flex-col gap-4">
				<div class="grid grid-cols-3 gap-3">
					<div>
						<span class="field-label">{{ t('backup.scope.label') }}</span>
						<UiSelect v-model="scope" :options="scopes" :label="t('backup.scope.label')" block />
					</div>
					<div>
						<span class="field-label">{{ t('backup.format.label') }}</span>
						<UiSelect v-model="format" :options="formats" :label="t('backup.format.label')" block />
					</div>
					<div v-if="family !== 'sqlite' && family !== 'mongodb'">
						<span class="field-label">{{ t('backup.content.label') }}</span>
						<UiSelect v-model="content" :options="contents" :label="t('backup.content.label')" block />
					</div>
				</div>
				<p v-if="family === 'postgres'" class="-mt-2 text-xs text-zinc-500">{{ t(format === 'custom' ? 'backup.format.customHint' : 'backup.format.plainHint') }}</p>

				<div v-if="scope !== 'database'" class="rounded-lg border border-zinc-200">
					<div class="flex items-center gap-2 border-b border-zinc-100 px-2 py-1.5">
						<input v-model="filter" class="h-7 min-w-0 flex-1 bg-transparent px-1 text-xs outline-none" :placeholder="t('backup.scope.filter')" spellcheck="false" />
						<span class="text-xs text-zinc-500">{{ t('backup.scope.selected', { n: count }) }}</span>
						<button type="button" class="text-xs text-zinc-500 hover:text-zinc-900" @click="selectAll(true)">{{ t('backup.scope.all') }}</button>
						<button type="button" class="text-xs text-zinc-500 hover:text-zinc-900" @click="selectAll(false)">{{ t('backup.scope.none') }}</button>
					</div>
					<div class="max-h-48 overflow-y-auto px-2 py-1">
						<template v-if="scope === 'schemas'">
							<label v-for="s in schemaList.filter(x => matches(x.name))" :key="s.name" class="flex h-7 items-center gap-2 text-xs">
								<UiCheckbox :model-value="pickedSchemas.has(s.name)" @update:model-value="on => toggle(pickedSchemas, s.name, on)" />
								<span class="truncate font-mono">{{ s.name }}</span>
								<span class="ml-auto text-zinc-400">{{ s.tables.length }}</span>
							</label>
						</template>
						<template v-else>
							<div v-for="g in tableGroups" :key="g.schema">
								<div v-if="tableGroups.length > 1 || family !== 'sqlite'" class="pt-1.5 pb-0.5 text-[11px] font-medium text-zinc-500">{{ g.schema }}</div>
								<label v-for="name in g.tables" :key="name" class="flex h-7 items-center gap-2 pl-2 text-xs">
									<UiCheckbox :model-value="pickedTables.has(tableKey({ schema: g.schema, table: name }))" @update:model-value="on => toggle(pickedTables, tableKey({ schema: g.schema, table: name }), on)" />
									<span class="truncate font-mono">{{ name }}</span>
								</label>
							</div>
						</template>
					</div>
					<p v-if="scope === 'tables' && family !== 'postgres'" class="border-t border-zinc-100 px-3 py-1.5 text-[11px] text-zinc-500">{{ t('backup.scope.oneDatabase') }}</p>
				</div>

				<div v-if="shownOptions.length">
					<span class="field-label">{{ t('backup.options.label') }}</span>
					<div class="grid grid-cols-2 gap-x-4 gap-y-1.5">
						<label v-for="o in shownOptions" :key="o.id" class="flex items-center gap-2 text-xs text-zinc-700">
							<UiCheckbox :model-value="!!options[o.id]" @update:model-value="on => (options[o.id] = on)" />
							<span>{{ t(`backup.options.${o.id}`) }}</span>
						</label>
					</div>
				</div>

				<div>
					<span class="field-label">{{ t('backup.file.label') }}</span>
					<div class="flex gap-2">
						<input :value="file" readonly class="field-input min-w-0 flex-1 font-mono text-xs" :placeholder="t('backup.file.none')" data-selectable @click="chooseFile" />
						<button type="button" class="btn-secondary shrink-0" @click="chooseFile"><FolderOpen class="size-4" /> {{ t('backup.file.choose') }}</button>
					</div>
				</div>
			</fieldset>

			<div v-if="preview?.command">
				<div class="mb-1.5 flex items-center">
					<span class="field-label mb-0">{{ t('backup.command') }}</span>
					<button type="button" class="ml-auto inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-900" @click="copy"><ClipboardCopy class="size-3.5" /> {{ t('backup.copy') }}</button>
				</div>
				<pre class="max-h-32 overflow-auto rounded-lg border border-zinc-200 bg-zinc-50 p-3 font-mono text-[11px] leading-5 break-all whitespace-pre-wrap text-zinc-800" data-selectable>{{ preview.command }}</pre>
				<p class="mt-1 text-[11px] text-zinc-500">{{ t('backup.commandHint') }}</p>
			</div>
			<IssueList v-if="preview" :problems="preview.problems" :notes="preview.notes" @settings="dialog?.close()" />
			<JobStatus v-if="job.jobId.value && job.jobId.value !== '\u0000pending'" kind="backup" :progress="job.progress.value" :end="job.end.value" />
			<p v-if="error" class="field-error" data-selectable>{{ error }}</p>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t(job.end.value ? 'backup.close' : 'backup.cancel') }}</button>
			<button v-if="job.running.value" type="button" class="btn-danger" @click="job.cancel()">{{ t('backup.stop') }}</button>
			<button v-else type="submit" form="backup-form" class="btn-primary" :disabled="!canStart">{{ t('backup.start') }}</button>
		</template>
	</UiDialog>
</template>
