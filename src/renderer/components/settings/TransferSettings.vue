<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { Download, Upload } from 'lucide-vue-next';
	import { useView } from '../../composables/useView';
	import { useExplorer } from '../../composables/useExplorer';

	/** Bringing connections in (DataGrip, DBeaver, pgAdmin, URLs, tystie files) and out (a tystie file); both open a dialog. */
	const { t } = useI18n();
	const { openImportDialog, openExportDialog } = useView();
	const { connections } = useExplorer();
</script>

<template>
	<div class="divide-y divide-zinc-100 rounded-xl border border-zinc-200">
		<div class="flex items-center justify-between gap-6 px-4 py-3.5">
			<div>
				<div class="font-medium">{{ t('settings.transfer.import') }}</div>
				<div class="mt-0.5 text-xs text-zinc-500">{{ t('settings.transfer.importHint') }}</div>
			</div>
			<button type="button" class="btn-secondary h-8 shrink-0" @click="openImportDialog()"><Download class="size-3.5 text-zinc-500" /> {{ t('settings.transfer.importAction') }}</button>
		</div>
		<div class="flex items-center justify-between gap-6 px-4 py-3.5">
			<div>
				<div class="font-medium">{{ t('settings.transfer.export') }}</div>
				<div class="mt-0.5 text-xs text-zinc-500">{{ t('settings.transfer.exportHint') }}</div>
			</div>
			<button type="button" class="btn-secondary h-8 shrink-0" :disabled="!connections.length" @click="openExportDialog()"><Upload class="size-3.5 text-zinc-500" /> {{ t('settings.transfer.exportAction') }}</button>
		</div>
	</div>
</template>
