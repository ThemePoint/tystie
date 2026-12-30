<script setup lang="ts">
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Copy } from 'lucide-vue-next';
	import { CLI_INSTALL_HINTS, cliInstallNote, type CliTool } from '../../../shared/cliTools';
	import { copyToClipboard } from '../../composables/useClipboard';
	import { useCliTools } from '../../composables/useCliTools';
	import { platform } from '../../platform';

	/**
	 * Quiet note that tools are missing: what to run to install them, and the way to Settings → Tools.
	 * `hint`: a sentence after the first. `bare`: without that first line (the caller says it already).
	 */
	const props = defineProps<{ tools: CliTool[]; hint?: string; bare?: boolean }>();
	const { t } = useI18n();
	const { openToolSettings } = useCliTools();
	const names = computed(() => props.tools.join(t('cliTools.and')));
	/** The first install command of this system per tool. */
	const command = (tool: CliTool): string => CLI_INSTALL_HINTS[platform][tool][0];
	/** Linux: gcloud and az need their vendor's package repository before the command works. */
	const notes = computed(() => [...new Set(props.tools.map(tool => cliInstallNote(tool, platform)))].filter(n => !!n).map(n => t(`cliTools.installNotes.${n}`)));
</script>

<template>
	<div v-if="tools.length" class="flex flex-col gap-1.5 text-xs leading-relaxed text-zinc-500">
		<p v-if="!bare" class="flex items-start gap-2">
			<span class="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-500" />
			<span
				><span class="text-amber-700">{{ t('cliTools.missing', { tools: names }, tools.length) }}.</span> {{ hint }}</span
			>
		</p>
		<p class="flex flex-wrap items-center gap-1.5" :class="!bare && 'pl-3.5'">
			<button
				v-for="tool in tools"
				:key="tool"
				type="button"
				class="group/cmd inline-flex h-6 items-center gap-1.5 rounded-md bg-zinc-100 px-2 font-mono text-[11px] text-zinc-700 hover:bg-zinc-200"
				:title="t('backup.settings.copy')"
				@click="copyToClipboard(command(tool))"
			>
				{{ command(tool) }}<Copy class="size-3 text-zinc-400 group-hover/cmd:text-zinc-700" />
			</button>
			<button type="button" class="ml-1 font-medium text-zinc-700 underline underline-offset-2 hover:text-zinc-900" @click="openToolSettings">{{ t('cliTools.open') }}</button>
		</p>
		<p v-for="note in notes" :key="note" class="text-[11px] text-zinc-400" :class="!bare && 'pl-3.5'">{{ note }}</p>
	</div>
</template>
