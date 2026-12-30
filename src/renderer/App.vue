<script setup lang="ts">
	import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { Connection, ObjectKind } from '../shared/ipc';
	import { useLogs } from './composables/useLogs';
	import TitleBar from './components/TitleBar.vue';
	import ExplorerSidebar from './components/explorer/ExplorerSidebar.vue';
	import ConnectionOverview from './components/workspace/ConnectionOverview.vue';
	import EmptyState from './components/workspace/EmptyState.vue';
	import SettingsPage from './components/settings/SettingsPage.vue';
	import AuthScreen from './components/auth/AuthScreen.vue';
	import ConnectionDialog from './components/connections/ConnectionDialog.vue';
	import TableDataPage from './components/data/TableDataPage.vue';
	import StorageBrowser from './components/storage/StorageBrowser.vue';
	import StorageFileView from './components/storage/StorageFileView.vue';
	import BrokerDashboard from './components/broker/BrokerDashboard.vue';
	import KafkaDashboard from './components/kafka/KafkaDashboard.vue';
	import NatsDashboard from './components/nats/NatsDashboard.vue';
	import KvBrowser from './components/kv/KvBrowser.vue';
	import BigtableBrowser from './components/bigtable/BigtableBrowser.vue';
	import CloudQueueDashboard from './components/cloudqueue/CloudQueueDashboard.vue';
	import { isBroker, isCloudQueue, isKafka, isKvStore, isNats, isObjectStorage } from '../shared/platforms';
	import VirtualViewPage from './components/data/VirtualViewPage.vue';
	import VirtualViewDialog from './components/data/VirtualViewDialog.vue';
	import BoardPage from './components/boards/BoardPage.vue';
	import BoardNameDialog from './components/boards/BoardNameDialog.vue';
	import { useBoards } from './composables/useBoards';
	import { useQueryBook } from './composables/useQueryBook';
	import QueryBookPage from './components/query/QueryBookPage.vue';
	import DdlDialog from './components/explorer/DdlDialog.vue';
	import BackupDialog from './components/backup/BackupDialog.vue';
	import RestoreDialog from './components/backup/RestoreDialog.vue';
	import ObjectDefinitionPage from './components/explorer/ObjectDefinitionPage.vue';
	import { useDdl } from './composables/useDdl';
	import { useBackup } from './composables/useBackup';
	import TableDesignDialog from './components/explorer/TableDesignDialog.vue';
	import RowCascadePage from './components/data/RowCascadePage.vue';
	import DataImportDialog from './components/dataImport/DataImportDialog.vue';
	import { useDataImport } from './composables/useDataImport';
	import DefinitionsDialog from './components/broker/DefinitionsDialog.vue';
	import { useBrokerDefinitions } from './composables/useBrokerDefinitions';
	import MongoCollectionDialog from './components/explorer/MongoCollectionDialog.vue';
	import MongoIndexesDialog from './components/explorer/MongoIndexesDialog.vue';
	import { useMongoAdmin } from './composables/useMongoAdmin';
	import QueryEditorPage from './components/query/QueryEditorPage.vue';
	import DiagramPage from './components/diagram/DiagramPage.vue';
	import SchemaComparePage from './components/compare/SchemaComparePage.vue';
	import TabBar from './components/workspace/TabBar.vue';
	import { useTabs } from './composables/useTabs';
	import ImportDialog from './components/connections/ImportDialog.vue';
	import ExportDialog from './components/connections/ExportDialog.vue';
	import FileDropOverlay from './components/connections/FileDropOverlay.vue';
	import { useReloadState } from './composables/useReloadState';
	import { useQueryDocs } from './composables/useQueryDocs';
	import UiContextMenu from './components/ui/UiContextMenu.vue';
	import UiConfirmDialog from './components/ui/UiConfirmDialog.vue';
	import WriteSafetyHost from './components/query/WriteSafetyHost.vue';
	import UiTooltip from './components/ui/UiTooltip.vue';
	import UiToast from './components/ui/UiToast.vue';
	import { useExplorer } from './composables/useExplorer';
	import { useView } from './composables/useView';
	import { useSession } from './composables/useSession';
	import { useCopilot } from './composables/useCopilot';
	import CopilotPanel from './components/copilot/CopilotPanel.vue';
	import CommandPalette from './components/palette/CommandPalette.vue';
	import { usePalette } from './components/palette/usePalette';
	import { frameColor } from './composables/useEnvironments';
	import { ENVIRONMENT_FRAME } from './categoryColors';

	const { t } = useI18n();
	const { selectedConnection, connections, virtualViews, load } = useExplorer();
	const docs = useQueryDocs();
	const boards = useBoards();
	const queryBook = useQueryBook();
	const { tabs, activeKey, mainKey, sideKey, sideActive, visited, focusPane, load: loadTabs, close: closeTabs } = useTabs();
	const connectionOf = (id: string): Connection | undefined => connections.value.find(c => c.id === id);
	const { view, connectionDialog, importDialog, importPreset, exportDialog, virtualViewDialog, openConnectionDialog, openImportDialog } = useView();
	const { ddlDialog } = useDdl();
	const { dataImportDialog } = useDataImport();
	const { backupDialog, restoreDialog } = useBackup();
	const { definitionsDialog } = useBrokerDefinitions();
	/** An object tab keeps `kind|detail` in its id. */
	const objectKind = (id: string | undefined): ObjectKind => (id ?? '').split('|')[0] as ObjectKind;
	const objectDetail = (id: string | undefined): string | undefined => (id ?? '').split('|').slice(1).join('|') || undefined;
	const { mongoDialog } = useMongoAdmin();
	const { phase, state, refresh, takeSetupNext } = useSession();

	// Environments with a level above `none` (by default staging and production) get a coloured frame around everything of theirs, so a wrong window is hard to miss.
	const shownConnection = computed(() => {
		if (view.value === 'settings') return undefined;
		const tab = tabs.value.find(t => t.key === activeKey.value);
		return tab ? connectionOf(tab.connectionId) : (selectedConnection.value ?? undefined);
	});
	const frameClass = computed(() => {
		const color = frameColor(shownConnection.value);
		return color ? ENVIRONMENT_FRAME[color] : 'border-zinc-200';
	});

	// ---- split view: width of the right pane, dragged at the divider ----
	const panes = ref<HTMLElement | null>(null);
	const sideWidth = ref<number>(50);
	function startResize(event: PointerEvent): void {
		const box = panes.value?.getBoundingClientRect();
		if (!box) return;
		const handle = event.currentTarget as HTMLElement;
		handle.setPointerCapture(event.pointerId);
		const move = (e: PointerEvent): void => {
			sideWidth.value = Math.min(80, Math.max(20, ((box.right - e.clientX) / box.width) * 100));
		};
		const stop = (): void => {
			handle.removeEventListener('pointermove', move);
			handle.removeEventListener('pointerup', stop);
		};
		handle.addEventListener('pointermove', move);
		handle.addEventListener('pointerup', stop);
	}

	// After ⌘R the window comes back to the tab, tree and page it showed.
	const reload = useReloadState(() => state.value?.unlockedAccountId ?? null);

	// Account data is only available while a vault is unlocked.
	watch(phase, next => {
		if (next !== 'unlocked') return;
		void Promise.all([load(), docs.load(), boards.load(), queryBook.load()])
			.then(loadTabs)
			.then(reload.restore)
			.then(() => {
				// The setup's last step can ask for the first connection to be created or imported.
				const setupNext = takeSetupNext();
				if (setupNext === 'connection') openConnectionDialog();
				else if (setupNext === 'import') openImportDialog();
			});
	});
	onMounted(refresh);

	// Logs are reachable from everywhere: title bar button or ⇧⌘L (Ctrl+Shift+L elsewhere).
	const logs = useLogs();
	const copilot = useCopilot();
	void logs.startLogs();
	function onKeydown(event: KeyboardEvent): void {
		if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'l') {
			event.preventDefault();
			logs.openLogs();
		}
		// ⌘J (Ctrl+J elsewhere) opens and closes the copilot card.
		if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'j') {
			event.preventDefault();
			copilot.toggle();
		}
	}
	onMounted(() => window.addEventListener('keydown', onKeydown));
	onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));

	// ⌘K (Ctrl+K elsewhere) opens and closes the command palette. Listened to while capturing, so an editor cannot keep it.
	const palette = usePalette();
	function onPaletteKey(event: KeyboardEvent): void {
		if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'k' || phase.value !== 'unlocked') return;
		event.preventDefault();
		event.stopPropagation();
		palette.toggle();
	}
	onMounted(() => window.addEventListener('keydown', onPaletteKey, true));
	onBeforeUnmount(() => window.removeEventListener('keydown', onPaletteKey, true));
	watch(phase, () => palette.close());
</script>

<template>
	<div class="flex h-full flex-col bg-zinc-100 font-sans text-[13px] text-zinc-900">
		<template v-if="phase === 'unlocked'">
			<TitleBar />
			<div class="flex min-h-0 flex-1">
				<ExplorerSidebar class="w-72 shrink-0" />
				<main class="mr-2 mb-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border bg-white shadow-xs" :class="frameClass">
					<SettingsPage v-if="view === 'settings'" class="min-h-0 flex-1 overflow-auto" />
					<template v-else>
						<TabBar v-if="tabs.length" />
						<div ref="panes" class="flex min-h-0 flex-1">
							<div id="pane-main" class="relative flex min-w-0 flex-1 flex-col" :class="sideKey ? ['border-t-2', sideActive ? 'border-transparent' : 'border-zinc-800'] : ''" @pointerdown.capture="focusPane('main')">
								<div v-if="!mainKey" class="min-h-0 flex-1 overflow-auto">
									<ConnectionOverview v-if="selectedConnection" :key="selectedConnection.id" :connection="selectedConnection" />
									<EmptyState v-else />
								</div>
							</div>
							<template v-if="sideKey">
								<div class="group relative w-px shrink-0 cursor-col-resize bg-zinc-200" role="separator" aria-orientation="vertical" :title="t('tabs.resize')" @pointerdown.prevent="startResize" @dblclick="sideWidth = 50">
									<span class="absolute inset-y-0 -left-1 w-2 group-hover:bg-zinc-300/60" />
								</div>
								<div
									id="pane-side"
									class="relative flex min-w-0 shrink-0 flex-col border-t-2"
									:class="sideActive ? 'border-zinc-800' : 'border-transparent'"
									:style="{ width: `${sideWidth}%` }"
									@pointerdown.capture="focusPane('side')"
								/>
							</template>
						</div>
						<!--
							Every opened tab stays mounted (hidden when not shown), so text, results and scroll position
							survive switching. Teleport only moves a tab's page between the panes, it is never rebuilt.
						-->
						<Teleport v-for="tab in tabs" :key="tab.key" defer :to="tab.key === sideKey ? '#pane-side' : '#pane-main'">
							<div v-if="visited.has(tab.key) && (tab.kind === 'board' || tab.kind === 'querybook' || connectionOf(tab.connectionId))" v-show="tab.key === mainKey || tab.key === sideKey" class="min-h-0 flex-1 overflow-hidden">
								<BoardPage v-if="tab.kind === 'board'" :board-id="tab.id!" :tab-key="tab.key" />
								<QueryBookPage v-else-if="tab.kind === 'querybook'" :entry-id="tab.id!" />
								<StorageFileView v-else-if="tab.kind === 'storagefile'" :connection="connectionOf(tab.connectionId)!" :bucket="tab.table ?? ''" :object-key="tab.id ?? ''" />
								<StorageBrowser v-else-if="tab.kind === 'table' && isObjectStorage(connectionOf(tab.connectionId)!.engine)" :connection="connectionOf(tab.connectionId)!" :bucket="tab.table!" />
								<BrokerDashboard v-else-if="tab.kind === 'table' && isBroker(connectionOf(tab.connectionId)!.engine)" :connection="connectionOf(tab.connectionId)!" :tab-key="tab.key" :vhost="tab.schema!" :table="tab.table ?? ''" />
								<KafkaDashboard v-else-if="tab.kind === 'table' && isKafka(connectionOf(tab.connectionId)!.engine)" :connection="connectionOf(tab.connectionId)!" :tab-key="tab.key" :table="tab.table ?? ''" />
								<NatsDashboard v-else-if="tab.kind === 'table' && isNats(connectionOf(tab.connectionId)!.engine)" :connection="connectionOf(tab.connectionId)!" :tab-key="tab.key" :table="tab.table ?? ''" />
								<KvBrowser v-else-if="tab.kind === 'table' && isKvStore(connectionOf(tab.connectionId)!.engine)" :connection="connectionOf(tab.connectionId)!" :schema="tab.schema" :table="tab.table ?? '*'" />
								<BigtableBrowser v-else-if="tab.kind === 'table' && connectionOf(tab.connectionId)!.engine === 'bigtable'" :connection="connectionOf(tab.connectionId)!" :instance="tab.schema ?? ''" :table="tab.table ?? ''" />
								<CloudQueueDashboard
									v-else-if="tab.kind === 'table' && isCloudQueue(connectionOf(tab.connectionId)!.engine)"
									:connection="connectionOf(tab.connectionId)!"
									:tab-key="tab.key"
									:schema="tab.schema ?? ''"
									:table="tab.table ?? ''"
								/>
								<TableDataPage v-else-if="tab.kind === 'table'" :connection="connectionOf(tab.connectionId)!" :schema="tab.schema!" :table="tab.table!" />
								<DiagramPage v-else-if="tab.kind === 'diagram'" :connection="connectionOf(tab.connectionId)!" :schema="tab.schema!" />
								<TableDesignDialog v-else-if="tab.kind === 'design'" inline :connection-id="tab.connectionId" :schema="tab.schema ?? ''" :table="tab.table ?? null" @close="closeTabs([tab.key])" />
								<RowCascadePage v-else-if="tab.kind === 'cascade'" :id="tab.id ?? ''" :connection="connectionOf(tab.connectionId)!" :schema="tab.schema ?? ''" :table="tab.table ?? ''" @close="closeTabs([tab.key])" />
								<ObjectDefinitionPage v-else-if="tab.kind === 'object'" :connection="connectionOf(tab.connectionId)!" :schema="tab.schema ?? ''" :kind="objectKind(tab.id)" :name="tab.table ?? ''" :detail="objectDetail(tab.id)" />
								<SchemaComparePage v-else-if="tab.kind === 'compare'" :connection="connectionOf(tab.connectionId)!" :schema="tab.schema!" :other="tab.id ?? ''" />
								<VirtualViewPage v-else-if="tab.kind === 'virtual' && virtualViews.find(v => v.id === tab.id)" :connection="connectionOf(tab.connectionId)!" :view="virtualViews.find(v => v.id === tab.id)!" />
								<QueryEditorPage
									v-else-if="tab.kind === 'console' || tab.kind === 'file'"
									:connection="connectionOf(tab.connectionId)!"
									:query-console="tab.kind === 'console' ? docs.consoles.value.find(c => c.id === tab.id) : null"
									:file="tab.kind === 'file' ? docs.files.value.find(f => f.id === tab.id) : null"
								/>
							</div>
						</Teleport>
					</template>
				</main>
				<CopilotPanel v-if="copilot.open.value" />
			</div>
			<ConnectionDialog v-if="connectionDialog" :edit-id="connectionDialog.editId" @close="connectionDialog = null" />
			<ImportDialog v-if="importDialog" @close="((importDialog = false), (importPreset = null))" />
			<ExportDialog v-if="exportDialog" :preselect="exportDialog.preselect" @close="exportDialog = null" />
			<FileDropOverlay />
			<DataImportDialog v-if="dataImportDialog" :key="JSON.stringify(dataImportDialog)" v-bind="dataImportDialog" @close="dataImportDialog = null" />
			<VirtualViewDialog v-if="virtualViewDialog" v-bind="virtualViewDialog" @close="virtualViewDialog = null" />
			<BoardNameDialog v-if="boards.nameDialog.value" v-bind="boards.nameDialog.value" @close="boards.nameDialog.value = null" />
			<DdlDialog v-if="ddlDialog" :key="JSON.stringify(ddlDialog)" v-bind="ddlDialog" @close="ddlDialog = null" />
			<BackupDialog v-if="backupDialog" :key="JSON.stringify(backupDialog)" v-bind="backupDialog" @close="backupDialog = null" />
			<RestoreDialog v-if="restoreDialog" :key="JSON.stringify(restoreDialog)" v-bind="restoreDialog" @close="restoreDialog = null" />
			<DefinitionsDialog v-if="definitionsDialog" :key="JSON.stringify(definitionsDialog)" v-bind="definitionsDialog" @close="definitionsDialog = null" />
			<MongoIndexesDialog v-if="mongoDialog?.mode === 'indexes'" :key="JSON.stringify(mongoDialog)" :connection-id="mongoDialog.connectionId" :schema="mongoDialog.schema" :table="mongoDialog.table" @close="mongoDialog = null" />
			<MongoCollectionDialog
				v-else-if="mongoDialog"
				:key="JSON.stringify(mongoDialog)"
				:connection-id="mongoDialog.connectionId"
				:schema="mongoDialog.schema"
				:table="mongoDialog.mode === 'collection' ? undefined : mongoDialog.table"
				:mode="mongoDialog.mode === 'validator' ? 'validator' : 'collection'"
				@close="mongoDialog = null"
			/>
			<Transition name="palette">
				<CommandPalette v-if="palette.open.value" />
			</Transition>
			<UiContextMenu />
			<UiConfirmDialog />
			<WriteSafetyHost />
		</template>
		<AuthScreen v-else-if="phase !== 'loading'" />
		<div v-else class="app-drag h-full" />
		<UiTooltip />
		<UiToast />
	</div>
</template>
