<script setup lang="ts">
	import { nextTick, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { FolderOpen, Pencil, RotateCcw } from 'lucide-vue-next';

	/**
	 * One quiet row of Settings → Tools: whether the program is there, its version and path. An own path
	 * is typed in only when wanted (the pencil), or picked as a file, and overrides what was found.
	 */
	const props = defineProps<{
		name: string;
		info: { path: string | null; version: string | null; source: 'custom' | 'found' | null; customError?: string; others: string[] };
		/** The path stored in the settings ('' for none). */
		custom: string;
		/** What the tool is for, after the version. */
		uses?: string;
		/** Tailwind width of the name column. */
		nameWidth?: string;
	}>();
	const emit = defineEmits<{ save: [value: string]; browse: [] }>();
	const { t } = useI18n();

	const editing = ref<boolean>(false);
	const draft = ref<string>('');
	const input = ref<HTMLInputElement | null>(null);
	async function edit(): Promise<void> {
		editing.value = true;
		draft.value = props.custom || props.info.path || '';
		await nextTick();
		input.value?.select();
	}
	function commit(): void {
		if (!editing.value) return;
		editing.value = false;
		const value = draft.value.trim();
		// Unchanged, or just the found path again: nothing to store.
		if (value === props.custom || (!props.custom && value === (props.info.path ?? ''))) return;
		emit('save', value);
	}

	const iconButton = 'grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900';
</script>

<template>
	<li class="group/row">
		<div class="flex min-h-10 items-center gap-3 px-3 py-1.5">
			<span class="size-1.5 shrink-0 rounded-full" :class="info.path ? 'bg-emerald-500' : 'bg-amber-500'" />
			<span class="shrink-0 font-mono text-xs font-medium text-zinc-800" :class="nameWidth ?? 'w-28'">{{ name }}</span>
			<div class="min-w-0 flex-1">
				<input
					v-if="editing"
					ref="input"
					v-model="draft"
					class="h-7 w-full rounded-md border border-zinc-300 bg-white px-2 font-mono text-[11px] outline-none focus:border-zinc-500"
					spellcheck="false"
					autocomplete="off"
					:placeholder="t('backup.settings.path')"
					@keydown.enter.prevent="commit"
					@keydown.esc.prevent="editing = false"
					@blur="commit"
				/>
				<template v-else-if="info.path">
					<p class="truncate text-xs text-zinc-700 tabular-nums" data-selectable>
						<span :class="!info.version && 'text-zinc-400'">{{ info.version ?? t('cliTools.noVersion') }}</span>
						<span v-if="uses" class="text-zinc-400"> · {{ uses }}</span>
					</p>
					<p class="truncate font-mono text-[11px] text-zinc-400" :title="info.path" data-selectable>{{ info.path }}</p>
				</template>
				<p v-else class="truncate text-xs">
					<span class="text-amber-700">{{ t('backup.settings.missing') }}</span>
					<span v-if="uses" class="text-zinc-400"> · {{ uses }}</span>
				</p>
			</div>
			<span v-if="info.source === 'custom'" class="shrink-0 text-[11px] text-zinc-500">{{ t('backup.settings.custom') }}</span>
			<div v-if="!editing" class="flex shrink-0 items-center opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">
				<button type="button" :class="iconButton" :title="t('backup.settings.editPath')" @click="edit"><Pencil class="size-3.5" /></button>
				<button type="button" :class="iconButton" :title="t('backup.settings.browse')" @click="emit('browse')"><FolderOpen class="size-3.5" /></button>
				<button v-if="custom" type="button" :class="iconButton" :title="t('backup.settings.reset')" @click="emit('save', '')"><RotateCcw class="size-3.5" /></button>
			</div>
		</div>
		<p v-if="info.customError" class="px-3 pb-2 pl-[2.375rem] text-[11px] text-rose-600">
			{{ t(info.path ? 'backup.issues.customPathUnusable' : 'cliTools.customPathUnusable', { tool: name, reason: t(`backup.settings.reasons.${info.customError}`) }) }}
		</p>
		<p v-if="info.others.length" class="truncate px-3 pb-2 pl-[2.375rem] text-[11px] text-zinc-400" :title="info.others.join('\n')">{{ t('backup.settings.others', { paths: info.others.join(', ') }) }}</p>
	</li>
</template>
