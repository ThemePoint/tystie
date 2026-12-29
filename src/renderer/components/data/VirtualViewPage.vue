<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { FileCode, Pencil, Play } from 'lucide-vue-next';
	import type { Connection, VirtualView } from '../../../shared/ipc';
	import ResultGrid from './ResultGrid.vue';
	import ResultFooter from './ResultFooter.vue';
	import { rowLimit } from './rowLimit';
	import { useGridActions } from './useResultExport';
	import NotConnected from '../workspace/NotConnected.vue';
	import { useQueryRunner } from './useQueryRunner';
	import { useExplorer } from '../../composables/useExplorer';
	import { useView } from '../../composables/useView';

	const props = defineProps<{ connection: Connection; view: VirtualView }>();
	const { t } = useI18n();
	const { statusOf, selectConnection } = useExplorer();
	const { openVirtualViewDialog } = useView();
	const status = computed(() => statusOf(props.connection.id));
	const { result, error, loading, run } = useQueryRunner();
	const selectionSize = ref<{ rows: number; cols: number } | null>(null);
	const grid = ref<InstanceType<typeof ResultGrid> | null>(null);
	const actions = useGridActions({ connection: () => props.connection, result: () => result.value, grid: () => grid.value, name: () => props.view.name, sql: () => props.view.sql });

	/** Rows asked for: the row limit at first, more through "load more" (kept until the view runs anew). */
	const rows = ref<number>(rowLimit.value);
	const execute = (): Promise<void> => run(() => window.api.connections.query(props.connection.id, props.view.sql, rows.value));
	function rerun(): void {
		rows.value = rowLimit.value;
		void execute();
	}
	function loadMore(more: number): void {
		rows.value = (result.value?.rows.length ?? rows.value) + more;
		void execute();
	}
	// Runs when opened, once connected, and again after the statement was edited.
	watch(
		() => [status.value, props.view.id, props.view.sql],
		() => {
			if (status.value === 'connected') rerun();
		},
		{ immediate: true },
	);
</script>

<template>
	<div class="flex h-full flex-col">
		<div class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-200 pr-2 pl-3">
			<FileCode class="size-4 shrink-0 text-zinc-400" />
			<p class="flex min-w-0 items-center gap-1.5 text-zinc-500">
				<button type="button" class="truncate hover:text-zinc-900" @click="selectConnection(connection.id)">{{ connection.name }}</button>
				<span class="text-zinc-300">/</span>
				<span class="truncate">{{ t('explorer.virtualViews') }}</span>
				<span class="text-zinc-300">/</span>
				<span class="truncate font-medium text-zinc-900">{{ view.name }}</span>
			</p>
			<span class="ml-auto" />
			<button type="button" class="tool" :title="t('virtualView.edit')" @click="openVirtualViewDialog(view.connectionId, view.id)"><Pencil class="size-4" /></button>
			<button type="button" class="run" :disabled="status !== 'connected' || loading" @click="rerun"><Play class="size-3.5" /> {{ t(loading ? 'virtualView.running' : 'virtualView.run') }}</button>
		</div>

		<pre class="max-h-40 shrink-0 overflow-auto border-b border-zinc-200 bg-zinc-50 px-3 py-2.5 font-mono text-xs leading-5 whitespace-pre-wrap text-zinc-700" data-selectable>{{ view.sql }}</pre>

		<div class="min-h-0 flex-1">
			<NotConnected v-if="status !== 'connected'" :status="status" :connection-id="connection.id" />
			<p v-else-if="error" class="border-b border-zinc-200 bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
			<ResultGrid @selection-size="size => (selectionSize = size)" v-else-if="result" ref="grid" :result="result" :engine="connection.engine" @cell-menu="actions.cellMenu" />
		</div>

		<ResultFooter
			:selection="selectionSize"
			:result="status === 'connected' && !error ? result : null"
			:loading="loading"
			:can-load-more="!!result?.truncated"
			limitable
			:notice="actions.notice.value"
			exportable
			@more="loadMore"
			@export="actions.exportMenu"
		/>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.run {
		@apply inline-flex h-7 items-center gap-1.5 rounded-md bg-zinc-900 px-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-50;
	}
</style>
