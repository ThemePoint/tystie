<script setup lang="ts">
	import { computed, nextTick, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Bookmark, Check, GripVertical, Pencil, Trash2, X } from 'lucide-vue-next';
	import { WORKSPACE_NAME_MAX, type Workspace } from '../../../shared/workspaces';
	import UiDialog from '../ui/UiDialog.vue';
	import { useConfirm } from '../../composables/useConfirm';
	import { useWorkspaces } from '../../composables/useWorkspaces';
	import { cleanError } from '../query/useStatementRunner';

	/**
	 * The saved workspaces: open one (click), rename, delete, and put them in order: drag the grip, or
	 * Alt+↑ / Alt+↓ on a focused row. The order is the one of the workspace menu.
	 */
	const emit = defineEmits<{ close: [] }>();
	const { t, locale } = useI18n();
	const { workspaces, current, openWorkspace, renameWorkspace, deleteWorkspace, reorderWorkspaces } = useWorkspaces();
	const { confirm } = useConfirm();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);
	const error = ref<string>('');

	const date = (iso: string): string => new Date(iso).toLocaleString(locale.value, { dateStyle: 'medium', timeStyle: 'short' });

	// ---- rename in place: Enter or Save stores, Escape or Cancel keeps the old name ----
	const editing = ref<string | null>(null);
	const draft = ref<string>('');
	const input = ref<HTMLInputElement[] | null>(null);
	async function startRename(w: Workspace): Promise<void> {
		editing.value = w.id;
		draft.value = w.name;
		error.value = '';
		await nextTick();
		input.value?.[0]?.select();
	}
	async function saveRename(w: Workspace): Promise<void> {
		const name = draft.value.trim();
		if (!name) return;
		editing.value = null;
		if (name === w.name) return;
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
		if (editing.value) return;
		openWorkspace(w);
		dialog.value?.close();
	}

	// ---- order ----
	const ids = computed(() => workspaces.value.map(w => w.id));
	async function move(from: number, to: number): Promise<void> {
		if (from === to || to < 0 || to >= ids.value.length) return;
		const next = [...ids.value];
		next.splice(to, 0, ...next.splice(from, 1));
		await reorderWorkspaces(next).catch(err => (error.value = cleanError(err)));
	}
	const dragFrom = ref<number | null>(null);
	const dropAt = ref<number | null>(null);
	function onDragOver(event: DragEvent, i: number): void {
		if (dragFrom.value === null) return;
		event.preventDefault();
		const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
		// The gap above or below the row, whichever half the pointer is in.
		dropAt.value = event.clientY < box.top + box.height / 2 ? i : i + 1;
	}
	async function onDrop(): Promise<void> {
		const from = dragFrom.value;
		const at = dropAt.value;
		dragFrom.value = dropAt.value = null;
		if (from === null || at === null) return;
		await move(from, at > from ? at - 1 : at);
	}
	async function onKey(event: KeyboardEvent, i: number): Promise<void> {
		if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
		event.preventDefault();
		const to = event.key === 'ArrowUp' ? i - 1 : i + 1;
		await move(i, to);
		await nextTick();
		(document.querySelector(`[data-workspace-row="${ids.value[to]}"]`) as HTMLElement | null)?.focus();
	}

	const iconButton = 'grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-200 hover:text-zinc-900';
</script>

<template>
	<UiDialog ref="dialog" :title="t('workspaces.manageTitle')" :close-label="t('workspaces.close')" width="max-w-lg" @close="emit('close')">
		<p v-if="!workspaces.length" class="text-zinc-500">{{ t('workspaces.none') }}</p>
		<template v-else>
			<p class="mb-3 text-xs text-zinc-500">{{ t('workspaces.orderHint') }}</p>
			<ul class="divide-y divide-zinc-100 rounded-lg border border-zinc-200" @dragleave.self="dropAt = null">
				<li
					v-for="(w, i) in workspaces"
					:key="w.id"
					:data-workspace-row="w.id"
					tabindex="0"
					class="group/row relative flex h-12 items-center gap-2 pr-2 pl-1 outline-none focus-visible:bg-zinc-50"
					:class="dragFrom === i ? 'opacity-40' : ''"
					@dragover="onDragOver($event, i)"
					@drop.prevent="onDrop"
					@keydown="onKey($event, i)"
					@keydown.enter.self="open(w)"
				>
					<!-- Where the dragged row would land. -->
					<span v-if="dropAt === i && dragFrom !== i && dragFrom !== i - 1" class="pointer-events-none absolute inset-x-2 -top-px h-0.5 rounded-full bg-zinc-500" />
					<span v-if="i === workspaces.length - 1 && dropAt === i + 1 && dragFrom !== i" class="pointer-events-none absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-zinc-500" />

					<span
						class="grid h-8 w-5 shrink-0 cursor-grab place-items-center text-zinc-300 opacity-0 group-hover/row:opacity-100 hover:text-zinc-600 active:cursor-grabbing"
						draggable="true"
						:title="t('workspaces.move')"
						@dragstart="dragFrom = i"
						@dragend="dragFrom = dropAt = null"
					>
						<GripVertical class="size-3.5" />
					</span>
					<Bookmark class="size-3.5 shrink-0" :class="current?.id === w.id ? 'fill-current text-zinc-700' : 'text-zinc-400'" />

					<template v-if="editing === w.id">
						<input ref="input" v-model="draft" class="field-input h-8 min-w-0 flex-1" :maxlength="WORKSPACE_NAME_MAX" spellcheck="false" @keydown.enter.prevent="saveRename(w)" @keydown.esc.stop.prevent="editing = null" />
						<button type="button" :class="iconButton" :title="t('workspaces.cancel')" @click="editing = null"><X class="size-3.5" /></button>
						<button type="button" :class="iconButton" :title="t('workspaces.saveAction')" :disabled="!draft.trim()" @click="saveRename(w)"><Check class="size-3.5" /></button>
					</template>
					<template v-else>
						<button type="button" class="flex min-w-0 flex-1 flex-col items-start text-left" :title="t('workspaces.open')" @click="open(w)" @dblclick.stop="startRename(w)">
							<span class="flex w-full min-w-0 items-center gap-2">
								<span class="truncate font-medium text-zinc-900">{{ w.name }}</span>
								<span v-if="current?.id === w.id" class="shrink-0 text-[11px] text-zinc-500">{{ t('workspaces.isOpen') }}</span>
							</span>
							<span class="truncate text-[11px] text-zinc-500 tabular-nums">{{ t('workspaces.contents', { n: w.tabs.length }, w.tabs.length) }} · {{ t('workspaces.updated', { date: date(w.updatedAt) }) }}</span>
						</button>
						<div class="flex shrink-0 items-center opacity-0 group-hover/row:opacity-100 focus-within:opacity-100">
							<button type="button" :class="iconButton" :title="t('workspaces.rename')" @click="startRename(w)"><Pencil class="size-3.5" /></button>
							<button type="button" :class="[iconButton, 'hover:text-rose-600']" :title="t('workspaces.delete')" @click="remove(w)"><Trash2 class="size-3.5" /></button>
						</div>
					</template>
				</li>
			</ul>
		</template>
		<p v-if="error" class="field-error mt-2" data-selectable>{{ error }}</p>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('workspaces.close') }}</button>
		</template>
	</UiDialog>
</template>
