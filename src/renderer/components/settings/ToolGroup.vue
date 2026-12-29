<script setup lang="ts">
	import { useI18n } from 'vue-i18n';
	import { Copy } from 'lucide-vue-next';
	import { copyToClipboard } from '../../composables/useClipboard';

	/**
	 * A group of Settings → Tools: heading with how many are there, the rows (ToolRow), and how to install
	 * what is missing. `separate`: the commands install different tools (no „or“ between them).
	 */
	defineProps<{ label: string; found: number; total: number; commands: string[]; separate?: boolean }>();
	const { t } = useI18n();
</script>

<template>
	<section class="-mt-3 flex flex-col gap-2">
		<div class="flex h-6 items-center gap-2">
			<slot name="icon" />
			<h3 class="font-medium text-zinc-700">{{ label }}</h3>
			<span class="font-mono text-[11px] text-zinc-400 tabular-nums">{{ found }}/{{ total }}</span>
		</div>

		<ul class="divide-y divide-zinc-100 rounded-lg border border-zinc-200">
			<slot />
		</ul>

		<div v-if="commands.length" class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500">
			<span>{{ t('backup.settings.installWith') }}</span>
			<template v-for="(command, i) in commands" :key="command">
				<span v-if="i > 0 && !separate" class="text-zinc-400">{{ t('backup.settings.or') }}</span>
				<button type="button" class="group/cmd inline-flex h-6 items-center gap-1.5 rounded-md bg-zinc-100 px-2 font-mono text-[11px] text-zinc-700 hover:bg-zinc-200" :title="t('backup.settings.copy')" @click="copyToClipboard(command)">
					{{ command }}<Copy class="size-3 text-zinc-400 group-hover/cmd:text-zinc-700" />
				</button>
			</template>
		</div>
		<slot name="note" />
	</section>
</template>
