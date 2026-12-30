import { computed, markRaw, nextTick, toRaw, type Component, type ComputedRef } from 'vue';
import { useI18n } from 'vue-i18n';
import { Archive, BookMarked, Braces, Eye, FileCode, FileText, Import, Inbox, KeyRound, LayoutDashboard, Logs, Moon, Plug, Plus, Search, Settings, Shuffle, Sparkle, SquareTerminal, Sun, Table2, Unplug, UsersRound } from 'lucide-vue-next';
import type { Connection, OpenTab, SchemaInfo } from '../../../shared/ipc';
import { dialectOf, getCloudProvider, getPlatform, hasQueries, isBroker, isKafka, isNats, isObjectStorage, type PlatformId } from '../../../shared/platforms';
import { isCloudQueue } from '../../../shared/platforms';
import { isRestEngine } from '../../../shared/restRequests';
import { cqNode } from '../../../shared/cloudQueue';
import { brokerNode } from '../../../shared/broker';
import { kafkaNode } from '../../../shared/kafka';
import { natsNode } from '../../../shared/nats';
import { splitQueue } from '../../../shared/bullmq';
import { BOARD_TAB_SCOPE } from '../../../shared/boards';
import { useExplorer } from '../../composables/useExplorer';
import { useQueryDocs } from '../../composables/useQueryDocs';
import { useBoards } from '../../composables/useBoards';
import { useQueryBook } from '../../composables/useQueryBook';
import { QUERY_BOOK_TAB_SCOPE } from '../../../shared/queryBook';
import { useTabs } from '../../composables/useTabs';
import { useView, type SettingsSection } from '../../composables/useView';
import { useCopilot } from '../../composables/useCopilot';
import { useLogs } from '../../composables/useLogs';
import { setTheme, theme } from '../../composables/useTheme';
import { environmentById, environmentName } from '../../composables/useEnvironments';
import { haystack, type Haystack } from './fuzzy';

export type PaletteGroup = 'connections' | 'tables' | 'views' | 'queries' | 'querybook' | 'settings' | 'actions';

export interface PaletteItem {
	/** Stable across restarts, for the recent list: `c:<id>`, `t:<connection>|<schema>|<table>`, `a:<action>`, … */
	id: string;
	group: PaletteGroup;
	label: string;
	/** Muted text after the label: connection and schema, a host, … */
	detail?: string;
	icon?: Component;
	/** Connections show their engine's logo and environment instead of an icon. */
	engine?: PlatformId;
	environment?: string;
	/** Live connection (a dot), for connections. */
	connected?: boolean;
	/** Opens as a tab, so ⌘↵ can put it in the right pane. */
	side?: boolean;
	/** Search: the label counts fully, the context (detail, keywords) half. */
	hay: Haystack;
	context: Haystack | null;
	/** A small boost, e.g. for live connections. */
	boost?: number;
	run: (side: boolean) => void | Promise<void>;
}

/** Redis' table for a whole keyspace, shown as "All keys" in the tree. */
const ALL_KEYS = '*';
/** Broker entries the palette lists; client connections, policies and shovels are left to the tree. */
const BROKER_KINDS = new Set(['queue', 'exchange']);

/**
 * Everything the command palette can find, built from what tystie already holds: connections, the
 * schema caches (live or from the last connect, nothing is connected for searching), Views, virtual
 * views, consoles, files, settings pages and actions. Each list is its own computed, so connecting
 * does not rebuild thousands of tables.
 */
export function usePaletteItems(): Record<PaletteGroup, ComputedRef<PaletteItem[]>> {
	const { t } = useI18n();
	const explorer = useExplorer();
	const { connections, schemas, cachedSchemas, statusOf, connect, disconnect, virtualViews, categoryById } = explorer;
	const docs = useQueryDocs();
	const boards = useBoards();
	const { keyOf, tabs, activate, openToSide } = useTabs();
	const { openSettings, openConnectionDialog, openImportDialog } = useView();
	const copilot = useCopilot();
	const logs = useLogs();

	const item = (x: Omit<PaletteItem, 'hay' | 'context'> & { keywords?: string }): PaletteItem => markRaw({ ...x, hay: haystack(x.label), context: x.detail || x.keywords ? haystack([x.detail, x.keywords].filter(Boolean).join(' ')) : null });

	/** Shows a tab like a click in the tree (connecting when needed); `side` then moves it to the right pane. */
	async function openTab(tab: OpenTab, side: boolean): Promise<void> {
		const key = keyOf(tab);
		activate({ ...tab, key });
		if (!side) return;
		await nextTick();
		if (tabs.value.some(x => x.key === key)) openToSide(key);
	}
	const connectIfNeeded = (id: string): void => {
		const status = statusOf(id);
		if (status === 'disconnected' || status === 'error') void connect(id);
	};

	const where = (c: Connection): string => (c.filePath ? (c.filePath.split(/[\\/]/).pop() ?? '') : c.cloud ? getCloudProvider(c.cloud.provider).describe(c.cloud) : `${c.host ?? ''}${c.port ? `:${c.port}` : ''}`);

	const connectionItems = computed(() =>
		connections.value.map(c => {
			const environment = environmentById(c.environment);
			const connected = statusOf(c.id) === 'connected';
			return item({
				id: `c:${c.id}`,
				group: 'connections',
				label: c.name,
				detail: where(c),
				keywords: [c.database, categoryById(c.categoryId)?.name, environment && environmentName(environment)].filter(Boolean).join(' '),
				engine: c.engine,
				environment: c.environment ?? undefined,
				connected,
				boost: connected ? 40 : c.favorite ? 20 : 0,
				// Like the empty state: show it, open its branch, connect.
				run: () => {
					explorer.selectConnection(c.id);
					if (!explorer.isExpanded(`c:${c.id}`)) explorer.toggleConnection(c.id);
					if (statusOf(c.id) === 'disconnected') void connect(c.id);
				},
			});
		}),
	);

	/** A table's name as the tree shows it, and its kind (for the icon). */
	function describeTable(engine: PlatformId, name: string, kind: 'table' | 'view'): { label: string; kind: string } | null {
		if (isBroker(engine)) {
			const node = brokerNode(name);
			return BROKER_KINDS.has(node.kind) ? { label: node.name, kind: node.kind } : null;
		}
		if (isKafka(engine)) {
			const node = kafkaNode(name);
			return node ? { label: node.name, kind: node.kind } : null;
		}
		if (isNats(engine)) {
			const node = natsNode(name);
			// The server view has no name of its own: reached through the connection.
			return node && node.kind !== 'core' ? { label: node.name, kind: node.kind === 'stream' ? 'topic' : node.kind === 'kv' ? 'keyGroup' : 'bucket' } : null;
		}
		if (isCloudQueue(engine)) {
			const node = cqNode(name);
			return node ? { label: node.name, kind: node.kind === 'subscription' ? 'queue' : node.kind } : null;
		}
		// Memcached, etcd, Consul: top-level folders (all keys is reached through the connection).
		if (dialectOf(engine) === 'kvstore') return name === ALL_KEYS ? null : { label: name, kind: 'keyGroup' };
		if (engine === 'bullmq') return { label: splitQueue(name).queue, kind: 'queue' };
		if (isObjectStorage(engine)) return { label: name, kind: 'bucket' };
		const dialect = dialectOf(engine) as string;
		if (dialect === 'redis') return name === ALL_KEYS ? null : { label: name, kind: 'keyGroup' };
		if (dialect === 'opensearch') return { label: name, kind: kind === 'view' ? 'alias' : 'index' };
		// Meilisearch, Typesense, Solr: indices; CouchDB databases are collections of documents.
		if (isRestEngine(engine)) return { label: name, kind: kind === 'view' ? 'view' : engine === 'couchdb' ? 'collection' : 'index' };
		if (kind === 'table' && (dialect === 'mongodb' || dialect === 'couchbase')) return { label: name, kind: 'collection' };
		return { label: name, kind };
	}
	const TABLE_ICONS: Record<string, Component> = { table: Table2, view: Eye, collection: Braces, queue: Inbox, exchange: Shuffle, topic: Logs, group: UsersRound, bucket: Archive, keyGroup: KeyRound, index: Search, alias: Eye };

	const tableItems = computed(() => {
		const out: PaletteItem[] = [];
		for (const c of connections.value) {
			// Raw lists: they are replaced as a whole, so tracking the map entry is enough and avoids a proxy per table.
			const list = toRaw(schemas.get(c.id) ?? cachedSchemas.get(c.id)) as SchemaInfo[] | undefined;
			if (!list?.length) continue;
			const flat =
				list.length === 1 &&
				(c.engine === 'bullmq' || isKafka(c.engine) || isCloudQueue(c.engine) || isNats(c.engine) || isObjectStorage(c.engine) || isBroker(c.engine) || dialectOf(c.engine) === 'redis' || dialectOf(c.engine) === 'kvstore');
			for (const schema of list) {
				const detail = flat || !schema.name ? c.name : `${c.name} · ${schema.name}`;
				const context = haystack(detail);
				for (const table of schema.tables) {
					const shown = describeTable(c.engine, table.name, table.kind);
					if (!shown) continue;
					const tab: OpenTab = { kind: 'table', connectionId: c.id, schema: schema.name, table: table.name };
					out.push(
						markRaw({
							id: `t:${c.id}|${schema.name}|${table.name}`,
							group: 'tables',
							label: shown.label,
							detail,
							icon: TABLE_ICONS[shown.kind] ?? Table2,
							side: true,
							hay: haystack(shown.label),
							context,
							run: (side: boolean) => openTab(tab, side),
						}),
					);
				}
			}
		}
		return out;
	});

	const nameOf = (connectionId: string): string => connections.value.find(c => c.id === connectionId)?.name ?? '';
	const viewItems = computed(() => [
		...boards.boards.value.map(b =>
			item({ id: `b:${b.id}`, group: 'views', label: b.name, detail: t('palette.kinds.board'), icon: LayoutDashboard, side: true, run: side => openTab({ kind: 'board', connectionId: BOARD_TAB_SCOPE, id: b.id }, side) }),
		),
		...virtualViews.value.map(v =>
			item({
				id: `v:${v.id}`,
				group: 'views',
				label: v.name,
				detail: `${t('palette.kinds.virtual')} · ${nameOf(v.connectionId)}`,
				icon: FileCode,
				side: true,
				run: side => openTab({ kind: 'virtual', connectionId: v.connectionId, id: v.id }, side),
			}),
		),
	]);

	const queryItems = computed(() => [
		...docs.consoles.value.map(c =>
			item({
				id: `k:${c.id}`,
				group: 'queries',
				label: c.name,
				detail: nameOf(c.connectionId),
				keywords: t('palette.kinds.console'),
				icon: SquareTerminal,
				side: true,
				run: side => openTab({ kind: 'console', connectionId: c.connectionId, id: c.id }, side),
			}),
		),
		...docs.files.value.map(f =>
			item({
				id: `f:${f.id}`,
				group: 'queries',
				label: f.name,
				detail: nameOf(f.connectionId),
				keywords: t('palette.kinds.file'),
				icon: FileText,
				side: true,
				run: side => openTab({ kind: 'file', connectionId: f.connectionId, id: f.id }, side),
			}),
		),
	]);

	// Query Book entries open in their tab; with a console or file active, each can also be put into its editor.
	const queryBook = useQueryBook();
	const { activeKey } = useTabs();
	const bookItems = computed(() => {
		const insert = activeKey.value ? queryBook.editorTargets.get(activeKey.value) : undefined;
		return queryBook.entries.value.flatMap(e => {
			const detail = [e.engine ? getPlatform(e.engine).label : '', e.folder].filter(Boolean).join(' · ') || t('queryBook.section');
			const keywords = [e.prefix, e.folder, 'snippet query'].filter(Boolean).join(' ');
			const open = item({ id: `q:${e.id}`, group: 'querybook', label: e.name, detail, keywords, icon: BookMarked, side: true, run: side => openTab({ kind: 'querybook', connectionId: QUERY_BOOK_TAB_SCOPE, id: e.id }, side) });
			if (!insert || !e.sql.trim()) return [open];
			return [open, item({ id: `qi:${e.id}`, group: 'querybook', label: e.name, detail: t('queryBook.palette.insert'), keywords, icon: BookMarked, run: () => insert(e.sql) })];
		});
	});

	const SECTIONS: SettingsSection[] = ['general', 'categories', 'environments', 'accounts', 'transfer', 'copilot', 'logs'];
	const settingsItems = computed(() => SECTIONS.map(section => item({ id: `s:${section}`, group: 'settings', label: t(`settings.sections.${section}`), detail: t('palette.groups.settings'), icon: Settings, run: () => openSettings(section) })));

	const darkNow = (): boolean => document.documentElement.classList.contains('dark');
	const actionItems = computed(() => {
		void theme.value;
		const nextTheme = darkNow() ? 'light' : 'dark';
		const general: PaletteItem[] = [
			item({ id: 'a:newConnection', group: 'actions', label: t('palette.actions.newConnection'), icon: Plus, run: () => openConnectionDialog() }),
			item({ id: 'a:import', group: 'actions', label: t('palette.actions.importConnections'), icon: Import, run: () => openImportDialog() }),
			item({ id: 'a:newBoard', group: 'actions', label: t('palette.actions.newBoard'), icon: LayoutDashboard, run: () => void (boards.nameDialog.value = { mode: 'new' }) }),
			item({ id: 'a:settings', group: 'actions', label: t('palette.actions.settings'), icon: Settings, run: () => openSettings() }),
			item({ id: 'a:copilot', group: 'actions', label: t(copilot.open.value ? 'palette.actions.closeCopilot' : 'palette.actions.openCopilot'), keywords: 'ai', icon: Sparkle, run: () => copilot.toggle() }),
			item({
				id: 'a:theme',
				group: 'actions',
				label: t('palette.actions.theme'),
				detail: t('palette.actions.themeTo', { theme: t(`settings.general.themes.${nextTheme}`) }),
				keywords: 'dark light',
				icon: nextTheme === 'dark' ? Moon : Sun,
				run: () => setTheme(nextTheme),
			}),
			item({ id: 'a:logs', group: 'actions', label: t('palette.actions.logs'), icon: Logs, run: () => logs.openLogs() }),
		];
		if (connections.value.some(c => statusOf(c.id) === 'connected'))
			general.push(
				item({
					id: 'a:disconnectAll',
					group: 'actions',
					label: t('palette.actions.disconnectAll'),
					icon: Unplug,
					run: () => void Promise.all(connections.value.filter(c => statusOf(c.id) !== 'disconnected').map(c => disconnect(c.id))),
				}),
			);
		// Per connection: what its context menu offers first.
		const perConnection = connections.value.flatMap(c => {
			const status = statusOf(c.id);
			const live = status === 'connected' || status === 'connecting';
			const list: PaletteItem[] = [];
			if (hasQueries(c.engine))
				list.push(
					item({
						id: `a:console:${c.id}`,
						group: 'actions',
						label: t('palette.actions.newConsole', { name: c.name }),
						icon: SquareTerminal,
						side: true,
						run: async side => {
							const created = await docs.newConsole(c.id, t('query.consoleName'));
							connectIfNeeded(c.id);
							if (side) {
								await nextTick();
								openToSide(keyOf({ kind: 'console', connectionId: c.id, id: created.id }));
							}
						},
					}),
				);
			list.push(
				live
					? item({ id: `a:disconnect:${c.id}`, group: 'actions', label: t('palette.actions.disconnect', { name: c.name }), icon: Unplug, run: () => disconnect(c.id) })
					: item({ id: `a:connect:${c.id}`, group: 'actions', label: t('palette.actions.connect', { name: c.name }), icon: Plug, run: () => connect(c.id) }),
			);
			return list;
		});
		return [...general, ...perConnection];
	});

	return { connections: connectionItems, tables: tableItems, views: viewItems, queries: queryItems, querybook: bookItems, settings: settingsItems, actions: actionItems };
}
