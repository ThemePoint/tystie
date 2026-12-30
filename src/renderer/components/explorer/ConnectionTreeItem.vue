<script setup lang="ts">
	import type { Component } from 'vue';
	import EnvironmentBadge from '../ui/EnvironmentBadge.vue';
	import { dialectOf, hasQueries, isBroker, isKafka, isNats, isObjectStorage } from '../../../shared/platforms';
	import { INTERNAL_NOTE, kafkaNode } from '../../../shared/kafka';
	import { natsNode } from '../../../shared/nats';
	import { isCloudQueue } from '../../../shared/platforms';
	import { cqNode } from '../../../shared/cloudQueue';
	import { isKvStore } from '../../../shared/platforms';
	import { REST_TABLE_WORD, REST_VIEW_WORD, isRestEngine } from '../../../shared/restRequests';
	import { KV_ALL } from '../../../shared/kvStore';
	import { Radio, Rss } from 'lucide-vue-next';
	import { Logs, Server as ServerIcon, UsersRound } from 'lucide-vue-next';
	import { formatBytes, formatCompact, formatCount } from '../../format';
	import { brokerNode, type BrokerNodeKind } from '../../../shared/broker';
	import { computed, watch, type FunctionalComponent } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Shuffle,
		Archive,
		Boxes,
		ChevronRight,
		Cloud,
		FileCode,
		FileText,
		FolderOpen,
		Layers,
		Lock,
		Plus,
		SquareTerminal,
		Star,
		Braces,
		KeyRound,
		Rows3,
		CalendarClock,
		Inbox,
		ListOrdered,
		Clock3,
		Repeat,
		Plug,
		ScrollText,
		Shovel,
	} from 'lucide-vue-next';
	import { useQueryDocs } from '../../composables/useQueryDocs';
	import EngineBadge from '../ui/EngineBadge.vue';
	import StatusDot from '../ui/StatusDot.vue';
	import TreeRow from './TreeRow.vue';
	import { openScheduler as openSchedulerTab } from '../data/tableLinks';
	import { useQueueFormat } from '../data/queueFormat';
	import { isSameTable, OBJECT_KINDS, type Connection, type ObjectKind, type SchemaInfo, type TableInfo } from '../../../shared/ipc';
	import { canShowDefinition, type DefinitionTarget } from './objectDefinition';
	import { useExplorer } from '../../composables/useExplorer';
	import { useView } from '../../composables/useView';
	import { useConnectionMenu } from './useConnectionMenu';
	import { useConnectionSelection } from './useConnectionSelection';
	import { useTreeMenus } from './useTreeMenus';
	import { useLogs } from '../../composables/useLogs';
	import { KIND_ICONS } from './objectKinds';
	import KeyGroupRows, { type KeyGroupNode } from './KeyGroupRows.vue';
	import KvScopeRows from './KvScopeRows.vue';
	import FirestoreTreeRows from './FirestoreTreeRows.vue';
	import { splitQueue } from '../../../shared/bullmq';

	const props = defineProps<{ connection: Connection }>();
	const { t } = useI18n();

	const {
		isExpanded,
		toggle,
		toggleConnection,
		selectConnection,
		selectTable,
		selectedConnectionId,
		selectedTable,
		visibleSchemas,
		statusOf,
		sessions,
		connect,
		disconnect,
		objects,
		loadObjects,
		virtualViews,
		selectedVirtualView,
		selectVirtualView,
		selectedDocument,
		selectDocument,
		selectedObject,
		selectObject,
	} = useExplorer();
	const docs = useQueryDocs();
	const { openVirtualViewDialog } = useView();
	const openMenu = useConnectionMenu();
	const selection = useConnectionSelection();
	function onRowClick(event: MouseEvent): void {
		if (!selection.click(event, id.value)) selectConnection(id.value);
	}
	const rowSelected = computed(() => selection.isPicked(id.value) || (!selection.picked.value.size && selectedConnectionId.value === id.value && !selectedTable.value && !selectedVirtualView.value));
	/** The line where dragged connections would land: above or below this row. */
	const dropLine = computed(() => (selection.spot.value?.kind === 'row' && selection.spot.value.id === id.value ? selection.spot.value.position : null));
	const { showConnectionLogs } = useLogs();

	const id = computed(() => props.connection.id);
	/** Redis' table for every key of a database (see main/drivers/redis). */
	const ALL_KEYS = '*';
	/** Tables are called what the database calls them: collections (MongoDB), key groups (Redis). */
	const tableWord = computed(() =>
		isKvStore(props.connection.engine)
			? 'kvKeys'
			: isObjectStorage(props.connection.engine)
				? 'bucket'
				: isBroker(props.connection.engine)
					? 'broker'
					: props.connection.engine === 'bullmq'
						? 'queue'
						: isRestEngine(props.connection.engine)
							? REST_TABLE_WORD[props.connection.engine]
							: ({ mongodb: 'collection', couchbase: 'collection', firestore: 'collection', cosmos: 'container', redis: 'keyGroup', opensearch: 'index', cypher: 'nodeLabel' }[dialectOf(props.connection.engine) as string] ?? 'table'),
	);
	// OpenSearch: indices, and aliases with data streams as its views.
	// Neo4j: node labels, and relationship types as its views.
	const folderLabel = (kind: string): string =>
		t(
			`explorer.kinds.${kind === 'table' ? tableWord.value : kind === 'view' && isRestEngine(props.connection.engine) ? REST_VIEW_WORD[props.connection.engine] : kind === 'view' && tableWord.value === 'index' ? 'aliasOrStream' : kind === 'view' && tableWord.value === 'nodeLabel' ? 'relationshipType' : kind}`,
		);
	/** Kafka's folders: topics (Kafka's own ones apart) and consumer groups. */
	const KAFKA_ICONS: Record<string, Component> = { kafkaTopic: Logs, internalTopic: Logs, consumerGroup: UsersRound };
	/** SQS, Pub/Sub, Service Bus: topics and subscriptions (queues use the queue folder). */
	const CLOUD_QUEUE_ICONS: Record<string, Component> = { cloudTopic: Radio, cloudSubscription: Rss, cloudStream: Logs };
	/** NATS: the server, then streams, key/value buckets and object stores. */
	const NATS_ICONS: Record<string, Component> = { natsServer: ServerIcon, natsStream: Logs, natsKv: KeyRound, natsObject: Archive };
	const folderIcon = (kind: string): Component => KAFKA_ICONS[kind] ?? NATS_ICONS[kind] ?? CLOUD_QUEUE_ICONS[kind] ?? otherFolderIcon(kind);
	const otherFolderIcon = (kind: string): Component =>
		kind === 'queue'
			? Inbox
			: kind === 'exchange'
				? Shuffle
				: kind === 'clientConnection'
					? Plug
					: kind === 'policy'
						? ScrollText
						: kind === 'shovel'
							? Shovel
							: kind === 'scheduler'
								? CalendarClock
								: kind === 'table' && (tableWord.value === 'collection' || tableWord.value === 'container')
									? Braces
									: kind === 'table' && tableWord.value === 'keyGroup'
										? KeyRound
										: kind === 'table' && tableWord.value === 'bucket'
											? Archive
											: KIND_ICONS[kind as keyof typeof KIND_ICONS];
	/** A row inside a folder: like its folder, but a queue is a list (the folder an inbox of them). */
	const itemIcon = (kind: string): Component => (kind === 'queue' ? ListOrdered : folderIcon(kind));
	const open = computed(() => isExpanded(`c:${id.value}`));
	const status = computed(() => statusOf(id.value));
	const schemas = computed(() => visibleSchemas(props.connection));
	/** Not live: the tree shows the schemas of the last connect, muted; using one connects. */
	const live = computed(() => status.value === 'connected');
	const connectIfNeeded = (): void => {
		if (status.value === 'disconnected' || status.value === 'error') void connect(id.value);
	};
	const menus = useTreeMenus(() => props.connection, connectIfNeeded);
	const firestore = computed(() => dialectOf(props.connection.engine) === 'firestore');

	/** Opens or closes a branch; opening one while not live connects. */
	function openBranch(key: string): void {
		toggle(key);
		if (isExpanded(key)) connectIfNeeded();
	}
	function openTable(schema: string, table: string): void {
		selectTable({ connectionId: id.value, schema, table });
		connectIfNeeded();
	}
	const isSelectedTable = (schema: string, table: string): boolean => isSameTable(selectedTable.value, id.value, schema, table);

	const key = {
		schema: (schema: string): string => `s:${id.value}:${schema}`,
		folder: (schema: string, kind: string): string => `s:${id.value}:${schema}:${kind}`,
		objects: (): string => `o:${id.value}`,
		group: (schema: string, name: string): string => `s:${id.value}:${schema}:group:${name}`,
		objectFolder: (kind: string): string => `o:${id.value}:${kind}`,
		virtual: (): string => `v:${id.value}`,
		queries: (): string => `q:${id.value}`,
	};

	/** Folders of a schema: tables, views, then functions, sequences, … (only non-empty ones). */
	function foldersOf(schema: SchemaInfo): { kind: string; items: { name: string; label?: string; detail?: string; table?: boolean; scheduler?: { table: string; id: string; cron: boolean } }[] }[] {
		if (isKafka(props.connection.engine)) return kafkaFolders(schema);
		if (isNats(props.connection.engine)) return natsFolders(schema);
		if (isKvStore(props.connection.engine)) return [];
		if (isCloudQueue(props.connection.engine)) return cloudQueueFolders(schema);
		// RabbitMQ: the vhost's queues (with their messages), exchanges (with their type), then who is
		// connected, the policies (with their pattern) and the shovels (with their state).
		if (tableWord.value === 'broker') {
			const of = (kind: BrokerNodeKind) => schema.tables.filter(x => brokerNode(x.name).kind === kind);
			const queues = of('queue').map(x => ({
				name: x.name,
				label: brokerNode(x.name).name,
				detail: [x.note && x.note !== 'classic' ? x.note : '', x.rowEstimate ? x.rowEstimate.toLocaleString() : ''].filter(Boolean).join(' · ') || undefined,
				table: true,
			}));
			const exchanges = of('exchange').map(x => ({ name: x.name, label: brokerNode(x.name).name, detail: x.note || undefined, table: true }));
			// A connection's id (host:port -> host:port) says little: the client's own name stands in for it.
			const clients = of('connection').map(x => ({ name: x.name, label: x.note || brokerNode(x.name).name, table: true }));
			const policies = of('policy').map(x => ({ name: x.name, label: brokerNode(x.name).name, detail: x.note || undefined, table: true }));
			const shovels = of('shovel').map(x => ({ name: x.name, label: brokerNode(x.name).name, detail: x.note && x.note !== 'running' ? x.note : undefined, table: true }));
			return (
				(
					[
						['queue', queues],
						['exchange', exchanges],
						['clientConnection', clients],
						['policy', policies],
						['shovel', shovels],
					] as const
				)
					// Connections and policies always have a folder (empty is worth knowing); shovels only when there are some,
					// since an empty list cannot tell "none" from "plugin off".
					.filter(([kind, items]) => items.length || kind === 'clientConnection' || kind === 'policy')
					.map(([kind, items]) => ({ kind, items: [...items] }))
			);
		}
		const redis = tableWord.value === 'keyGroup';
		// Redis: "all keys" has a row of its own above the key groups (see allKeysOf). BullMQ: every table is a queue.
		const bullmq = tableWord.value === 'queue';
		// Neo4j: labels and relationship types (`[TYPE]`, shown without brackets) with how many there are.
		const graph = tableWord.value === 'nodeLabel';
		const counted = (x: TableInfo) => (graph ? { detail: formatCount(x.rowEstimate), ...(x.kind === 'view' ? { label: x.name.replace(/^\[(.*)\]$/s, '$1') } : {}) } : {});
		const tables = bullmq ? [] : schema.tables.filter(x => x.kind === 'table' && !(redis && x.name === ALL_KEYS)).map(x => ({ name: x.name, table: true, ...counted(x) }));
		const queues = bullmq
			? schema.tables
					.filter(x => x.kind === 'table')
					.map(x => {
						const { prefix, queue } = splitQueue(x.name);
						const detail = [prefix === 'bull' ? '' : prefix, x.paused ? t('queue.pausedBadge') : ''].filter(Boolean).join(' · ');
						return { name: x.name, label: queue, detail: detail || undefined, table: true };
					})
			: [];
		// BullMQ: the queues' job schedulers (crons, repeating jobs), each with its queue.
		const schedulers = bullmq
			? schema.tables.flatMap(x =>
					(x.schedulers ?? []).map(s => ({
						name: `${x.name}|${s.id}`,
						label: s.id,
						detail: `${splitQueue(x.name).queue} · ${s.pattern ?? t('queue.schedulers.every', { time: everyText(s.every ?? 0) })}`,
						scheduler: { table: x.name, id: s.id, cron: s.pattern !== null },
					})),
				)
			: [];
		const views = schema.tables.filter(x => x.kind === 'view').map(x => ({ name: x.name, table: true, ...counted(x) }));
		return [
			...(queues.length ? [{ kind: 'queue', items: queues }] : []),
			...(schedulers.length ? [{ kind: 'scheduler', items: schedulers }] : []),
			...(tables.length ? [{ kind: 'table', items: tables }] : []),
			...(views.length ? [{ kind: 'view', items: views }] : []),
			...(schema.groups ?? []).map(g => ({ kind: g.kind, items: g.items })),
		];
	}
	/** Kafka: topics with about how many messages they hold, groups with their lag (and state when not running). */
	function kafkaFolders(schema: SchemaInfo): { kind: string; items: { name: string; label?: string; detail?: string; table?: boolean }[] }[] {
		const of = (kind: 'topic' | 'group') => schema.tables.filter(x => kafkaNode(x.name)?.kind === kind);
		const topic = (x: TableInfo) => ({ name: x.name, label: kafkaNode(x.name)?.name, detail: x.rowEstimate ? `≈${formatCompact(x.rowEstimate)}` : undefined, table: true });
		const topics: ReturnType<typeof topic>[] = [];
		const internal: ReturnType<typeof topic>[] = [];
		for (const x of of('topic')) (x.note === INTERNAL_NOTE ? internal : topics).push(topic(x));
		const groups = of('group').map(x => ({
			name: x.name,
			label: kafkaNode(x.name)?.name,
			detail: [x.rowEstimate ? t('kafka.lagN', { n: formatCount(x.rowEstimate) }) : '', x.note && x.note !== 'Stable' ? x.note : ''].filter(Boolean).join(' · ') || undefined,
			table: true,
		}));
		return [{ kind: 'kafkaTopic', items: topics }, { kind: 'consumerGroup', items: groups }, ...(internal.length ? [{ kind: 'internalTopic', items: internal }] : [])];
	}
	/** NATS: the server (core subjects), streams with their messages, key/value buckets with their values, object stores. */
	function natsFolders(schema: SchemaInfo): { kind: string; items: { name: string; label?: string; detail?: string; table?: boolean }[] }[] {
		const of = (kind: 'core' | 'stream' | 'kv' | 'object') => schema.tables.filter(x => natsNode(x.name)?.kind === kind);
		const item = (x: TableInfo) => ({ name: x.name, label: natsNode(x.name)?.name, detail: x.rowEstimate ? `≈${formatCompact(x.rowEstimate)}` : undefined, table: true });
		const server = of('core').map(x => ({ name: x.name, label: t('nats.tree.server'), table: true }));
		const folders = [
			{ kind: 'natsServer', items: server },
			{ kind: 'natsStream', items: of('stream').map(item) },
			{ kind: 'natsKv', items: of('kv').map(item) },
			{ kind: 'natsObject', items: of('object').map(x => ({ ...item(x), detail: x.sizeBytes ? formatBytes(x.sizeBytes) : undefined })) },
		];
		// Streams always (empty is worth knowing), buckets and object stores only when there are some.
		return folders.filter(f => f.items.length || f.kind === 'natsStream');
	}
	/** SQS, Pub/Sub, Service Bus: queues with their count and marks, topics, subscriptions with their topic. */
	function cloudQueueFolders(schema: SchemaInfo): { kind: string; items: { name: string; label?: string; detail?: string; table?: boolean }[] }[] {
		const item = (x: TableInfo) => ({
			name: x.name,
			label: cqNode(x.name)?.name,
			detail: [x.note, x.rowEstimate ? formatCompact(x.rowEstimate) : ''].filter(Boolean).join(' · ') || undefined,
			table: true,
		});
		const of = (kind: 'queue' | 'topic' | 'subscription' | 'stream') => schema.tables.filter(x => cqNode(x.name)?.kind === kind).map(item);
		const folders = [
			{ kind: 'queue', items: of('queue') },
			{ kind: 'cloudTopic', items: of('topic') },
			{ kind: 'cloudSubscription', items: of('subscription') },
			{ kind: 'cloudStream', items: of('stream') },
		];
		// SQS has queues only, Pub/Sub topics and subscriptions only: empty folders of the other kinds are left out.
		const kinds = props.connection.engine === 'sqs' ? ['queue'] : props.connection.engine === 'pubsub' ? ['cloudTopic', 'cloudSubscription'] : props.connection.engine === 'kinesis' ? ['cloudStream'] : ['queue', 'cloudTopic', 'cloudSubscription'];
		return folders.filter(f => kinds.includes(f.kind));
	}
	/** Redis key groups nested by prefix: `cache:product:*` below `cache:*`, labelled `product:*` there. */
	function keyGroupTree(schema: SchemaInfo): KeyGroupNode[] {
		const groups = schema.tables.filter(x => x.kind === 'table' && x.name !== ALL_KEYS);
		const nodes = new Map<string, KeyGroupNode>(groups.map(g => [g.name, { name: g.name, label: g.name, count: g.rowEstimate, children: [] }]));
		const roots: KeyGroupNode[] = [];
		for (const node of nodes.values()) {
			// `a:b:*` → parent `a:*` (the driver's separator is `:`).
			const prefix = node.name.slice(0, -2);
			const cut = prefix.lastIndexOf(':');
			const parent = cut > 0 ? nodes.get(`${prefix.slice(0, cut)}:*`) : undefined;
			if (parent) {
				node.label = node.name.slice(cut + 1);
				parent.children.push(node);
			} else roots.push(node);
		}
		return roots;
	}
	/** etcd, Consul: folders as a file tree, `/config/app/` below `/config/`, labelled `app` (the whole prefix as tooltip). */
	function folderTree(schema: SchemaInfo): KeyGroupNode[] {
		const nodes = new Map<string, KeyGroupNode>(schema.tables.filter(x => x.name !== KV_ALL).map(g => [g.name, { name: g.name, label: g.name, title: g.name, count: g.rowEstimate, children: [] }]));
		const roots: KeyGroupNode[] = [];
		for (const node of nodes.values()) {
			// `/config/app/` → parent `/config/`; a leading `/` is no level of its own.
			const body = node.name.slice(0, -1);
			const cut = body.lastIndexOf('/');
			const parent = cut > 0 ? nodes.get(body.slice(0, cut + 1)) : undefined;
			node.label = body.slice(cut + 1);
			if (parent) parent.children.push(node);
			else roots.push(node);
		}
		return roots;
	}
	/** Redis: the database's whole keyspace, shown as "All keys" instead of a `*` group. */
	const allKeysOf = (schema: SchemaInfo): TableInfo | undefined => (tableWord.value === 'keyGroup' ? schema.tables.find(x => x.name === ALL_KEYS) : undefined);
	const countOf = (schema: SchemaInfo): number => schema.tables.length + (schema.groups ?? []).reduce((sum, g) => sum + g.items.length, 0);

	// ---- database objects (outside the schemas; SQLite has none) ----
	const queries = computed(() => hasQueries(props.connection.engine));
	const { duration: everyText } = useQueueFormat();
	function openScheduler(connectionId: string, schema: string, table: string, scheduler: string): void {
		openSchedulerTab(connectionId, schema, table, scheduler);
		connectIfNeeded();
	}
	// One database (BullMQ), buckets (object storage) or a single vhost (RabbitMQ): no schema row.
	const flatSchema = computed(
		() =>
			props.connection.engine === 'bullmq' ||
			isKafka(props.connection.engine) ||
			isNats(props.connection.engine) ||
			isCloudQueue(props.connection.engine) ||
			isObjectStorage(props.connection.engine) ||
			(isBroker(props.connection.engine) && schemas.value.length === 1),
	);
	/** Renders only its children: a schema level that is left out. */
	const PassThrough: FunctionalComponent = (_props, { slots }) => slots.default?.();
	const hasObjects = computed(() => queries.value && dialectOf(props.connection.engine) !== 'sqlite' && !isKvStore(props.connection.engine));
	const objectGroups = computed(() => objects.get(id.value));
	/** RabbitMQ lists its users right under the connection, loaded as soon as it is connected. */
	const brokerUsers = computed(() => isBroker(props.connection.engine));
	// Functions, sequences, types, triggers, …: a click shows their definition where the database can give it.
	function definitionOf(schema: string, kind: string, item: { name: string; detail?: string }): DefinitionTarget | null {
		if (!(OBJECT_KINDS as readonly string[]).includes(kind)) return null;
		const target: DefinitionTarget = { engine: props.connection.engine, schema, kind: kind as ObjectKind, name: item.name, ...(item.detail !== undefined ? { detail: item.detail } : {}) };
		return canShowDefinition(target) ? target : null;
	}
	const isSelectedObject = (schema: string, kind: string, name: string): boolean => {
		const o = selectedObject.value;
		return !!o && o.connectionId === id.value && o.schema === schema && o.kind === kind && o.name === name;
	};
	function showDefinition(schema: string, kind: string, item: { name: string; detail?: string }): void {
		const target = definitionOf(schema, kind, item);
		if (target) selectObject({ connectionId: id.value, schema, kind: target.kind, name: target.name, detail: target.detail });
	}
	watch(
		() => live.value && (isExpanded(key.objects()) || brokerUsers.value) && !objects.has(id.value),
		load => load && void loadObjects(id.value),
		{ immediate: true },
	);

	const consoles = computed(() => docs.consolesOf(id.value));
	const files = computed(() => docs.filesOf(id.value));
	const openDocument = (kind: 'console' | 'file', docId: string): void => {
		selectDocument({ kind, id: docId, connectionId: id.value });
		connectIfNeeded();
	};
	const isOpenDocument = (docId: string): boolean => selectedDocument.value?.id === docId;
	const consoleBase = (): string => t('query.consoleName');

	const views = computed(() => virtualViews.value.filter(v => v.connectionId === id.value).sort((a, b) => a.name.localeCompare(b.name)));
</script>

<template>
	<div>
		<div
			data-tree-row="connection"
			:data-connection-id="id"
			:data-expanded="String(open)"
			:data-selected="rowSelected || undefined"
			tabindex="-1"
			draggable="true"
			class="relative flex h-8 items-center gap-1.5 rounded-lg pr-2.5 pl-1 outline-none focus-visible:ring-2 focus-visible:ring-zinc-300 focus-visible:ring-inset"
			:class="[rowSelected ? 'bg-zinc-200/70' : 'hover:bg-zinc-200/50', selection.dragging.value.includes(id) ? 'opacity-50' : '']"
			@click="onRowClick"
			@contextmenu.prevent="openMenu($event, connection)"
			@dragstart="selection.dragStart($event, id)"
			@dragend="selection.dragEnd()"
			@dragover="selection.overRow($event, id)"
			@drop="selection.drop($event)"
		>
			<span v-if="dropLine" class="pointer-events-none absolute inset-x-1 h-0.5 rounded-full bg-zinc-900" :class="dropLine === 'before' ? '-top-px' : '-bottom-px'" />
			<button type="button" data-tree-toggle tabindex="-1" class="grid size-5 shrink-0 place-items-center rounded text-zinc-400 hover:text-zinc-700" :title="t(open ? 'explorer.collapse' : 'explorer.expand')" @click.stop="toggleConnection(id)">
				<ChevronRight class="size-3.5 transition-transform duration-150" :class="{ 'rotate-90': open }" />
			</button>
			<EngineBadge :engine="connection.engine" />
			<span class="truncate font-medium">{{ connection.name }}</span>
			<EnvironmentBadge v-if="connection.environment" :environment="connection.environment" short />
			<Lock v-if="connection.readOnly" class="size-3 shrink-0 text-zinc-400" :aria-label="t('connectionDialog.readOnly')" />
			<Cloud v-if="connection.cloud" class="size-3.5 shrink-0 text-zinc-400" />
			<Star v-if="connection.favorite" class="size-3 shrink-0 fill-amber-400 text-amber-400" />
			<StatusDot class="ml-auto" :status="status" :detail="status === 'error' ? sessions.get(id)?.error : null" />
		</div>

		<div v-if="open" class="ml-3.5 border-l border-zinc-200 pl-1.5">
			<p v-if="status === 'disconnected' && schemas.length === 0" class="px-2 py-1.5 text-xs text-zinc-400">
				{{ t('explorer.notConnected') }} ·
				<button type="button" class="font-medium text-zinc-600 underline underline-offset-2 hover:text-zinc-900" @click="connect(id)">{{ t('explorer.connect') }}</button>
			</p>
			<p v-else-if="status === 'connecting' && schemas.length === 0" class="px-2 py-1.5 text-xs text-zinc-400">
				{{ t('explorer.connecting') }} ·
				<button type="button" class="font-medium text-zinc-600 underline underline-offset-2 hover:text-zinc-900" @click="disconnect(id)">{{ t('overview.cancelConnect') }}</button>
			</p>
			<div v-else-if="status === 'error'" class="px-2 py-1.5 text-xs">
				<p class="flex gap-3 font-medium text-zinc-600">
					<span class="font-normal text-danger">{{ t('explorer.connectionFailed') }}</span>
					<button type="button" class="underline underline-offset-2 hover:text-zinc-900" @click="connect(id)">{{ t('explorer.retry') }}</button>
					<button type="button" class="underline underline-offset-2 hover:text-zinc-900" @click="showConnectionLogs(id)">{{ t('logs.show') }}</button>
				</p>
			</div>

			<!-- BullMQ: one database, so its queues sit right under the connection (no db0 row). -->
			<!-- Consul with several datacenters, partitions or namespaces: a level per kind above each Keys node. -->
			<KvScopeRows v-slot="{ schema }" :schemas="schemas" :connection-id="id" :muted="!live">
				<component
					:is="flatSchema ? PassThrough : TreeRow"
					:key="schema.name"
					v-bind="
						flatSchema
							? {}
							: {
									// Memcached, etcd, Consul: one Keys node around all keys and the groups or folders.
									label: tableWord === 'kvKeys' ? t('kvstore.keysNode') : schema.name,
									icon: tableWord === 'kvKeys' ? KeyRound : Layers,
									count: tableWord === 'kvKeys' ? schema.tables.find(x => x.name === KV_ALL)?.rowEstimate : countOf(schema),
									muted: !live,
									expandable: true,
									expanded: isExpanded(key.schema(schema.name)),
									onSelect: () => openBranch(key.schema(schema.name)),
									onContextmenu: (event: MouseEvent) => tableWord !== 'kvKeys' && menus.schema(event, schema.name),
								}
					"
				>
					<TreeRow
						v-if="allKeysOf(schema)"
						:label="t('explorer.allKeys')"
						:icon="Rows3"
						inset
						:count="allKeysOf(schema)?.rowEstimate"
						:muted="!live"
						:selected="isSelectedTable(schema.name, ALL_KEYS)"
						@select="openTable(schema.name, ALL_KEYS)"
						@contextmenu="menus.table($event, schema.name, ALL_KEYS)"
					/>
					<!-- Memcached: all keys and the key groups by prefix, nested like Redis' (`user:*`, `user:42:*`). -->
					<template v-if="tableWord === 'kvKeys' && connection.engine === 'memcached'">
						<TreeRow
							:label="t('explorer.allKeys')"
							:icon="Rows3"
							inset
							:count="schema.tables.find(x => x.name === KV_ALL)?.rowEstimate"
							:muted="!live"
							:selected="isSelectedTable(schema.name, KV_ALL)"
							@select="openTable(schema.name, KV_ALL)"
							@contextmenu="menus.table($event, schema.name, KV_ALL)"
						/>
						<KeyGroupRows
							:nodes="keyGroupTree(schema)"
							:muted="!live"
							:is-selected="name => isSelectedTable(schema.name, name)"
							:is-expanded="name => isExpanded(key.group(schema.name, name))"
							@open="name => openTable(schema.name, name)"
							@toggle="name => toggle(key.group(schema.name, name))"
							@contextmenu="(event, name) => menus.table(event, schema.name, name)"
						/>
					</template>
					<!-- etcd, Consul: all keys and the folders as a file tree right under the connection. -->
					<template v-else-if="tableWord === 'kvKeys'">
						<TreeRow
							:label="t('explorer.allKeys')"
							:icon="Rows3"
							inset
							:count="schema.tables.find(x => x.name === KV_ALL)?.rowEstimate"
							:muted="!live"
							:selected="isSelectedTable(schema.name, KV_ALL)"
							@select="openTable(schema.name, KV_ALL)"
							@contextmenu="menus.table($event, schema.name, KV_ALL)"
						/>
						<KeyGroupRows
							:nodes="folderTree(schema)"
							:icon="FolderOpen"
							:muted="!live"
							:is-selected="name => isSelectedTable(schema.name, name)"
							:is-expanded="name => isExpanded(key.group(schema.name, name))"
							@open="name => openTable(schema.name, name)"
							@toggle="name => toggle(key.group(schema.name, name))"
							@contextmenu="(event, name) => menus.table(event, schema.name, name)"
						/>
					</template>
					<!-- Object storage: the buckets right under the connection, no folder around them. -->
					<template v-if="tableWord === 'bucket'">
						<TreeRow
							v-for="bucket in schema.tables"
							:key="bucket.name"
							:label="bucket.name"
							:icon="Archive"
							:muted="!live"
							:selected="isSelectedTable(schema.name, bucket.name)"
							@select="openTable(schema.name, bucket.name)"
							@contextmenu="menus.table($event, schema.name, bucket.name)"
						/>
						<p v-if="live && !schema.tables.length" class="px-2 py-1.5 text-xs text-zinc-400">{{ t('explorer.noBuckets') }}</p>
					</template>
					<TreeRow
						v-for="folder in tableWord === 'bucket' ? [] : foldersOf(schema)"
						:key="folder.kind"
						:label="folderLabel(folder.kind)"
						:icon="folderIcon(folder.kind)"
						:count="folder.kind === 'table' && tableWord === 'keyGroup' ? keyGroupTree(schema).length : folder.items.length"
						:muted="!live"
						expandable
						:expanded="isExpanded(key.folder(schema.name, folder.kind))"
						@select="openBranch(key.folder(schema.name, folder.kind))"
						@contextmenu="folder.kind === 'table' && (tableWord === 'table' || dialectOf(connection.engine) === 'mongodb') && menus.tablesFolder($event, schema.name)"
					>
						<KeyGroupRows
							v-if="folder.kind === 'table' && tableWord === 'keyGroup'"
							:nodes="keyGroupTree(schema)"
							:muted="!live"
							:is-selected="name => isSelectedTable(schema.name, name)"
							:is-expanded="name => isExpanded(key.group(schema.name, name))"
							@open="name => openTable(schema.name, name)"
							@toggle="name => toggle(key.group(schema.name, name))"
							@contextmenu="(event, name) => menus.table(event, schema.name, name)"
						/>
						<template v-for="item in folder.kind === 'table' && tableWord === 'keyGroup' ? [] : folder.items" :key="item.name + (item.detail ?? '')">
							<TreeRow
								v-if="item.scheduler"
								:label="item.label ?? item.name"
								:detail="item.detail"
								:icon="item.scheduler.cron ? Clock3 : Repeat"
								:muted="!live"
								@select="openScheduler(id, schema.name, item.scheduler.table, item.scheduler.id)"
							/>
							<!-- Firestore: documents and subcollections below each collection, read when opened. -->
							<FirestoreTreeRows
								v-else-if="item.table && firestore && folder.kind === 'table'"
								:connection-id="id"
								:schema="schema.name"
								:path="item.name"
								kind="collection"
								:live="live"
								@connect="connectIfNeeded"
								@contextmenu="(event, table) => menus.table(event, schema.name, table)"
							/>
							<TreeRow
								v-else-if="item.table"
								:label="item.label ?? item.name"
								:detail="item.detail"
								:icon="itemIcon(folder.kind)"
								:muted="!live"
								:selected="isSelectedTable(schema.name, item.name)"
								@select="openTable(schema.name, item.name)"
								@contextmenu="menus.table($event, schema.name, item.name, folder.kind === 'view' ? 'view' : 'table')"
							/>
							<TreeRow
								v-else
								:label="item.name"
								:detail="item.detail"
								:icon="KIND_ICONS[folder.kind as keyof typeof KIND_ICONS]"
								:muted="!live"
								:selected="isSelectedObject(schema.name, folder.kind, item.name)"
								@select="showDefinition(schema.name, folder.kind, item)"
								@contextmenu="menus.object($event, item.name, definitionOf(schema.name, folder.kind, item))"
							/>
						</template>
						<p v-if="!folder.items.length" class="px-2 py-1.5 text-xs text-zinc-400">{{ t('explorer.emptyFolder') }}</p>
					</TreeRow>
				</component>
			</KvScopeRows>

			<!-- RabbitMQ: the server's users, beside the vhosts (a user belongs to none). -->
			<TreeRow
				v-for="group in brokerUsers ? (objectGroups ?? []) : []"
				:key="`users:${group.kind}`"
				:label="t(`explorer.kinds.${group.kind}`)"
				:icon="KIND_ICONS[group.kind]"
				:count="group.items.length"
				:muted="!live"
				expandable
				:expanded="isExpanded(key.objectFolder(group.kind))"
				@select="openBranch(key.objectFolder(group.kind))"
				@contextmenu="menus.objectsFolder($event)"
			>
				<TreeRow
					v-for="item in group.items"
					:key="item.name"
					:label="item.name"
					:detail="item.detail"
					:icon="KIND_ICONS[group.kind]"
					:muted="!live"
					:selected="isSelectedObject('', group.kind, item.name)"
					@select="showDefinition('', group.kind, item)"
					@contextmenu="menus.object($event, item.name, definitionOf('', group.kind, item))"
				/>
			</TreeRow>

			<TreeRow
				v-if="hasObjects && (live || schemas.length > 0)"
				:label="t('explorer.databaseObjects')"
				:icon="Boxes"
				:muted="!live"
				expandable
				:expanded="isExpanded(key.objects())"
				@select="openBranch(key.objects())"
				@contextmenu="menus.objectsFolder($event)"
			>
				<p v-if="!objectGroups" class="px-2 py-1 text-xs text-zinc-400">{{ live ? t('explorer.loading') : t('explorer.connecting') }}</p>
				<p v-else-if="objectGroups.length === 0" class="px-2 py-1 text-xs text-zinc-400">{{ t('explorer.noObjects') }}</p>
				<TreeRow
					v-for="group in objectGroups"
					:key="group.kind"
					:label="t(`explorer.kinds.${group.kind}`)"
					:icon="KIND_ICONS[group.kind]"
					:count="group.items.length"
					expandable
					:expanded="isExpanded(key.objectFolder(group.kind))"
					@select="toggle(key.objectFolder(group.kind))"
				>
					<TreeRow
						v-for="item in group.items"
						:key="item.name"
						:label="item.name"
						:detail="item.detail"
						:icon="KIND_ICONS[group.kind]"
						:selected="isSelectedObject('', group.kind, item.name)"
						@select="showDefinition('', group.kind, item)"
						@contextmenu="menus.object($event, item.name, definitionOf('', group.kind, item))"
					/>
				</TreeRow>
			</TreeRow>

			<TreeRow
				v-if="queries"
				:label="t('query.queries')"
				:icon="SquareTerminal"
				:count="consoles.length + files.length || undefined"
				expandable
				:expanded="isExpanded(key.queries())"
				@select="toggle(key.queries())"
				@contextmenu="menus.queriesFolder($event)"
			>
				<TreeRow
					v-for="item in consoles"
					:key="item.id"
					:label="item.name"
					:icon="SquareTerminal"
					:detail="item.schema && !item.name.endsWith(item.schema) ? item.schema : undefined"
					:selected="isOpenDocument(item.id)"
					@select="openDocument('console', item.id)"
					@contextmenu="menus.console($event, item)"
				/>
				<TreeRow
					v-for="item in files"
					:key="item.id"
					:label="item.name"
					:detail="docs.isDirty(item.id) ? '●' : undefined"
					:icon="FileText"
					:selected="isOpenDocument(item.id)"
					@select="openDocument('file', item.id)"
					@contextmenu="menus.file($event, item)"
				/>
				<button type="button" class="tree-action" @click="docs.newConsole(id, consoleBase())">
					<Plus class="size-3.5 shrink-0" />
					{{ t('query.newConsole') }}
				</button>
				<button type="button" class="tree-action" @click="docs.openFile(id)">
					<FolderOpen class="size-3.5 shrink-0" />
					{{ t('query.openFile') }}
				</button>
			</TreeRow>

			<TreeRow
				v-if="queries && (live || schemas.length > 0 || views.length > 0)"
				:label="t('explorer.virtualViews')"
				:icon="FileCode"
				:count="views.length || undefined"
				expandable
				:expanded="isExpanded(key.virtual())"
				@select="toggle(key.virtual())"
				@contextmenu="menus.virtualFolder($event)"
			>
				<TreeRow
					v-for="view in views"
					:key="view.id"
					:label="view.name"
					:icon="FileCode"
					:selected="selectedVirtualView?.id === view.id"
					@select="
						selectVirtualView(view);
						connectIfNeeded();
					"
					@contextmenu="menus.virtualView($event, view)"
				/>
				<button type="button" class="tree-action" @click="openVirtualViewDialog(id)">
					<Plus class="size-3.5 shrink-0" />
					{{ t('explorer.tree.newVirtual') }}
				</button>
			</TreeRow>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tree-action {
		@apply flex h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-zinc-400 transition-colors hover:bg-zinc-200/50 hover:text-zinc-700;
	}
</style>
