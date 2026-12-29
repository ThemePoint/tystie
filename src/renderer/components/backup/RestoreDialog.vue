<script setup lang="ts">
	import { computed, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ClipboardCopy, FileArchive, FolderOpen, Lock, TriangleAlert } from 'lucide-vue-next';
	import { backupFamily, type BackupFileInfo, type CommandPreview, type RestoreRequest } from '../../../shared/backup';
	import UiDialog from '../ui/UiDialog.vue';
	import UiCheckbox from '../ui/UiCheckbox.vue';
	import IssueList from './IssueList.vue';
	import JobStatus from './JobStatus.vue';
	import { useBackupJob } from './useBackupJob';
	import { useExplorer } from '../../composables/useExplorer';
	import { useConfirm } from '../../composables/useConfirm';
	import { isProtected } from '../../composables/useEnvironments';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { formatBytes } from '../../format';
	import { cleanError } from '../query/useStatementRunner';

	/** Restores a backup file into a database of the connection, after a confirmation. */
	const props = defineProps<{ connectionId: string; database?: string }>();
	const emit = defineEmits<{ close: [] }>();
	const { t } = useI18n();
	const explorer = useExplorer();
	const { confirm } = useConfirm();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const job = useBackupJob();

	const connection = computed(() => explorer.connections.value.find(c => c.id === props.connectionId));
	const family = computed(() => (connection.value ? backupFamily(connection.value.engine) : null));
	const live = computed(() => explorer.statusOf(props.connectionId) === 'connected' || family.value === 'sqlite');
	const readOnly = computed(() => !!connection.value?.readOnly);
	const production = computed(() => isProtected(connection.value));

	const file = ref<string>('');
	const info = ref<BackupFileInfo | null>(null);
	const databases = ref<string[]>([]);
	const database = ref<string>(props.database ?? (family.value === 'mongodb' ? '' : (connection.value?.database ?? '')));
	const createDatabase = ref<boolean>(false);
	const clean = ref<boolean>(false);
	const singleTransaction = ref<boolean>(false);
	const noOwner = ref<boolean>(true);
	const typed = ref<string>('');
	const preview = ref<CommandPreview | null>(null);
	const error = ref<string>('');

	const archive = computed(() => info.value?.kind === 'pg-custom' || info.value?.kind === 'pg-directory');
	const missing = computed(() => !!database.value && databases.value.length > 0 && !databases.value.includes(database.value));
	/** What the confirmation names: the target database, or the file for SQLite. */
	const targetName = computed(() => (family.value === 'sqlite' ? (connection.value?.name ?? '') : database.value || connection.value?.name || ''));
	const confirmed = computed(() => !production.value || typed.value.trim() === targetName.value);

	onMounted(async () => {
		if (!live.value || family.value === 'sqlite') return;
		databases.value = await window.api.backup.databases(props.connectionId).catch(() => []);
	});

	async function chooseFile(): Promise<void> {
		const picked = await window.api.backup.pickSource();
		if (!picked) return;
		file.value = picked;
		error.value = '';
		try {
			info.value = await window.api.backup.inspect(picked);
			// A database of the same name as in the backup is the likely target, when there is one.
			const source = info.value.sourceDatabase;
			if (!props.database && source && databases.value.includes(source) && family.value !== 'mongodb') database.value = source;
		} catch (err) {
			info.value = null;
			error.value = cleanError(err);
		}
	}

	const request = (): RestoreRequest => ({
		connectionId: props.connectionId,
		file: file.value,
		database: family.value === 'sqlite' ? '' : database.value.trim(),
		createDatabase: createDatabase.value,
		clean: clean.value,
		singleTransaction: singleTransaction.value,
		noOwner: noOwner.value,
	});

	let timer: ReturnType<typeof setTimeout> | undefined;
	watch(
		[file, database, createDatabase, clean, singleTransaction, noOwner, info],
		() => {
			clearTimeout(timer);
			if (!file.value || !info.value || (!live.value && family.value !== 'sqlite')) return void (preview.value = null);
			timer = setTimeout(async () => {
				try {
					preview.value = await window.api.backup.restorePreview(request());
					error.value = '';
				} catch (err) {
					preview.value = null;
					error.value = cleanError(err);
				}
			}, 200);
		},
		{ immediate: true },
	);

	const canStart = computed(() => live.value && !readOnly.value && !!preview.value && !preview.value.problems.length && confirmed.value && !job.running.value && job.end.value?.status !== 'done');

	async function start(): Promise<void> {
		if (!canStart.value) return;
		// Always asked; protected environments also had the name typed.
		const ok = await confirm({
			title: t('backup.restore.confirmTitle', { name: targetName.value }),
			message: t('backup.restore.confirmMessage', { target: family.value === 'sqlite' ? (connection.value?.filePath ?? '') : database.value || t('backup.restore.targetAsInFile'), name: connection.value?.name ?? '' }),
			confirmLabel: t('backup.restore.confirm'),
			cancelLabel: t('backup.cancel'),
			destructive: true,
		});
		if (!ok) return;
		error.value = '';
		try {
			await job.start(() => window.api.backup.restore(request()));
		} catch (err) {
			error.value = cleanError(err);
		}
	}

	// The tree shows what the restore created; SQLite was closed for it and connects again.
	watch(
		() => job.end.value,
		async end => {
			if (end?.status !== 'done') return;
			if (family.value === 'sqlite') await explorer.connect(props.connectionId);
			else await explorer.refresh(props.connectionId);
		},
	);

	const copy = (): Promise<boolean> => copyToClipboard(preview.value?.command ?? '');
	const cleanLabel = computed(() => t(family.value === 'mysql' ? 'backup.restore.cleanMysql' : family.value === 'mongodb' ? 'backup.restore.cleanMongo' : 'backup.restore.clean'));
</script>

<template>
	<UiDialog ref="dialog" :title="t('backup.restoreTitle')" :close-label="t('backup.close')" width="max-w-2xl" @close="emit('close')">
		<form id="restore-form" class="flex flex-col gap-4" @submit.prevent="start">
			<p class="text-zinc-600">
				<span class="font-medium text-zinc-900">{{ connection?.name }}</span>
			</p>
			<p v-if="readOnly" class="flex items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-700"><Lock class="size-3.5 shrink-0" /> {{ t('backup.restore.readOnly') }}</p>
			<p v-else-if="!live" class="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{{ t('backup.notConnected') }}</p>

			<fieldset :disabled="job.running.value || readOnly" class="flex flex-col gap-4">
				<div>
					<span class="field-label">{{ t('backup.restore.file') }}</span>
					<div class="flex gap-2">
						<input :value="file" readonly class="field-input min-w-0 flex-1 font-mono text-xs" :placeholder="t('backup.file.none')" data-selectable @click="chooseFile" />
						<button type="button" class="btn-secondary shrink-0" @click="chooseFile"><FolderOpen class="size-4" /> {{ t('backup.restore.choose') }}</button>
					</div>
					<p v-if="info" class="mt-1.5 flex flex-wrap items-center gap-x-1.5 text-xs text-zinc-600">
						<FileArchive class="size-3.5 text-zinc-400" />
						<span class="font-medium text-zinc-800">{{ t(`backup.restore.kinds.${info.kind}`) }}</span>
						<span v-if="info.gzip">· {{ t('backup.restore.gzip') }}</span>
						<span v-if="info.size">· {{ formatBytes(info.size) }}</span>
						<span v-if="info.sourceDatabase">· {{ t('backup.restore.fromDatabase', { name: info.sourceDatabase }) }}</span>
						<span v-if="info.sourceVersion">· {{ t('backup.restore.serverVersion', { version: info.sourceVersion }) }}</span>
						<span v-if="info.dumpedBy && /^[\d.]+$/.test(info.dumpedBy)">· {{ t('backup.restore.dumpedBy', { version: info.dumpedBy }) }}</span>
					</p>
				</div>

				<div v-if="family !== 'sqlite'">
					<span class="field-label">{{ t('backup.restore.target') }}</span>
					<input v-model="database" class="field-input font-mono" list="restore-databases" spellcheck="false" maxlength="255" :placeholder="family === 'mongodb' ? t('backup.restore.targetAsInFile') : ''" />
					<datalist id="restore-databases">
						<option v-for="d in databases" :key="d" :value="d" />
					</datalist>
					<label v-if="family !== 'mongodb' && (missing || createDatabase)" class="mt-2 flex items-center gap-2 text-xs text-zinc-700">
						<UiCheckbox v-model="createDatabase" />
						<span>{{ t('backup.restore.create') }}</span>
					</label>
				</div>

				<div v-if="family !== 'sqlite'" class="flex flex-col gap-1.5">
					<span class="field-label">{{ t('backup.options.label') }}</span>
					<label v-if="family !== 'postgres' || archive" class="flex items-center gap-2 text-xs text-zinc-700">
						<UiCheckbox v-model="clean" />
						<span>{{ cleanLabel }}</span>
					</label>
					<label v-if="family === 'postgres'" class="flex items-center gap-2 text-xs text-zinc-700">
						<UiCheckbox v-model="singleTransaction" />
						<span>{{ t('backup.restore.singleTransaction') }}</span>
					</label>
					<label v-if="family === 'postgres' && archive" class="flex items-center gap-2 text-xs text-zinc-700">
						<UiCheckbox v-model="noOwner" />
						<span>{{ t('backup.restore.noOwner') }}</span>
					</label>
				</div>

				<p v-if="clean" class="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
					<TriangleAlert class="mt-px size-3.5 shrink-0" />
					{{ family === 'mysql' ? t('backup.restore.cleanWarningMysql', { name: database }) : t('backup.restore.cleanWarning') }}
				</p>
				<p v-if="family === 'sqlite' && info" class="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
					<TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('backup.restore.sqliteWarning', { file: connection?.filePath ?? '' }) }}
				</p>
			</fieldset>

			<div v-if="preview?.command">
				<div class="mb-1.5 flex items-center">
					<span class="field-label mb-0">{{ t('backup.command') }}</span>
					<button type="button" class="ml-auto inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-zinc-900" @click="copy"><ClipboardCopy class="size-3.5" /> {{ t('backup.copy') }}</button>
				</div>
				<pre class="max-h-32 overflow-auto rounded-lg border border-zinc-200 bg-zinc-50 p-3 font-mono text-[11px] leading-5 break-all whitespace-pre-wrap text-zinc-800" data-selectable>{{ preview.command }}</pre>
				<p class="mt-1 text-[11px] text-zinc-500">{{ t('backup.commandHint') }}</p>
			</div>
			<IssueList v-if="preview" :problems="preview.problems.filter(p => p.code !== 'readOnly')" :notes="preview.notes" @settings="dialog?.close()" />

			<div v-if="production && !readOnly && info && !job.end.value" class="flex flex-col gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700">
				<p class="flex items-start gap-2"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ t('backup.restore.production', { name: connection?.name ?? '' }) }}</p>
				<label class="block">
					<span class="mb-1 block">{{ t('backup.restore.typeName', { name: targetName }) }}</span>
					<input v-model="typed" class="field-input bg-white font-mono" spellcheck="false" :placeholder="targetName" />
				</label>
			</div>
			<JobStatus v-if="job.jobId.value && job.jobId.value !== '\u0000pending'" kind="restore" :progress="job.progress.value" :end="job.end.value" />
			<p v-if="error" class="field-error" data-selectable>{{ error }}</p>
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t(job.end.value ? 'backup.close' : 'backup.cancel') }}</button>
			<button v-if="job.running.value" type="button" class="btn-danger" @click="job.cancel()">{{ t('backup.stop') }}</button>
			<button v-else-if="!job.end.value || job.end.value.status !== 'done'" type="submit" form="restore-form" class="btn-danger" :disabled="!canStart">{{ t('backup.restore.start') }}</button>
		</template>
	</UiDialog>
</template>
