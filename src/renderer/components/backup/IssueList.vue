<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { Info, TriangleAlert } from 'lucide-vue-next';
	import { INSTALL_HINTS, installNote, type BackupIssue, type DumpTool } from '../../../shared/backup';
	import { platformText } from '../../keys';
	import { platform } from '../../platform';
	import { useView } from '../../composables/useView';

	/** Why a backup or restore can not run (problems) and what to know about it (notes); a missing tool with how to install it. */
	defineProps<{ problems: BackupIssue[]; notes: BackupIssue[] }>();
	const emit = defineEmits<{ settings: [] }>();
	const { t } = useI18n();
	const { openSettings } = useView();
	const text = (issue: BackupIssue): string => {
		const params = { ...(issue.params ?? {}) };
		// The reason a custom tool path is unusable comes as a code.
		if (issue.code === 'customPathUnusable') params.reason = t(`backup.settings.reasons.${params.reason}`);
		return t(`backup.issues.${issue.code}`, params);
	};
	/** The install commands of this system (Homebrew, winget, apt …). */
	const hints = (issue: BackupIssue): string[] => (issue.code === 'toolMissing' ? (INSTALL_HINTS[platform][issue.params?.tool as DumpTool] ?? []) : []);
	const note = (issue: BackupIssue): string | null => {
		const key = issue.code === 'toolMissing' ? installNote(issue.params?.tool as DumpTool, platform) : null;
		return key ? t(`backup.installNotes.${key}`) : null;
	};
	function settings(): void {
		emit('settings');
		openSettings('tools');
	}
</script>

<template>
	<div v-if="problems.length || notes.length" class="flex flex-col gap-2">
		<div v-for="(issue, i) in problems" :key="`p${i}`" class="flex flex-col gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
			<p class="flex items-start gap-2"><TriangleAlert class="mt-px size-3.5 shrink-0" /> {{ text(issue) }}</p>
			<template v-if="hints(issue).length">
				<p class="pl-5.5">{{ platformText('backup.install', 'install') }}:</p>
				<pre class="ml-5.5 rounded-md bg-white/70 px-2 py-1 font-mono text-[11px] text-zinc-800" data-selectable>{{ hints(issue).join('\n') }}</pre>
				<p v-if="note(issue)" class="pl-5.5">{{ note(issue) }}</p>
				<p class="pl-5.5">
					{{ t('backup.installSettings') }}
					<button type="button" class="underline underline-offset-2 hover:text-amber-950" @click="settings">{{ t('backup.openSettings') }}</button>
				</p>
			</template>
		</div>
		<p v-for="(issue, i) in notes" :key="`n${i}`" class="flex items-start gap-2 text-xs text-zinc-500"><Info class="mt-px size-3.5 shrink-0" /> {{ text(issue) }}</p>
	</div>
</template>
