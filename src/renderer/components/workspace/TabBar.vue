<script setup lang="ts">
	import { dialectOf, isBroker, isKafka, isKvStore, isNats, isObjectStorage } from '../../../shared/platforms';
	import { kvScopeOf } from '../../../shared/kvStore';
	import { kafkaNode } from '../../../shared/kafka';
	import { natsNode } from '../../../shared/nats';
	import { isCloudQueue } from '../../../shared/platforms';
	import { cqNode } from '../../../shared/cloudQueue';
	import { Radio, Rss } from 'lucide-vue-next';
	import { KeyRound, Logs, Network, Server as ServerIcon, UsersRound } from 'lucide-vue-next';
	import { brokerNode } from '../../../shared/broker';
	import { computed, nextTick, ref, watch, type Component } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Archive, ListOrdered, Plug, ScrollText, Shovel, Shuffle, ArrowLeftRight, Columns2, FileCode, FileText, GitCompareArrows, LayoutDashboard, PanelRight, PencilRuler, SquareTerminal, Table2, Workflow, X } from 'lucide-vue-next';
	import { useTabs, type Tab } from '../../composables/useTabs';
	import { useExplorer } from '../../composables/useExplorer';
	import { splitQueue } from '../../../shared/bullmq';
	import { useQueryDocs } from '../../composables/useQueryDocs';
	import { useBoards } from '../../composables/useBoards';
	import { useContextMenu } from '../../composables/useContextMenu';
	import CategoryDot from '../ui/CategoryDot.vue';
	import { BookMarked, Bookmark, File, GitFork } from 'lucide-vue-next';
	import { baseName } from '../../../shared/objectStorage';
	import { fileIcon } from '../storage/storageFormat';
	import { cascadeKind } from '../../composables/useRowCascade';
	import { useQueryBook } from '../../composables/useQueryBook';
	import { confirmCloseHeld, refreshHeld, useHeldTransactions } from '../../composables/useHeldTransactions';
	import { useWorkspaces } from '../../composables/useWorkspaces';
	import WorkspaceSaveDialog from './WorkspaceSaveDialog.vue';
	import WorkspaceManageDialog from './WorkspaceManageDialog.vue';
	import type { CategoryColor } from '../../../shared/ipc';

	const { t } = useI18n();
	const { tabs, activeKey, mainKey, sideKey, activate, close, openToSide, closeSide, swapSides } = useTabs();
	/** Consoles holding an open transaction are marked; closing one asks first (it is rolled back). */
	const { held } = useHeldTransactions();
	// After ⌘R main still holds them: the marks come back without opening each console.
	void refreshHeld();
	const closeTabs = async (keys: string[]): Promise<void> => {
		if (await confirmCloseHeld(keys, key => label(tabs.value.find(tab => tab.key === key)!) || key)) close(keys);
	};

	// ---- workspaces: save the open tabs under a name, open a saved set ----
	const { workspaces, current: currentWorkspace, dirty: workspaceDirty, loadWorkspaces, openWorkspace, updateCurrent, leaveWorkspace } = useWorkspaces();
	void loadWorkspaces();
	const savingWorkspace = ref<boolean>(false);
	const managingWorkspaces = ref<boolean>(false);
	async function workspaceMenu(event: MouseEvent): Promise<void> {
		await loadWorkspaces();
		const open = currentWorkspace.value;
		const choice = await showContextMenu(event, [
			...(workspaces.value.length ? workspaces.value.map(w => ({ id: `open:${w.id}`, label: w.name, detail: String(w.tabs.length), checked: w.id === open?.id })) : [{ id: 'none', label: t('workspaces.none'), enabled: false }]),
			{ type: 'separator' },
			...(open ? [{ id: 'update', label: t('workspaces.update', { name: open.name }), enabled: workspaceDirty.value }] : []),
			{ id: 'save', label: t(open ? 'workspaces.saveAsNew' : 'workspaces.save'), enabled: tabs.value.length > 0 },
			...(open ? [{ id: 'leave', label: t('workspaces.leave') }] : []),
			{ type: 'separator' },
			{ id: 'manage', label: t('workspaces.manage'), enabled: workspaces.value.length > 0 },
		]);
		if (choice === 'update') await updateCurrent();
		else if (choice === 'leave') leaveWorkspace();
		else if (choice === 'save') savingWorkspace.value = true;
		else if (choice === 'manage') managingWorkspaces.value = true;
		else if (choice?.startsWith('open:')) {
			const workspace = workspaces.value.find(w => w.id === choice.slice(5));
			if (workspace) openWorkspace(workspace);
		}
	}
	/** Shown in one of the panes. */
	const visible = (tab: Tab): boolean => tab.key === mainKey.value || tab.key === sideKey.value;
	const { connections, categories, virtualViews, schemas } = useExplorer();
	const docs = useQueryDocs();
	const { showContextMenu } = useContextMenu();

	const ICONS: Record<Tab['kind'], Component> = {
		table: Table2,
		virtual: FileCode,
		console: SquareTerminal,
		file: FileText,
		diagram: Workflow,
		compare: GitCompareArrows,
		board: LayoutDashboard,
		object: FileCode,
		design: PencilRuler,
		querybook: BookMarked,
		cascade: GitFork,
		storagefile: File,
	};

	/** Buckets and RabbitMQ queues and exchanges are tables too, with icons of their own. */
	function tabIcon(tab: Tab): Component {
		// A file: the icon of its kind (image, code, table, …).
		if (tab.kind === 'storagefile') return fileIcon(tab.id ?? '');
		const engine = connections.value.find(c => c.id === tab.connectionId)?.engine;
		if (tab.kind !== 'table' || !engine) return ICONS[tab.kind];
		if (isObjectStorage(engine)) return Archive;
		if (isBroker(engine)) return tab.table ? { exchange: Shuffle, connection: Plug, policy: ScrollText, shovel: Shovel, queue: ListOrdered }[brokerNode(tab.table).kind] : ListOrdered;
		if (isKafka(engine)) return tab.table ? (kafkaNode(tab.table)?.kind === 'group' ? UsersRound : Logs) : Network;
		if (isKvStore(engine)) return KeyRound;
		if (isNats(engine)) return { core: ServerIcon, stream: Logs, kv: KeyRound, object: Archive }[natsNode(tab.table ?? '')?.kind ?? 'core'];
		if (isCloudQueue(engine)) return { queue: ListOrdered, topic: Radio, subscription: Rss, stream: Logs }[(tab.table && cqNode(tab.table)?.kind) || 'queue'];
		return ICONS.table;
	}

	function label(tab: Tab): string {
		switch (tab.kind) {
			case 'table': {
				// Redis' whole keyspace is the table `*`; BullMQ queues are `prefix:queue`.
				const engine = connections.value.find(c => c.id === tab.connectionId)?.engine;
				if (engine && dialectOf(engine) === 'redis' && tab.table === '*') return `${tab.schema} · ${t('explorer.allKeys')}`;
				if (engine === 'bullmq' && tab.table) return splitQueue(tab.table).queue;
				// The queue or exchange picked in the dashboard, else its vhost.
				if (engine && isBroker(engine)) {
					if (!tab.table) return tab.schema || '/';
					const node = brokerNode(tab.table);
					// A client connection's id (host:port -> host:port) says little: its client name, as in the explorer.
					if (node.kind === 'connection')
						return (
							schemas
								.get(tab.connectionId)
								?.find(s => s.name === tab.schema)
								?.tables.find(x => x.name === tab.table)?.note || node.name
						);
					return node.name;
				}
				// Kafka: the picked topic or group, else the connection (a cluster has one schema).
				if (engine && isKafka(engine)) return (tab.table && kafkaNode(tab.table)?.name) || connectionName(tab);
				// NATS: the picked stream, bucket or store, else the connection.
				if (engine && isNats(engine)) return (tab.table && natsNode(tab.table)?.name) || connectionName(tab);
				// Memcached, etcd, Consul: the folder, or the connection for all keys.
				if (engine && isKvStore(engine)) {
					// Consul with several datacenters, partitions or namespaces: where the keys are, too.
					const where = Object.values(kvScopeOf(tab.schema) ?? {}).join(' · ');
					const what = !tab.table || tab.table === '*' ? `${connectionName(tab)} · ${t('explorer.allKeys')}` : tab.table;
					return where ? `${what} · ${where}` : what;
				}
				// SQS, Pub/Sub, Service Bus: the picked queue, topic or subscription, else the connection.
				if (engine && isCloudQueue(engine)) return (tab.table && cqNode(tab.table)?.name) || connectionName(tab);
				return tab.table ?? '';
			}
			case 'diagram':
				return `${tab.schema} · ${t('diagram.title')}`;
			case 'virtual':
				return virtualViews.value.find(v => v.id === tab.id)?.name ?? '';
			case 'console':
				return docs.consoles.value.find(c => c.id === tab.id)?.name ?? '';
			case 'file':
				return docs.files.value.find(f => f.id === tab.id)?.name ?? '';
			case 'board':
				return boards.value.find(b => b.id === tab.id)?.name ?? '';
			case 'querybook':
				return queryBook.entries.value.find(e => e.id === tab.id)?.name ?? '';
			case 'design':
				return tab.table ? `${tab.table} · ${t('tableDesign.structure')}` : t('tableDesign.newTable');
			case 'cascade':
				return `${tab.table} · ${t(`rowCascade.tab.${cascadeKind(tab.id)}`)}`;
			case 'storagefile':
				return baseName(tab.id ?? '');
			case 'object':
				return tab.table ?? '';
			case 'compare':
				return t('compare.tab', { left: tab.schema, right: tab.id?.split('|').slice(1).join('|') ?? '' });
		}
	}
	const connectionName = (tab: Tab): string => connections.value.find(c => c.id === tab.connectionId)?.name ?? '';
	const categoryColor = (tab: Tab): CategoryColor | undefined => {
		const categoryId = connections.value.find(c => c.id === tab.connectionId)?.categoryId;
		return categories.value.find(c => c.id === categoryId)?.color;
	};
	/** The connection is shown next to the label when tabs of several connections are open. */
	const { boards } = useBoards();
	const queryBook = useQueryBook();
	/** Views and Query Book entries belong to no connection. */
	const scoped = (tab: Tab): boolean => tab.kind !== 'board' && tab.kind !== 'querybook';
	// Views (boards) belong to no connection: they carry no connection tag and do not count here.
	const mixed = computed(() => new Set(tabs.value.filter(scoped).map(tab => tab.connectionId)).size > 1);

	async function menu(event: MouseEvent, tab: Tab): Promise<void> {
		const index = tabs.value.indexOf(tab);
		const choice = await showContextMenu(event, [
			tab.key === sideKey.value ? { id: 'closeSide', label: t('tabs.closeSplit') } : { id: 'side', label: t('tabs.openToSide') },
			{ type: 'separator' },
			{ id: 'close', label: t('tabs.close') },
			{ id: 'others', label: t('tabs.closeOthers'), enabled: tabs.value.length > 1 },
			{ id: 'left', label: t('tabs.closeLeft'), enabled: index > 0 },
			{ id: 'right', label: t('tabs.closeRight'), enabled: index < tabs.value.length - 1 },
			{ type: 'separator' },
			{ id: 'all', label: t('tabs.closeAll') },
		]);
		const keys = {
			close: [tab.key],
			others: tabs.value.filter(x => x !== tab).map(x => x.key),
			left: tabs.value.slice(0, index).map(x => x.key),
			right: tabs.value.slice(index + 1).map(x => x.key),
			all: tabs.value.map(x => x.key),
		}[choice as 'close' | 'others' | 'left' | 'right' | 'all'];
		if (choice === 'side') openToSide(tab.key);
		else if (choice === 'closeSide') closeSide();
		else if (keys) void closeTabs(keys);
	}

	// Keeps the active tab in view when it changes.
	const strip = ref<HTMLElement | null>(null);
	watch(activeKey, () => void nextTick(() => strip.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })));
</script>

<template>
	<div class="flex h-9 shrink-0 border-b border-zinc-200 bg-zinc-50">
		<div ref="strip" class="flex min-w-0 flex-1 items-end overflow-x-auto [scrollbar-width:none]" role="tablist">
			<div
				v-for="tab in tabs"
				:key="tab.key"
				role="tab"
				:aria-selected="tab.key === activeKey"
				class="group relative -mb-px flex h-9 max-w-60 min-w-0 shrink-0 cursor-default items-center gap-1.5 border-r border-zinc-200 pr-1.5 pl-3 transition-colors"
				:class="visible(tab) ? 'border-b border-b-white bg-white text-zinc-900' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800'"
				:title="!scoped(tab) ? label(tab) : `${connectionName(tab)} / ${tab.schema ? `${tab.schema} / ` : ''}${label(tab)}`"
				@mousedown.left="activate(tab)"
				@mousedown.middle.prevent="closeTabs([tab.key])"
				@contextmenu.prevent="menu($event, tab)"
			>
				<component :is="tabIcon(tab)" class="size-3.5 shrink-0 opacity-60" />
				<PanelRight v-if="tab.key === sideKey" class="size-3 shrink-0 text-zinc-400" :aria-label="t('tabs.openToSide')" />
				<!-- With tabs of several connections open, each says which one it belongs to: a small tag in front, coloured by category. -->
				<span v-if="mixed && scoped(tab)" class="inline-flex h-[18px] max-w-28 min-w-0 shrink-0 items-center gap-1 rounded px-1.5 text-[11px] font-medium" :class="visible(tab) ? 'bg-zinc-100 text-zinc-600' : 'bg-zinc-200/60 text-zinc-500'">
					<CategoryDot :color="categoryColor(tab)" class="size-1.5!" />
					<span class="truncate">{{ connectionName(tab) }}</span>
				</span>
				<span class="truncate">{{ label(tab) }}</span>
				<span v-if="(tab.kind === 'file' && docs.isDirty(tab.id!)) || (tab.kind === 'querybook' && queryBook.isDirty(tab.id!))" class="size-1.5 shrink-0 rounded-full bg-zinc-400 group-hover:hidden" />
				<span v-if="held.has(tab.key)" class="size-1.5 shrink-0 rounded-full bg-amber-500" :title="t('writeSafety.tx.tabHint')" :aria-label="t('writeSafety.tx.tabHint')" />
				<button
					type="button"
					class="grid size-5 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-200 hover:text-zinc-900"
					:class="visible(tab) ? '' : 'opacity-0 group-hover:opacity-100'"
					:title="t('tabs.close')"
					@mousedown.stop
					@click.stop="closeTabs([tab.key])"
				>
					<X class="size-3.5" />
				</button>
			</div>
		</div>
		<div class="flex shrink-0 items-center gap-0.5 border-l border-zinc-200 px-1.5">
			<template v-if="sideKey">
				<button type="button" class="grid size-6 place-items-center rounded text-zinc-500 hover:bg-zinc-200 hover:text-zinc-900 disabled:opacity-40" :title="t('tabs.swapSides')" :disabled="!mainKey" @click="swapSides">
					<ArrowLeftRight class="size-3.5" />
				</button>
				<button type="button" class="grid size-6 place-items-center rounded text-zinc-500 hover:bg-zinc-200 hover:text-zinc-900" :title="t('tabs.closeSplit')" @click="closeSide">
					<X class="size-3.5" />
				</button>
			</template>
			<button v-else type="button" class="grid size-6 place-items-center rounded text-zinc-500 hover:bg-zinc-200 hover:text-zinc-900 disabled:opacity-40" :title="t('tabs.split')" :disabled="!mainKey" @click="mainKey && openToSide(mainKey)">
				<Columns2 class="size-3.5" />
			</button>
			<!-- Names the open workspace; a dot when the tabs differ from what it saved. -->
			<button
				type="button"
				class="inline-flex h-6 max-w-44 shrink-0 items-center gap-1.5 rounded px-1.5 text-xs text-zinc-500 hover:bg-zinc-200 hover:text-zinc-900"
				:class="currentWorkspace ? 'text-zinc-700' : ''"
				:title="currentWorkspace ? t(workspaceDirty ? 'workspaces.currentChanged' : 'workspaces.current', { name: currentWorkspace.name }) : t('workspaces.menu')"
				aria-haspopup="menu"
				@click="workspaceMenu"
			>
				<Bookmark class="size-3.5 shrink-0" :class="currentWorkspace ? 'fill-current' : ''" />
				<template v-if="currentWorkspace">
					<span class="truncate">{{ currentWorkspace.name }}</span>
					<span v-if="workspaceDirty" class="size-1.5 shrink-0 rounded-full bg-zinc-400" />
				</template>
			</button>
		</div>
		<WorkspaceSaveDialog v-if="savingWorkspace" @close="savingWorkspace = false" />
		<WorkspaceManageDialog v-if="managingWorkspaces" @close="managingWorkspaces = false" />
	</div>
</template>
