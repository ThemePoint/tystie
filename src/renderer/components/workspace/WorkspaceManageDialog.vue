<script setup lang="ts">
	import { nextTick, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Pencil, Trash2 } from 'lucide-vue-next';
	import { WORKSPACE_NAME_MAX, type Workspace } from '../../../shared/workspaces';
	import UiDialog from '../ui/UiDialog.vue';
	import { useConfirm } from '../../composables/useConfirm';
	import { useWorkspaces } from '../../composables/useWorkspaces';
	import { cleanError } from '../query/useStatementRunner';

	/** The saved workspaces: open one, rename, delete. */
	const emit = defineEmits<{ close: [] }>();
	const { t, locale } = useI18n();
	const { workspaces, openWorkspace, renameWorkspace, deleteWorkspace } = useWorkspaces();
	const { confirm } = useConfirm();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const editing = ref<string | null>(null);
	const draft = ref<string>('');
	const error = ref<string>('');
	const input = ref<HTMLInputElement[] | null>(null);

	const date = (iso: string): string => new Date(iso).toLocaleString(locale.value, { dateStyle: 'medium', timeStyle: 'short' });

	async function startRename(w: Workspace): Promise<void> {
		editing.value = w.id;
		draft.value = w.name;
		error.value = '';
		await nextTick();
		input.value?.[0]?.select();
	}
	async function finishRename(w: Workspace): Promise<void> {
		if (editing.value !== w.id) return;
		const name = draft.value.trim();
		editing.value = null;
		if (!name || name === w.name) return;
		try {
			await renameWorkspace(w.id, name);
		} catch (err) {
			error.value = /exists already/.test(cleanError(err)) ? t('workspaces.nameTaken') : cleanError(err);
		}
	}
	async function remove(w: Workspace): Promise<void> {
		const ok = await confirm({ title: t('workspaces.deleteTitle', { name: w.name }), message: t('workspaces.deleteMessage'), confirmLabel: t('workspaces.delete'), cancelLabel: t('workspaces.cancel'), destructive: true });
		if (ok) await deleteWorkspace(w.id).catch(err => (error.value = cleanError(err)));
	}
	function open(w: Workspace): void {
		openWorkspace(w);
		dialog.value?.close();
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t('workspaces.manageTitle')" :close-label="t('workspaces.close')" width="max-w-lg" @close="emit('close')">
		<p v-if="!workspaces.length" class="text-zinc-500">{{ t('workspaces.none') }}</p>
		<ul v-else class="-mx-2 flex flex-col">
			<li v-for="w in workspaces" :key="w.id" class="group flex h-10 items-center gap-2 rounded-lg px-2 hover:bg-zinc-50">
				<input
					v-if="editing === w.id"
					ref="input"
					v-model="draft"
					class="field-input h-7"
					:maxlength="WORKSPACE_NAME_MAX"
					spellcheck="false"
					@keydown.enter.prevent="finishRename(w)"
					@keydown.esc.stop.prevent="editing = null"
					@blur="finishRename(w)"
				/>
				<button v-else type="button" class="flex min-w-0 flex-1 items-baseline gap-2 text-left" :title="t('workspaces.open')" @click="open(w)" @dblclick.stop="startRename(w)">
					<span class="truncate font-medium">{{ w.name }}</span>
					<span class="shrink-0 text-xs text-zinc-500">{{ t('workspaces.contents', { n: w.tabs.length }, w.tabs.length) }} · {{ t('workspaces.updated', { date: date(w.updatedAt) }) }}</span>
				</button>
				<button
					type="button"
					class="grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 opacity-0 group-hover:opacity-100 hover:bg-zinc-200 hover:text-zinc-900 focus:opacity-100"
					:title="t('workspaces.rename')"
					@click="startRename(w)"
				>
					<Pencil class="size-3.5" />
				</button>
				<button
					type="button"
					class="grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 opacity-0 group-hover:opacity-100 hover:bg-zinc-200 hover:text-rose-600 focus:opacity-100"
					:title="t('workspaces.delete')"
					@click="remove(w)"
				>
					<Trash2 class="size-3.5" />
				</button>
			</li>
		</ul>
		<p v-if="error" class="field-error mt-2" data-selectable>{{ error }}</p>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('workspaces.close') }}</button>
		</template>
	</UiDialog>
</template>
