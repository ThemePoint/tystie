<script setup lang="ts">
	import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { FileUp, Lock } from 'lucide-vue-next';
	import { IMPORT_EXTENSIONS, importSupport } from '../../../shared/dataImport';
	import type { Connection, TableShape } from '../../../shared/ipc';
	import { useDataImport } from '../../composables/useDataImport';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';

	/**
	 * A data file (CSV, JSON, Excel) dropped onto a table's page opens the data import for that table.
	 * The events stop here, so the window's connection import (FileDropOverlay) does not see them. Other
	 * files fall through to it on drop. Listens on the parent element, which must be `relative`.
	 */
	const props = defineProps<{ connection: Connection; schema: string; table: string; shape: TableShape | null }>();
	const { t } = useI18n();
	const { openDataImport } = useDataImport();
	const root = ref<HTMLElement | null>(null);
	const over = ref<boolean>(false);
	let depth = 0;

	const active = computed(() => !!importSupport(props.connection.engine) && !!props.shape);
	const blocked = computed(() => (props.connection.readOnly ? t('dataImport.drop.readOnly') : props.shape?.kind === 'view' ? t('dataImport.drop.view') : ''));
	const hasFiles = (event: DragEvent): boolean => active.value && !!event.dataTransfer?.types.includes('Files');
	const importable = (name: string): boolean => IMPORT_EXTENSIONS.includes(name.split('.').pop()?.toLowerCase() ?? '');

	function onEnter(event: DragEvent): void {
		if (!hasFiles(event)) return;
		event.preventDefault();
		event.stopPropagation();
		depth++;
		over.value = true;
	}
	function onOver(event: DragEvent): void {
		if (!hasFiles(event)) return;
		event.preventDefault();
		event.stopPropagation();
		if (event.dataTransfer) event.dataTransfer.dropEffect = blocked.value ? 'none' : 'copy';
	}
	function onLeave(event: DragEvent): void {
		if (!hasFiles(event)) return;
		event.stopPropagation();
		depth = Math.max(0, depth - 1);
		if (depth === 0) over.value = false;
	}
	async function onDrop(event: DragEvent): Promise<void> {
		if (!hasFiles(event)) return;
		depth = 0;
		over.value = false;
		const file = event.dataTransfer?.files[0];
		// Not a data file (a connection export, say): the window's import takes it.
		if (!file || !importable(file.name)) return;
		event.preventDefault();
		event.stopPropagation();
		if (blocked.value) return showToast(blocked.value, 'error', 3500);
		try {
			const opened = await window.api.dataImport.open(window.api.connections.pathOf(file));
			openDataImport(props.connection.id, props.schema, props.table, opened);
		} catch (err) {
			showToast(cleanError(err), 'error', 4000);
		}
	}

	const handlers: [string, (event: DragEvent) => void][] = [
		['dragenter', onEnter],
		['dragover', onOver],
		['dragleave', onLeave],
		['drop', e => void onDrop(e)],
	];
	let host: HTMLElement | null = null;
	onMounted(() => {
		host = root.value?.parentElement ?? null;
		for (const [name, fn] of handlers) host?.addEventListener(name, fn as (event: Event) => void);
	});
	onBeforeUnmount(() => {
		for (const [name, fn] of handlers) host?.removeEventListener(name, fn as (event: Event) => void);
	});
</script>

<template>
	<div ref="root" class="pointer-events-none absolute inset-0 z-30 grid place-items-center bg-white/80 p-6 transition-opacity duration-150" :class="over ? 'opacity-100' : 'opacity-0'" aria-hidden="true">
		<div v-if="over" class="flex flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-zinc-300 bg-white px-10 py-8 text-center shadow-sm">
			<span class="grid size-10 place-items-center rounded-xl" :class="blocked ? 'bg-zinc-100 text-zinc-500' : 'bg-zinc-900 text-white'">
				<Lock v-if="blocked" class="size-5" />
				<FileUp v-else class="size-5" />
			</span>
			<template v-if="blocked">
				<p class="max-w-xs text-[13px] text-zinc-600">{{ blocked }}</p>
			</template>
			<template v-else>
				<p class="text-sm font-medium">{{ t('dataImport.drop.title', { table }) }}</p>
				<p class="text-xs text-zinc-500">{{ t('dataImport.drop.hint') }}</p>
			</template>
		</div>
	</div>
</template>
