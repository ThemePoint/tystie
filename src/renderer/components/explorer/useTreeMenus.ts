import { copyToClipboard } from '../../composables/useClipboard';
import { useI18n } from 'vue-i18n';
import { platformText } from '../../keys';
import { ddlAvailable, type DdlAction } from '../../../shared/ddl';
import { dialectOf, isBroker, isFileServer, isKafka, isKvStore, isNats, isObjectStorage, isSqlPlatform } from '../../../shared/platforms';
import { isVectorEngine, vectorBrowseRequest } from '../../../shared/vectorRequests';
import { kafkaNode } from '../../../shared/kafka';
import { natsNode } from '../../../shared/nats';
import { isCloudQueue } from '../../../shared/platforms';
import { cqNode } from '../../../shared/cloudQueue';
import { brokerNode } from '../../../shared/broker';
import { bucketUri } from '../storage/storageFormat';
import { QUEUE_ACTIONS, queueCommands } from '../../../shared/bullmq';
import { mongoCollection } from '../../../shared/mongoNames';
import { cypherMatchAll } from '../../../shared/cypher';
import { useDdl } from '../../composables/useDdl';
import { useTableDesign } from '../../composables/useTableDesign';
import { useBrokerDefinitions } from '../../composables/useBrokerDefinitions';
import { useMongoAdmin } from '../../composables/useMongoAdmin';
import { designSupport } from '../../../shared/tableDesign';
import { importSupport } from '../../../shared/dataImport';
import { useDataImport } from '../../composables/useDataImport';
import {
	ArchiveRestore,
	ClipboardCopy,
	Columns3,
	Copy,
	DatabaseBackup,
	Download,
	Eraser,
	Eye,
	FileUp,
	GitCompareArrows,
	FileCode,
	FileText,
	FolderOpen,
	ListTree,
	Pencil,
	Plus,
	ShieldCheck,
	RefreshCw,
	Save,
	Upload,
	SquareTerminal,
	Table2,
	Trash2,
	Workflow,
	X,
} from 'lucide-vue-next';
import type { Connection, QueryConsole, QueryFile, VirtualView } from '../../../shared/ipc';
import { useQueryDocs } from '../../composables/useQueryDocs';
import { qualifiedName, quoteIdent, selectAll } from '../../../shared/sqlNames';
import { splitStatements } from '../../../shared/sqlStatements';
import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu';
import { useConfirm } from '../../composables/useConfirm';
import { useExplorer } from '../../composables/useExplorer';
import { useView } from '../../composables/useView';
import { useQueueActions } from '../data/queueActions';
import { type DefinitionTarget } from './objectDefinition';
import { backupFamily } from '../../../shared/backup';
import { useBackup } from '../../composables/useBackup';

const copy = (text: string): Promise<boolean> => copyToClipboard(text);

/** Context menus for the nodes below a connection (schemas, tables, objects, virtual views). */
export function useTreeMenus(connection: () => Connection, connectIfNeeded: () => void) {
	const { t } = useI18n();
	/** Several "copy …" entries become one "Kopieren" submenu, so the menu stays short. */
	const copyGroup = (items: ContextMenuItem[]): ContextMenuItem => ({ id: 'copyMenu', label: t('explorer.tree.copy'), icon: Copy, children: items });
	const { showContextMenu } = useContextMenu();
	const { confirm } = useConfirm();
	const { refresh, loadObjects, selectTable, selectVirtualView, deleteVirtualView, statusOf, selectDocument, selectDiagram, selectCompare } = useExplorer();
	const { openDdl } = useDdl();
	const { openTableDesign } = useTableDesign();
	const { openDataImport } = useDataImport();
	/** A new table from a file: where the structure editor and the import both know the database. */
	const fromFile = (): boolean => !!designSupport(connection().engine) && !!importSupport(connection().engine);
	const { openDefinitions } = useBrokerDefinitions();
	const mongoAdmin = useMongoAdmin();
	/** MongoDB and DocumentDB: collections and indexes instead of tables (see shared/mongoAdmin). */
	const mongo = (): boolean => dialectOf(connection().engine) === 'mongodb';
	const { openVirtualViewDialog } = useView();
	const docs = useQueryDocs();
	const queueActions = useQueueActions();
	const consoleBase = (): string => t('query.consoleName');

	async function run(event: MouseEvent, items: ContextMenuItem[], actions: Record<string, () => unknown>): Promise<void> {
		const choice = await showContextMenu(event, items);
		if (choice) await actions[choice]?.();
	}
	const live = (): boolean => statusOf(connection().id) === 'connected';
	/** pg_dump, mysqldump, mongodump can take parts of a database; SQLite is backed up as a whole file. */
	const dumpable = (): boolean => !!backupFamily(connection().engine) && backupFamily(connection().engine) !== 'sqlite';

	return {
		schema: (event: MouseEvent, schema: string) =>
			run(
				event,
				[
					...(isSqlPlatform(connection().engine)
						? [
								{ id: 'console', label: t('query.newSchemaConsole'), icon: SquareTerminal },
								{ type: 'separator' as const },
								{ id: 'diagram', label: t('diagram.show'), icon: Workflow },
								{ id: 'compare', label: t('compare.open'), icon: GitCompareArrows },
							]
						: []),
					// RabbitMQ: a vhost's definitions as a file, and back (importing writes).
					...(isBroker(connection().engine)
						? [
								{ id: 'exportDefinitions', label: t('broker.definitions.menuExport'), icon: Download, enabled: live() },
								{ id: 'importDefinitions', label: t('broker.definitions.menuImport'), icon: Upload, enabled: live() && !connection().readOnly },
								{ type: 'separator' as const },
							]
						: []),
					// Creating tables needs a live, writable connection; databases the editor does not know get no entry.
					...(designSupport(connection().engine) ? [{ type: 'separator' as const }, { id: 'newTable', label: t('tableDesign.menu.newTable'), icon: Plus, enabled: live() && !connection().readOnly }] : []),
					...(fromFile() ? [{ id: 'tableFromFile', label: t('dataImport.menu.createFromFile'), icon: FileUp, enabled: live() && !connection().readOnly }] : []),
					...(mongo() ? [{ type: 'separator' as const }, { id: 'newCollection', label: t('mongoAdmin.menu.newCollection'), icon: Plus, enabled: live() && !connection().readOnly }] : []),
					// Dump tools: a schema (PostgreSQL) or database (MySQL, MongoDB); SQLite only as a whole file.
					...(dumpable()
						? [
								{ type: 'separator' as const },
								{
									id: 'backupMenu',
									label: t('backup.menu.group'),
									icon: DatabaseBackup,
									children: [
										{ id: 'backup', label: t('backup.menu.backup'), icon: DatabaseBackup, enabled: live() },
										{ id: 'restore', label: t('backup.menu.restore'), icon: ArchiveRestore, enabled: live() && !connection().readOnly },
									],
								},
							]
						: []),
					{ type: 'separator' },
					{ id: 'refresh', label: t('explorer.menu.refresh'), icon: RefreshCw, enabled: live() },
					{ type: 'separator' },
					{ id: 'copyName', label: t('explorer.tree.copyName'), icon: Copy },
				],
				{
					newTable: () => openTableDesign(connection().id, schema),
					tableFromFile: () => openDataImport(connection().id, schema, null),
					newCollection: () => mongoAdmin.openNewCollection(connection().id, schema),
					exportDefinitions: () => openDefinitions(connection().id, schema, 'export'),
					importDefinitions: () => openDefinitions(connection().id, schema, 'import'),
					console: () => {
						void docs.newConsole(connection().id, `${consoleBase()} · ${schema}`, '', schema);
						connectIfNeeded();
					},
					diagram: () => {
						selectDiagram(connection().id, schema);
						connectIfNeeded();
					},
					compare: () => {
						selectCompare(connection().id, schema, '');
						connectIfNeeded();
					},
					backup: () => useBackup().openBackup(connection().id, { scope: 'schemas', schemas: [schema] }),
					restore: () => useBackup().openRestore(connection().id, backupFamily(connection().engine) === 'postgres' ? undefined : schema),
					refresh: () => refresh(connection().id),
					copyName: () => copy(schema),
				},
			),

		table: async (event: MouseEvent, schema: string, table: string, kind: 'table' | 'view' = 'table') => {
			const c = connection();
			// BullMQ queue: its state first, so the menu offers pause or resume and the failed count; no console, no DDL.
			const queue = c.engine === 'bullmq' && live() ? await queueActions.status(c, schema, table).catch(() => null) : null;
			// Changing structure needs a live, writable connection.
			const writable = live() && !c.readOnly;
			const ddl = (action: DdlAction['action']): void => openDdl(c.id, { action, schema, table, kind });
			// MongoDB: queries in mongosh, no virtual views (they are SQL).
			const sql = isSqlPlatform(c.engine);
			const redis = dialectOf(c.engine) === 'redis';
			// Neo4j: a label's nodes, or a relationship type's paths (listed as `[TYPE]`).
			const cypher = dialectOf(c.engine) === 'cypher';
			const query = (): string =>
				isVectorEngine(c.engine)
					? vectorBrowseRequest(c.engine, schema, table, {}, 100)
					: sql
						? selectAll(c.engine, schema, table)
						: cypher
							? cypherMatchAll(table)
							: c.engine === 'bullmq'
								? queueCommands(table, '')
								: redis
									? `SCAN 0 MATCH ${JSON.stringify(table)} COUNT 1000`
									: `${mongoCollection(table, schema === c.database ? undefined : schema)}.find({})`;
			// Kafka: a topic or consumer group opens in the dashboard; nothing to run.
			// SQS, Pub/Sub, Service Bus: a queue, topic or subscription opens in the dashboard. Nothing to run.
			if (isCloudQueue(c.engine)) {
				const node = cqNode(table);
				return run(
					event,
					[
						{ id: 'open', label: t(node?.kind === 'topic' ? 'explorer.tree.openCloudTopic' : node?.kind === 'subscription' ? 'explorer.tree.openCloudSubscription' : 'explorer.tree.openCloudQueue'), icon: Table2 },
						{ type: 'separator' },
						{ id: 'copyName', label: t('explorer.tree.copyName'), icon: Copy },
					],
					{
						open: () => {
							selectTable({ connectionId: c.id, schema, table });
							connectIfNeeded();
						},
						copyName: () => copy(node?.name ?? table),
					},
				);
			}
			if (isKafka(c.engine)) {
				const node = kafkaNode(table);
				return run(event, [{ id: 'open', label: t(node?.kind === 'group' ? 'kafka.tree.openGroup' : 'kafka.tree.openTopic'), icon: Table2 }, { type: 'separator' }, { id: 'copyName', label: t('explorer.tree.copyName'), icon: Copy }], {
					open: () => {
						selectTable({ connectionId: c.id, schema, table });
						connectIfNeeded();
					},
					copyName: () => copy(node?.name ?? table),
				});
			}
			// Bigtable: a table opens in the row browser; no console, no DDL.
			if (c.engine === 'bigtable')
				return run(event, [{ id: 'open', label: t('bigtable.openRows'), icon: Table2 }, { type: 'separator' }, { id: 'copyName', label: t('explorer.tree.copyName'), icon: Copy }], {
					open: () => {
						selectTable({ connectionId: c.id, schema, table });
						connectIfNeeded();
					},
					copyName: () => copy(table),
				});
			// Memcached, etcd, Consul: all keys or a top-level folder opens in the key browser.
			if (isKvStore(c.engine))
				return run(event, [{ id: 'open', label: t('kvstore.openKeys'), icon: Table2 }, ...(table === '*' ? [] : [{ type: 'separator' as const }, { id: 'copyName', label: t('explorer.tree.copyName'), icon: Copy }])], {
					open: () => {
						selectTable({ connectionId: c.id, schema, table });
						connectIfNeeded();
					},
					copyName: () => copy(table),
				});
			// NATS: a stream, bucket, object store or the server opens in the dashboard.
			if (isNats(c.engine)) {
				const node = natsNode(table);
				const label = { core: 'nats.tree.openServer', stream: 'nats.tree.openStream', kv: 'nats.tree.openBucket', object: 'nats.tree.openObjects' }[node?.kind ?? 'stream'];
				return run(event, [{ id: 'open', label: t(label), icon: Table2 }, ...(node?.kind === 'core' ? [] : [{ type: 'separator' as const }, { id: 'copyName', label: t('explorer.tree.copyName'), icon: Copy }])], {
					open: () => {
						selectTable({ connectionId: c.id, schema, table });
						connectIfNeeded();
					},
					copyName: () => copy(node?.name ?? table),
				});
			}
			if (isBroker(c.engine)) {
				const node = brokerNode(table);
				return run(
					event,
					[
						{ id: 'open', label: t(node.kind === 'exchange' ? 'broker.openExchange' : node.kind === 'queue' ? 'broker.openQueue' : 'broker.open'), icon: Table2 },
						{ type: 'separator' },
						{ id: 'copyName', label: t('explorer.tree.copyName'), icon: Copy },
					],
					{
						open: () => {
							selectTable({ connectionId: c.id, schema, table });
							connectIfNeeded();
						},
						copyName: () => copy(node.name),
					},
				);
			}
			if (isObjectStorage(c.engine))
				return run(
					event,
					[
						{ id: 'open', label: t(isFileServer(c.engine) ? 'explorer.tree.openStartFolder' : 'explorer.tree.openBucket'), icon: Table2 },
						{ type: 'separator' },
						copyGroup([
							{ id: 'copyName', label: t('explorer.tree.copyName'), icon: Copy },
							{ id: 'copyUri', label: t('explorer.tree.copyUri'), icon: Copy },
						]),
					],
					{
						open: () => {
							selectTable({ connectionId: c.id, schema, table });
							connectIfNeeded();
						},
						copyName: () => copy(table),
						copyUri: () => copy(bucketUri(c, table)),
					},
				);
			if (c.engine === 'bullmq')
				return run(
					event,
					[
						{ id: 'open', label: t('explorer.tree.openQueue'), icon: Table2 },
						{ type: 'separator' },
						copyGroup([
							{ id: 'copyName', label: t('explorer.tree.copyName'), icon: Copy },
							{ id: 'copyQualified', label: t('explorer.tree.copyQualified'), icon: Copy },
						]),
						...(queue ? [{ type: 'separator' as const }, ...queueActions.menuItems(c, queue)] : []),
					],
					{
						open: () => {
							selectTable({ connectionId: c.id, schema, table });
							connectIfNeeded();
						},
						copyName: () => copy(table.replace(/^[^:]*:/, '')),
						copyQualified: () => copy(table),
						...(queue ? Object.fromEntries(QUEUE_ACTIONS.map(a => [a, () => queueActions.run(c, schema, table, a, queue)])) : {}),
					},
				);
			return run(
				event,
				[
					{ id: 'open', label: t('explorer.tree.showData'), icon: Table2 },
					{ id: 'console', label: t('query.openInConsole'), icon: SquareTerminal },
					...(sql ? [{ id: 'virtual', label: t('explorer.tree.saveAsVirtual'), icon: FileCode }] : []),
					{ type: 'separator' },
					copyGroup([
						{ id: 'copyName', label: t('explorer.tree.copyName'), icon: Copy },
						{ id: 'copyQualified', label: t('explorer.tree.copyQualified'), icon: Copy },
						{ id: 'copySelect', label: t(sql ? 'explorer.tree.copySelect' : redis ? 'explorer.tree.copyScan' : cypher ? 'explorer.tree.copyQuery' : 'explorer.tree.copyFind'), icon: ClipboardCopy },
					]),
					{ type: 'separator' },
					...(kind === 'table' && importSupport(c.engine) ? [{ id: 'importData', label: t('dataImport.menu.importData'), icon: FileUp, enabled: writable }] : []),
					...(kind === 'table' && dumpable() ? [{ id: 'backup', label: t('backup.menu.backup'), icon: DatabaseBackup, enabled: live() }, { type: 'separator' as const }] : []),
					// Changing the table: one submenu, so the destructive entries are not one slip away from "copy".
					{
						id: 'edit',
						label: t('explorer.tree.edit'),
						icon: Pencil,
						children: [
							...(kind === 'table' && designSupport(c.engine) ? [{ id: 'design', label: t('tableDesign.menu.editStructure'), icon: Columns3, enabled: writable }] : []),
							// MongoDB: indexes and validator; read-only connections can look at them.
							...(kind === 'table' && mongo()
								? [
										{ id: 'indexes', label: t('mongoAdmin.menu.indexes'), icon: ListTree, enabled: live() },
										{ id: 'validator', label: t('mongoAdmin.menu.validator'), icon: ShieldCheck, enabled: live() },
									]
								: []),
							{ id: 'rename', label: t('ddl.menu.rename'), icon: Pencil, enabled: writable && ddlAvailable(c.engine, kind, 'rename') },
							...(kind === 'table' ? [{ id: 'truncate', label: t('ddl.menu.truncate'), icon: Eraser, enabled: writable && ddlAvailable(c.engine, kind, 'truncate'), danger: true }] : []),
							{ id: 'drop', label: t(kind === 'table' ? 'ddl.menu.dropTable' : 'ddl.menu.dropView'), icon: Trash2, enabled: writable && ddlAvailable(c.engine, kind, 'drop'), danger: true },
						] as ContextMenuItem[],
					},
				],
				{
					open: () => {
						selectTable({ connectionId: c.id, schema, table });
						connectIfNeeded();
					},
					console: () => {
						void docs.newConsole(c.id, table, sql ? `${query()};\n` : `${query()}\n`);
						connectIfNeeded();
					},
					virtual: () => openVirtualViewDialog(c.id, null, { name: table, sql: selectAll(c.engine, schema, table) }),
					copyName: () => copy(table),
					copyQualified: () => copy(sql ? qualifiedName(c.engine, schema, table) : redis ? table : `${schema}.${table}`),
					copySelect: () => copy(query()),
					backup: () => useBackup().openBackup(c.id, { scope: 'tables', tables: [{ schema, table }] }),
					design: () => openTableDesign(c.id, schema, table),
					importData: () => openDataImport(c.id, schema, table),
					indexes: () => mongoAdmin.openIndexes(c.id, schema, table),
					validator: () => mongoAdmin.openValidator(c.id, schema, table),
					rename: () => ddl('rename'),
					truncate: () => ddl('truncate'),
					drop: () => ddl('drop'),
				},
			);
		},

		object: (event: MouseEvent, name: string, definition: DefinitionTarget | null = null) =>
			run(
				event,
				[
					...(definition ? ([{ id: 'definition', label: t('explorer.definition.show'), icon: FileCode, enabled: live() }, { type: 'separator' }] as ContextMenuItem[]) : []),
					copyGroup([
						{ id: 'copyName', label: t('explorer.tree.copyName'), icon: Copy },
						{ id: 'copyQuoted', label: t('explorer.tree.copyQuoted'), icon: Copy },
					]),
				],
				{
					definition: () => definition && useExplorer().selectObject({ connectionId: connection().id, schema: definition.schema, kind: definition.kind, name: definition.name, detail: definition.detail }),
					copyName: () => copy(name),
					copyQuoted: () => copy(quoteIdent(connection().engine, name)),
				},
			),

		/** The "Tables" folder of a schema: a new table in it (where the structure editor knows the database). */
		tablesFolder: (event: MouseEvent, schema: string) =>
			run(
				event,
				[
					...(designSupport(connection().engine) ? [{ id: 'newTable', label: t('tableDesign.menu.newTable'), icon: Plus, enabled: live() && !connection().readOnly }] : []),
					...(fromFile() ? [{ id: 'tableFromFile', label: t('dataImport.menu.createFromFile'), icon: FileUp, enabled: live() && !connection().readOnly }] : []),
					...(designSupport(connection().engine) ? [{ type: 'separator' as const }] : []),
					...(mongo() ? [{ id: 'newCollection', label: t('mongoAdmin.menu.newCollection'), icon: Plus, enabled: live() && !connection().readOnly }, { type: 'separator' as const }] : []),
					{ id: 'refresh', label: t('explorer.menu.refresh'), icon: RefreshCw, enabled: live() },
				],
				{
					newTable: () => openTableDesign(connection().id, schema),
					tableFromFile: () => openDataImport(connection().id, schema, null),
					newCollection: () => mongoAdmin.openNewCollection(connection().id, schema),
					refresh: () => refresh(connection().id),
				},
			),

		objectsFolder: (event: MouseEvent) => run(event, [{ id: 'refresh', label: t('explorer.menu.refresh'), icon: RefreshCw, enabled: live() }], { refresh: () => loadObjects(connection().id) }),

		queriesFolder: (event: MouseEvent) =>
			run(
				event,
				[
					{ id: 'new', label: t('query.newConsole'), icon: Plus },
					{ id: 'open', label: t('query.openFile'), icon: FolderOpen },
				],
				{ new: () => docs.newConsole(connection().id, consoleBase()), open: () => docs.openFile(connection().id) },
			),

		console: (event: MouseEvent, item: QueryConsole) =>
			run(
				event,
				[
					{ id: 'open', label: t('explorer.tree.open'), icon: Eye },
					{ id: 'saveAs', label: t('query.saveAsFile'), icon: Save },
					...(isSqlPlatform(connection().engine) ? [{ id: 'virtual', label: t('explorer.tree.saveAsVirtual'), icon: FileCode, enabled: splitStatements(item.sql, connection().engine).length === 1 }] : []),
					{ id: 'copySql', label: t('explorer.tree.copyQuery'), icon: ClipboardCopy },
					{ type: 'separator' },
					{ id: 'delete', label: t('explorer.menu.delete'), icon: Trash2, danger: true },
				],
				{
					open: () => {
						selectDocument({ kind: 'console', id: item.id, connectionId: item.connectionId });
						connectIfNeeded();
					},
					saveAs: () => docs.saveAsFile(item.connectionId, item.sql, item.name),
					virtual: () => openVirtualViewDialog(item.connectionId, null, { name: item.name, sql: splitStatements(item.sql, connection().engine)[0].text }),
					copySql: () => copy(item.sql),
					delete: async () => {
						const ok = await confirm({
							title: t('query.deleteConsole.title', { name: item.name }),
							message: t('query.deleteConsole.message'),
							confirmLabel: t('explorer.deleteConfirm.confirm'),
							cancelLabel: t('explorer.deleteConfirm.cancel'),
							destructive: true,
						});
						if (ok) await docs.deleteConsole(item.id);
					},
				},
			),

		file: (event: MouseEvent, item: QueryFile) =>
			run(
				event,
				[
					{ id: 'open', label: t('explorer.tree.open'), icon: FileText },
					{ id: 'reveal', label: platformText('query.reveal', 'reveal'), icon: FolderOpen },
					{ id: 'copyPath', label: t('query.copyPath'), icon: Copy },
					{ type: 'separator' },
					{ id: 'forget', label: t('query.forget'), icon: X },
				],
				{
					open: () => {
						selectDocument({ kind: 'file', id: item.id, connectionId: item.connectionId });
						connectIfNeeded();
					},
					reveal: () => docs.reveal(item.id),
					copyPath: () => copy(item.path),
					forget: () => docs.forgetFile(item.id),
				},
			),

		virtualFolder: (event: MouseEvent) => run(event, [{ id: 'new', label: t('explorer.tree.newVirtual'), icon: Plus }], { new: () => openVirtualViewDialog(connection().id) }),

		virtualView: (event: MouseEvent, view: VirtualView) =>
			run(
				event,
				[
					{ id: 'open', label: t('explorer.tree.open'), icon: Eye },
					{ id: 'edit', label: t('explorer.menu.edit'), icon: Pencil },
					{ id: 'copySql', label: t('explorer.tree.copySql'), icon: ClipboardCopy },
					{ type: 'separator' },
					{ id: 'delete', label: t('explorer.menu.delete'), icon: Trash2, danger: true },
				],
				{
					open: () => {
						selectVirtualView(view);
						connectIfNeeded();
					},
					edit: () => openVirtualViewDialog(view.connectionId, view.id),
					copySql: () => copy(view.sql),
					delete: async () => {
						const ok = await confirm({
							title: t('virtualView.deleteConfirm.title', { name: view.name }),
							message: t('virtualView.deleteConfirm.message'),
							confirmLabel: t('explorer.deleteConfirm.confirm'),
							cancelLabel: t('explorer.deleteConfirm.cancel'),
							destructive: true,
						});
						if (ok) await deleteVirtualView(view.id);
					},
				},
			),
	};
}
