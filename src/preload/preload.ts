import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { DdlAction } from '../shared/ddl';
import { PLATFORM_INFO_IPC, type PlatformInfo } from '../shared/platformInfo';
import type { PerformanceReport, PerformanceRequest } from '../shared/performance';
import type { QueryParams } from '../shared/sqlParams';
import type { HeldTransaction } from '../shared/transactions';
import type { CursorPage } from '../shared/cursors';
import type { Workspace, WorkspaceInput, WorkspaceTab } from '../shared/workspaces';
import type { Board, BoardInput, WidgetSource } from '../shared/boards';
import type { QueryBookEntry, QueryBookInput } from '../shared/queryBook';
import type { CopilotChatSnapshot, CopilotChatSummary, CopilotContext, CopilotEvent, CopilotProvider, CopilotSettingsPatch, CopilotSettingsView, CopilotTestResult, CopilotUiResult } from '../shared/copilot';
import type { DesignRequest, DesignResponse } from '../shared/tableDesign';
import type { CascadeRequest, CascadeResponse } from '../shared/rowCascade';
import { CLI_TOOLS_IPC, type CliTool, type CliToolInfo } from '../shared/cliTools';
import { BACKUP_IPC, type BackupEvent, type BackupFileInfo, type BackupRequest, type CommandPreview, type DumpTool, type JobStarted, type RestoreRequest, type ToolInfo } from '../shared/backup';
import type { MongoAdminRequest, MongoAdminResponse } from '../shared/mongoAdmin';
import type { QueueAction, QueueStatus, SchedulerRequest, SchedulerResponse, QueueMetrics, LimitsRequest, JobLookup } from '../shared/bullmq';
import type { StorageRequest, StorageResponse } from '../shared/objectStorage';
import type { BrokerRequest, BrokerResponse } from '../shared/broker';
import type { KafkaRequest, KafkaResponse } from '../shared/kafka';
import type { TimeSeriesRequest, TimeSeriesResponse } from '../shared/timeseries';
import type { CloudQueueRequest, CloudQueueResponse } from '../shared/cloudQueue';
import type { NatsRequest, NatsResponse } from '../shared/nats';
import type { RedisRequest, RedisResponse } from '../shared/redisBrowser';
import type { KvRequest, KvResponse } from '../shared/kvStore';
import type { SearchAdminRequest, SearchAdminResponse } from '../shared/searchAdmin';
import type { BigtableRequest, BigtableResponse } from '../shared/bigtable';
import type { DocumentsRequest, DocumentsResponse } from '../shared/documents';
import type { CheckResult, FileSample, ImportFile, ImportPlan, ImportProgress, ImportSummary, ParseSettings } from '../shared/dataImport';
import type { InspectRequest, InspectResponse } from '../shared/inspect';
import type { PinnedResult } from '../shared/pinnedResults';
import type { CloudImportProvider, CloudImportStatus, CloudScanRequest, ImportCandidate, ImportSource, SealedSecrets } from '../shared/importers';
import type {
	ArrangeRequest,
	KubeProxyLookup,
	LogEntry,
	ObjectDefinition,
	ObjectGroup,
	ObjectKind,
	QueryResult,
	UpdateConnectionResult,
	VirtualView,
	VirtualViewInput,
	TableDetails,
	ExportFormat,
	CellValue,
	ExportOutcome,
	HistoryEntry,
	ColumnCatalog,
	ActivitySession,
	ConnectResult,
	ImportResult,
	ImportOptions,
	ExportRequest,
	ExportResult,
	KubeTarget,
	KubeSecretInfo,
	KubeSelection,
	KubeNamespaces,
	ConnectionSecrets,
} from '../shared/ipc';
import {
	IPC,
	type Preferences,
	type SessionState,
	type UnlockResult,
	type ChangePasswordResult,
	type DeleteAccountResult,
	type TouchIdStatus,
	type TouchIdUnlockResult,
	type AppInfo,
	type Category,
	type CategoryInput,
	type Connection,
	type ConnectionInput,
	type CreateConnectionResult,
	type DbEngine,
	type SchemaInfo,
	type QueryConsole,
	type OpenTab,
	type TableChanges,
	type TableShape,
	type SchemaDiagram,
	type DiagramLayout,
	type QueryConsoleInput,
	type QueryFile,
	type QueryFileContent,
	type EnvironmentDef,
	type EnvironmentInput,
} from '../shared/ipc';

const api = {
	app: {
		info: (): Promise<AppInfo> => ipcRenderer.invoke(IPC.APP_INFO),
		/** `process.platform`, known at once (title bar, shortcut labels); see renderer/platform.ts. */
		platform: process.platform,
		/** Brotli in Node's zlib: the renderer's (De)CompressionStream has no Brotli. */
		brotli: (mode: 'compress' | 'decompress', data: Uint8Array): Promise<Uint8Array> => ipcRenderer.invoke(IPC.APP_BROTLI, mode, data),
	},
	session: {
		state: (): Promise<SessionState> => ipcRenderer.invoke(IPC.SESSION_STATE),
		createLocalAccount: (name: string, password: string): Promise<SessionState> => ipcRenderer.invoke(IPC.ACCOUNT_CREATE_LOCAL, name, password),
		unlock: (accountId: string, password: string): Promise<UnlockResult> => ipcRenderer.invoke(IPC.VAULT_UNLOCK, accountId, password),
		lock: (): Promise<SessionState> => ipcRenderer.invoke(IPC.VAULT_LOCK),
		changePassword: (current: string, next: string): Promise<ChangePasswordResult> => ipcRenderer.invoke(IPC.VAULT_CHANGE_PASSWORD, current, next),
		/** Renames the open account. */
		renameAccount: (name: string): Promise<SessionState> => ipcRenderer.invoke(IPC.ACCOUNT_RENAME, name),
		/** Deletes the open account after checking its master password; its vault goes to the trash. */
		deleteAccount: (password: string): Promise<DeleteAccountResult> => ipcRenderer.invoke(IPC.ACCOUNT_DELETE, password),
		/** Locked by main (idle, sleep); returns the unsubscribe function. */
		onLocked: (listener: () => void): (() => void) => {
			const handler = (): void => listener();
			ipcRenderer.on(IPC.SESSION_LOCKED, handler);
			return () => ipcRenderer.removeListener(IPC.SESSION_LOCKED, handler);
		},
		touchId: {
			status: (accountId: string | null): Promise<TouchIdStatus> => ipcRenderer.invoke(IPC.TOUCHID_STATUS, accountId),
			/** `reason` is the line in the system's fingerprint prompt. */
			enable: (password: string, reason: string): Promise<ChangePasswordResult | TouchIdUnlockResult> => ipcRenderer.invoke(IPC.TOUCHID_ENABLE, password, reason),
			disable: (): Promise<void> => ipcRenderer.invoke(IPC.TOUCHID_DISABLE),
			unlock: (accountId: string, reason: string): Promise<TouchIdUnlockResult> => ipcRenderer.invoke(IPC.TOUCHID_UNLOCK, accountId, reason),
		},
	},
	preferences: {
		get: (): Promise<Preferences> => ipcRenderer.invoke(IPC.PREFERENCES_GET),
		update: (patch: Partial<Preferences>): Promise<Preferences> => ipcRenderer.invoke(IPC.PREFERENCES_UPDATE, patch),
	},
	categories: {
		list: (): Promise<Category[]> => ipcRenderer.invoke(IPC.CATEGORIES_LIST),
		create: (input: CategoryInput): Promise<Category[]> => ipcRenderer.invoke(IPC.CATEGORY_CREATE, input),
		update: (id: string, patch: Partial<CategoryInput>): Promise<Category[]> => ipcRenderer.invoke(IPC.CATEGORY_UPDATE, id, patch),
		remove: (id: string): Promise<Category[]> => ipcRenderer.invoke(IPC.CATEGORY_DELETE, id),
		reorder: (ids: string[]): Promise<Category[]> => ipcRenderer.invoke(IPC.CATEGORIES_REORDER, ids),
	},
	environments: {
		list: (): Promise<EnvironmentDef[]> => ipcRenderer.invoke(IPC.ENVIRONMENTS_LIST),
		create: (input: EnvironmentInput): Promise<EnvironmentDef[]> => ipcRenderer.invoke(IPC.ENVIRONMENT_CREATE, input),
		update: (id: string, patch: Partial<EnvironmentInput>): Promise<EnvironmentDef[]> => ipcRenderer.invoke(IPC.ENVIRONMENT_UPDATE, id, patch),
		remove: (id: string): Promise<EnvironmentDef[]> => ipcRenderer.invoke(IPC.ENVIRONMENT_DELETE, id),
		reorder: (ids: string[]): Promise<EnvironmentDef[]> => ipcRenderer.invoke(IPC.ENVIRONMENTS_REORDER, ids),
	},
	logs: {
		list: (): Promise<LogEntry[]> => ipcRenderer.invoke(IPC.LOGS_LIST),
		write: (level: 'error' | 'warn' | 'info', text: string): void => ipcRenderer.send(IPC.LOGS_WRITE, level, text),
		openFile: (): Promise<void> => ipcRenderer.invoke(IPC.LOGS_OPEN_FILE),
		/** Every new entry as it is logged; returns an unsubscribe function. */
		onEntry: (listener: (entry: LogEntry) => void): (() => void) => {
			const handler = (_e: Electron.IpcRendererEvent, entry: LogEntry): void => listener(entry);
			ipcRenderer.on(IPC.LOGS_ENTRY, handler);
			return () => ipcRenderer.removeListener(IPC.LOGS_ENTRY, handler);
		},
	},
	connections: {
		list: (): Promise<Connection[]> => ipcRenderer.invoke(IPC.CONNECTIONS_LIST),
		create: (input: ConnectionInput, password: string | null, secrets?: ConnectionSecrets): Promise<CreateConnectionResult> => ipcRenderer.invoke(IPC.CONNECTION_CREATE, input, password, secrets),
		/** `password` null keeps the stored one, so does an empty or missing SSH / TLS secret. */
		update: (id: string, input: ConnectionInput, password: string | null, secrets?: ConnectionSecrets): Promise<UpdateConnectionResult> => ipcRenderer.invoke(IPC.CONNECTION_UPDATE, id, input, password, secrets),
		remove: (id: string): Promise<Connection[]> => ipcRenderer.invoke(IPC.CONNECTION_DELETE, id),
		duplicate: (id: string, name: string): Promise<CreateConnectionResult> => ipcRenderer.invoke(IPC.CONNECTION_DUPLICATE, id, name),
		arrange: (request: ArrangeRequest): Promise<Connection[]> => ipcRenderer.invoke(IPC.CONNECTIONS_ARRANGE, request),
		/** Native file picker for a file-based platform (e.g. SQLite), filtered to its extensions. */
		pickDatabaseFile: (engine: DbEngine): Promise<string | null> => ipcRenderer.invoke(IPC.DIALOG_PICK_DATABASE_FILE, engine),
		/** Native file picker for a certificate, a TLS key or an SSH key; starts at `current` if given. */
		pickFile: (kind: 'certificate' | 'key' | 'sshKey', current?: string): Promise<string | null> => ipcRenderer.invoke(IPC.DIALOG_PICK_FILE, kind, current),
		/** Trusts the SSH host key the last connect attempt asked about (see ConnectResult.hostKey). */
		trustHostKey: (id: string, fingerprint: string): Promise<void> => ipcRenderer.invoke(IPC.CONNECTION_TRUST_HOST_KEY, id, fingerprint),
		connect: (id: string): Promise<ConnectResult> => ipcRenderer.invoke(IPC.CONNECTION_CONNECT, id),
		disconnect: (id: string): Promise<void> => ipcRenderer.invoke(IPC.CONNECTION_DISCONNECT, id),
		schemas: (id: string): Promise<SchemaInfo[]> => ipcRenderer.invoke(IPC.CONNECTION_SCHEMAS, id),
		/** Schemas from the last connect of each connection (stored in the vault). */
		schemaCache: (): Promise<Record<string, SchemaInfo[]>> => ipcRenderer.invoke(IPC.CONNECTION_SCHEMA_CACHE),
		/** Extensions, roles, users, … (outside the schemas). */
		objects: (id: string): Promise<ObjectGroup[]> => ipcRenderer.invoke(IPC.CONNECTION_OBJECTS, id),
		/** A user's or role's definition read by the driver (platforms without SQL). */
		objectDefinition: (id: string, kind: ObjectKind, name: string, detail?: string): Promise<ObjectDefinition | null> => ipcRenderer.invoke(IPC.CONNECTION_OBJECT_DEFINITION, id, kind, name, detail),
		/** `params`: values of the statement's `:name` parameters, bound by the driver (see shared/sqlParams). */
		query: (id: string, sql: string, maxRows?: number, schema?: string, params?: QueryParams): Promise<QueryResult> => ipcRenderer.invoke(IPC.CONNECTION_QUERY, id, sql, maxRows, schema, params),
		cancel: (id: string): Promise<void> => ipcRenderer.invoke(IPC.CONNECTION_CANCEL, id),
		/** Rename / truncate / drop: `execute: false` returns the statement for the preview. */
		ddl: (id: string, action: DdlAction, execute: boolean): Promise<string> => ipcRenderer.invoke(IPC.CONNECTION_DDL, id, action, execute),
		/** The structure editor: read a table's structure, preview and run the statements of a design. */
		tableDesign: (id: string, request: DesignRequest): Promise<DesignResponse> => ipcRenderer.invoke(IPC.CONNECTION_TABLE_DESIGN, id, request),
		/** Delete rows with the rows referencing them, or give a row a new key everywhere: plan, then run what it showed. */
		rowCascade: (id: string, request: CascadeRequest): Promise<CascadeResponse> => ipcRenderer.invoke(IPC.CONNECTION_ROW_CASCADE, id, request),
		/** MongoDB: new collections, indexes and validators (preview, then run what it showed). */
		mongoAdmin: (id: string, request: MongoAdminRequest): Promise<MongoAdminResponse> => ipcRenderer.invoke(IPC.CONNECTION_MONGO_ADMIN, id, request),
		/** Connections main still has open (a reloaded window picks them up). */
		active: (): Promise<Record<string, ConnectResult>> => ipcRenderer.invoke(IPC.CONNECTION_ACTIVE),
		activity: (id: string): Promise<ActivitySession[]> => ipcRenderer.invoke(IPC.CONNECTION_ACTIVITY, id),
		/** What the product adds on the connection page (QuestDB, CrateDB, Redpanda, …; read-only). */
		platformInfo: (id: string): Promise<PlatformInfo> => ipcRenderer.invoke(PLATFORM_INFO_IPC, id),
		/** The performance tab: statement statistics, indexes, tables, locks (read-only). */
		performance: (id: string, request: PerformanceRequest): Promise<PerformanceReport> => ipcRenderer.invoke(IPC.CONNECTION_PERFORMANCE, id, request),
		terminate: (id: string, sessionId: string, cancel: boolean): Promise<void> => ipcRenderer.invoke(IPC.CONNECTION_TERMINATE, id, sessionId, cancel),
		columnCatalog: (id: string): Promise<ColumnCatalog> => ipcRenderer.invoke(IPC.CONNECTION_COLUMN_CATALOG, id),
		tableDetails: (id: string, schema: string, table: string): Promise<TableDetails> => ipcRenderer.invoke(IPC.CONNECTION_TABLE_DETAILS, id, schema, table),
		/** BullMQ queues in Redis: pause, resume, retry all failed jobs; `status` reads only. */
		/** The Redis key browser: list keys, read one, change one. */
		/** Document databases: pages of documents, replace / add / delete one. */
		documents: (id: string, request: DocumentsRequest): Promise<DocumentsResponse> => ipcRenderer.invoke(IPC.CONNECTION_DOCUMENTS, id, request),
		redis: (id: string, request: RedisRequest): Promise<RedisResponse> => ipcRenderer.invoke(IPC.CONNECTION_REDIS, id, request),
		storage: (id: string, request: StorageRequest): Promise<StorageResponse> => ipcRenderer.invoke(IPC.CONNECTION_STORAGE, id, request),
		broker: (id: string, request: BrokerRequest): Promise<BrokerResponse> => ipcRenderer.invoke(IPC.CONNECTION_BROKER, id, request),
		/** Kafka: topics, consumer groups and messages (see shared/kafka). */
		kafka: (id: string, request: KafkaRequest): Promise<KafkaResponse> => ipcRenderer.invoke(IPC.CONNECTION_KAFKA, id, request),
		/** SQS, Pub/Sub and Service Bus: queues, topics, subscriptions and messages (see shared/cloudQueue). */
		cloudQueue: (id: string, request: CloudQueueRequest): Promise<CloudQueueResponse> => ipcRenderer.invoke(IPC.CONNECTION_CLOUD_QUEUE, id, request),
		/** NATS: core tools, JetStream streams, key/value buckets and object stores (see shared/nats). */
		nats: (id: string, request: NatsRequest): Promise<NatsResponse> => ipcRenderer.invoke(IPC.CONNECTION_NATS, id, request),
		/** Memcached, etcd, Consul: the key/value browser, overview and statistics (see shared/kvStore). */
		kv: (id: string, request: KvRequest): Promise<KvResponse> => ipcRenderer.invoke(IPC.CONNECTION_KV, id, request),
		/** Meilisearch, Typesense, Solr, CouchDB: overview and index settings (see shared/searchAdmin). */
		searchAdmin: (id: string, request: SearchAdminRequest): Promise<SearchAdminResponse> => ipcRenderer.invoke(IPC.CONNECTION_SEARCH_ADMIN, id, request),
		bigtable: (id: string, request: BigtableRequest): Promise<BigtableResponse> => ipcRenderer.invoke(IPC.CONNECTION_BIGTABLE, id, request),
		/** InfluxDB and Prometheus: ranged queries, writes, status and completion data (see shared/timeseries). */
		timeseries: (id: string, request: TimeSeriesRequest): Promise<TimeSeriesResponse> => ipcRenderer.invoke(IPC.CONNECTION_TIMESERIES, id, request),
		/** Where a dropped file is on disk (for uploads); empty for files that are not on disk. */
		pathOf: (file: File): string => webUtils.getPathForFile(file),
		queueAction: (id: string, schema: string, table: string, action: QueueAction): Promise<QueueStatus> => ipcRenderer.invoke(IPC.CONNECTION_QUEUE_ACTION, id, schema, table, action),
		queueLimits: (id: string, schema: string, table: string, request: LimitsRequest): Promise<QueueStatus> => ipcRenderer.invoke(IPC.CONNECTION_QUEUE_LIMITS, id, schema, table, request),
		queueJob: (id: string, schema: string, table: string, jobId: string): Promise<JobLookup> => ipcRenderer.invoke(IPC.CONNECTION_QUEUE_JOB, id, schema, table, jobId),
		queueMetrics: (id: string, schema: string, table: string, minutes: number): Promise<QueueMetrics> => ipcRenderer.invoke(IPC.CONNECTION_QUEUE_METRICS, id, schema, table, minutes),
		queueSchedulers: (id: string, schema: string, table: string, request: SchedulerRequest): Promise<SchedulerResponse> => ipcRenderer.invoke(IPC.CONNECTION_QUEUE_SCHEDULERS, id, schema, table, request),
		exportRows: (id: string, format: ExportFormat, name: string, columns: string[], rows: CellValue[][], table?: { schema: string; name: string }): Promise<ExportOutcome> =>
			ipcRenderer.invoke(IPC.EXPORT_ROWS, id, format, name, columns, rows, table),
		/** Runs a read again for the file; through a cursor (no row cap) where the connection has one. `options`: the console's schema and parameter values. */
		exportQuery: (id: string, sql: string, format: ExportFormat, name: string, table?: { schema: string; name: string }, options?: { schema?: string; params?: QueryParams }): Promise<ExportOutcome> =>
			ipcRenderer.invoke(IPC.EXPORT_QUERY, id, sql, format, name, table, options),
		previewChanges: (id: string, schema: string, table: string, changes: TableChanges): Promise<string[]> => ipcRenderer.invoke(IPC.CONNECTION_PREVIEW_CHANGES, id, schema, table, changes),
		/** First rows of a table or view. */
		diagram: (id: string, schema: string): Promise<SchemaDiagram> => ipcRenderer.invoke(IPC.CONNECTION_DIAGRAM, id, schema),
		diagramLayout: (id: string, schema: string): Promise<DiagramLayout> => ipcRenderer.invoke(IPC.DIAGRAM_LAYOUT_GET, id, schema),
		saveDiagramLayout: (id: string, schema: string, layout: DiagramLayout): Promise<void> => ipcRenderer.invoke(IPC.DIAGRAM_LAYOUT_SAVE, id, schema, layout),
		tableInfo: (id: string, schema: string, table: string): Promise<TableShape> => ipcRenderer.invoke(IPC.CONNECTION_TABLE_INFO, id, schema, table),
		applyChanges: (id: string, schema: string, table: string, changes: TableChanges): Promise<void> => ipcRenderer.invoke(IPC.CONNECTION_APPLY_CHANGES, id, schema, table, changes),
		tableRows: (id: string, schema: string, table: string, filter?: { where?: string; orderBy?: string }, limit?: number, offset?: number): Promise<QueryResult> =>
			ipcRenderer.invoke(IPC.CONNECTION_TABLE_ROWS, id, schema, table, filter, limit, offset),
		tableCount: (id: string, schema: string, table: string, filter?: { where?: string; orderBy?: string }): Promise<number> => ipcRenderer.invoke(IPC.CONNECTION_TABLE_COUNT, id, schema, table, filter),
		/** Read-only: rows pointing at a row (counted up to a cap) and column profiles; `cancel` drops a request's remaining statements. */
		inspect: (id: string, request: InspectRequest): Promise<InspectResponse> => ipcRenderer.invoke(IPC.CONNECTION_INSPECT, id, request),
	},
	history: {
		list: (connectionId: string): Promise<HistoryEntry[]> => ipcRenderer.invoke(IPC.HISTORY_LIST, connectionId),
		add: (entry: Omit<HistoryEntry, 'id' | 'at'>): Promise<void> => ipcRenderer.invoke(IPC.HISTORY_ADD, entry),
		clear: (connectionId: string): Promise<void> => ipcRenderer.invoke(IPC.HISTORY_CLEAR, connectionId),
	},
	imports: {
		/** Data sources found in DataGrip / IntelliJ and DBeaver on this machine. */
		detect: (): Promise<ImportSource[]> => ipcRenderer.invoke(IPC.IMPORT_DETECT),
		/** Picks a file (dataSources.xml, data-sources.json, servers.json, URL list) and reads it. */
		file: (): Promise<ImportSource | null> => ipcRenderer.invoke(IPC.IMPORT_FILE),
		text: (text: string): Promise<ImportSource | null> => ipcRenderer.invoke(IPC.IMPORT_TEXT, text),
		create: (candidates: ImportCandidate[], options: ImportOptions): Promise<ImportResult> => ipcRenderer.invoke(IPC.IMPORT_CREATE, candidates, options),
		/** Whether the password opens a tystie file's sealed secrets. */
		unlock: (sealed: SealedSecrets, password: string): Promise<boolean> => ipcRenderer.invoke(IPC.IMPORT_UNLOCK, sealed, password),
		/** Whether gcloud / aws / az is installed and signed in, and its projects, profiles or subscriptions. */
		cloudStatus: (provider: CloudImportProvider): Promise<CloudImportStatus> => ipcRenderer.invoke(IPC.IMPORT_CLOUD_STATUS, provider),
		/** The databases the CLI's account can see there. */
		cloudScan: (request: CloudScanRequest): Promise<ImportSource> => ipcRenderer.invoke(IPC.IMPORT_CLOUD_SCAN, request),
		/** Saves the chosen connections as a tystie file (asks where); null when cancelled. */
		export: (request: ExportRequest): Promise<ExportResult | null> => ipcRenderer.invoke(IPC.EXPORT_CONNECTIONS, request),
	},
	/** Rows from CSV / TSV, JSON / NDJSON and Excel files into a table (see shared/dataImport). */
	dataImport: {
		/** The file picker; null when cancelled. */
		pick: (): Promise<ImportFile | null> => ipcRenderer.invoke(IPC.DATA_IMPORT_PICK),
		/** A dropped file, by its path (see connections.pathOf). */
		open: (path: string): Promise<ImportFile> => ipcRenderer.invoke(IPC.DATA_IMPORT_OPEN, path),
		sample: (token: string, settings: ParseSettings): Promise<FileSample> => ipcRenderer.invoke(IPC.DATA_IMPORT_SAMPLE, token, settings),
		/** Reads the whole file with the rules; null when a newer check replaced it. */
		check: (id: string, token: string, plan: ImportPlan): Promise<CheckResult | null> => ipcRenderer.invoke(IPC.DATA_IMPORT_CHECK, id, token, plan),
		preview: (id: string, token: string, plan: ImportPlan): Promise<{ text: string; rows: number; statements: number }> => ipcRenderer.invoke(IPC.DATA_IMPORT_PREVIEW, id, token, plan),
		/** Resolves when the import is over; progress arrives through onProgress. */
		run: (id: string, token: string, plan: ImportPlan, jobId: string): Promise<ImportSummary> => ipcRenderer.invoke(IPC.DATA_IMPORT_RUN, id, token, plan, jobId),
		cancel: (jobId: string): Promise<void> => ipcRenderer.invoke(IPC.DATA_IMPORT_CANCEL, jobId),
		close: (token: string): Promise<void> => ipcRenderer.invoke(IPC.DATA_IMPORT_CLOSE, token),
		onProgress: (listener: (progress: ImportProgress) => void): (() => void) => {
			const handler = (_e: Electron.IpcRendererEvent, progress: ImportProgress): void => listener(progress);
			ipcRenderer.on(IPC.DATA_IMPORT_PROGRESS, handler);
			return () => ipcRenderer.removeListener(IPC.DATA_IMPORT_PROGRESS, handler);
		},
	},
	workspace: {
		tabs: (): Promise<OpenTab[]> => ipcRenderer.invoke(IPC.WORKSPACE_TABS_GET),
		saveTabs: (tabs: OpenTab[]): Promise<void> => ipcRenderer.invoke(IPC.WORKSPACE_TABS_SAVE, tabs),
		/** The last tabs of each connection (brought back when it connects again). */
		recent: (): Promise<Record<string, WorkspaceTab[]>> => ipcRenderer.invoke(IPC.WORKSPACE_RECENT_GET),
		saveRecent: (connectionId: string, tabs: WorkspaceTab[]): Promise<void> => ipcRenderer.invoke(IPC.WORKSPACE_RECENT_SAVE, connectionId, tabs),
		/** Named workspaces; saving under an existing name replaces it. */
		list: (): Promise<Workspace[]> => ipcRenderer.invoke(IPC.WORKSPACES_LIST),
		save: (input: WorkspaceInput): Promise<Workspace[]> => ipcRenderer.invoke(IPC.WORKSPACE_SAVE, input),
		rename: (id: string, name: string): Promise<Workspace[]> => ipcRenderer.invoke(IPC.WORKSPACE_RENAME, id, name),
		remove: (id: string): Promise<Workspace[]> => ipcRenderer.invoke(IPC.WORKSPACE_DELETE, id),
		/** Puts the workspaces in this order (Manage workspaces). */
		reorder: (ids: string[]): Promise<Workspace[]> => ipcRenderer.invoke(IPC.WORKSPACE_REORDER, ids),
	},
	/** Transactions a console holds open on protected environments (see shared/transactions). */
	transactions: {
		supported: (connectionId: string): Promise<boolean> => ipcRenderer.invoke(IPC.TRANSACTION_SUPPORTED, connectionId),
		query: (key: string, connectionId: string, sql: string, maxRows?: number, schema?: string, params?: QueryParams): Promise<QueryResult> => ipcRenderer.invoke(IPC.TRANSACTION_QUERY, key, connectionId, sql, maxRows, schema, params),
		commit: (key: string): Promise<'committed' | 'rolledBack'> => ipcRenderer.invoke(IPC.TRANSACTION_COMMIT, key),
		rollback: (key: string): Promise<'committed' | 'rolledBack'> => ipcRenderer.invoke(IPC.TRANSACTION_ROLLBACK, key),
		cancel: (key: string): Promise<void> => ipcRenderer.invoke(IPC.TRANSACTION_CANCEL, key),
		list: (): Promise<HeldTransaction[]> => ipcRenderer.invoke(IPC.TRANSACTION_LIST),
	},
	/** Console results read through an open cursor in main (see shared/cursors); `handle` is made up by the console. */
	cursors: {
		supported: (connectionId: string): Promise<boolean> => ipcRenderer.invoke(IPC.CURSOR_SUPPORTED, connectionId),
		/** Runs a read with its first `rows` rows (after `skip`); `open`: the cursor stays open for `fetch`. Other statements run as a plain query. */
		open: (request: { handle: string; connectionId: string; sql: string; rows: number; schema?: string; params?: QueryParams; skip?: number }): Promise<CursorPage> => ipcRenderer.invoke(IPC.CURSOR_OPEN, request),
		/** The next rows; null when the cursor is gone (timed out, disconnected): run again then. */
		fetch: (handle: string, rows: number): Promise<CursorPage | null> => ipcRenderer.invoke(IPC.CURSOR_FETCH, handle, rows),
		close: (handle: string): Promise<void> => ipcRenderer.invoke(IPC.CURSOR_CLOSE, handle),
	},
	consoles: {
		list: (): Promise<QueryConsole[]> => ipcRenderer.invoke(IPC.CONSOLES_LIST),
		save: (input: QueryConsoleInput): Promise<QueryConsole> => ipcRenderer.invoke(IPC.CONSOLE_SAVE, input),
		remove: (id: string): Promise<QueryConsole[]> => ipcRenderer.invoke(IPC.CONSOLE_DELETE, id),
		/** Pinned results kept with their consoles. */
		pins: (): Promise<PinnedResult[]> => ipcRenderer.invoke(IPC.CONSOLE_PINS_LIST),
		/** Keeps a console's pinned result (capped in main), or forgets it with null. */
		savePin: (consoleId: string, pin: PinnedResult | null): Promise<void> => ipcRenderer.invoke(IPC.CONSOLE_PIN_SAVE, consoleId, pin),
		/** The last parameter values per console or file (kept in the vault). */
		params: (): Promise<Record<string, QueryParams>> => ipcRenderer.invoke(IPC.CONSOLE_PARAMS_LIST),
		saveParams: (key: string, params: QueryParams): Promise<void> => ipcRenderer.invoke(IPC.CONSOLE_PARAMS_SAVE, key, params),
	},
	/** The Query Book: saved queries and snippets of the account, for every connection. */
	queryBook: {
		list: (): Promise<QueryBookEntry[]> => ipcRenderer.invoke(IPC.QUERY_BOOK_LIST),
		save: (input: QueryBookInput): Promise<{ entries: QueryBookEntry[]; id: string }> => ipcRenderer.invoke(IPC.QUERY_BOOK_SAVE, input),
		remove: (id: string): Promise<QueryBookEntry[]> => ipcRenderer.invoke(IPC.QUERY_BOOK_DELETE, id),
	},
	queryFiles: {
		list: (): Promise<QueryFile[]> => ipcRenderer.invoke(IPC.QUERY_FILES_LIST),
		/** Shows the open dialog; null when cancelled. */
		open: (connectionId: string): Promise<QueryFileContent | null> => ipcRenderer.invoke(IPC.QUERY_FILE_OPEN, connectionId),
		read: (id: string): Promise<QueryFileContent> => ipcRenderer.invoke(IPC.QUERY_FILE_READ, id),
		write: (id: string, content: string): Promise<void> => ipcRenderer.invoke(IPC.QUERY_FILE_WRITE, id, content),
		/** Shows the save dialog; null when cancelled. */
		saveAs: (connectionId: string, content: string, suggestedName: string): Promise<QueryFile | null> => ipcRenderer.invoke(IPC.QUERY_FILE_SAVE_AS, connectionId, content, suggestedName),
		forget: (id: string): Promise<QueryFile[]> => ipcRenderer.invoke(IPC.QUERY_FILE_FORGET, id),
		reveal: (id: string): Promise<void> => ipcRenderer.invoke(IPC.QUERY_FILE_REVEAL, id),
	},
	virtualViews: {
		list: (): Promise<VirtualView[]> => ipcRenderer.invoke(IPC.VIRTUAL_VIEWS_LIST),
		save: (input: VirtualViewInput): Promise<{ views: VirtualView[]; id: string }> => ipcRenderer.invoke(IPC.VIRTUAL_VIEW_SAVE, input),
		remove: (id: string): Promise<VirtualView[]> => ipcRenderer.invoke(IPC.VIRTUAL_VIEW_DELETE, id),
	},
	/** Boards ("Views" in the UI). */
	boards: {
		list: (): Promise<Board[]> => ipcRenderer.invoke(IPC.BOARDS_LIST),
		save: (input: BoardInput): Promise<{ boards: Board[]; id: string }> => ipcRenderer.invoke(IPC.BOARD_SAVE, input),
		remove: (id: string): Promise<Board[]> => ipcRenderer.invoke(IPC.BOARD_DELETE, id),
		/** Runs a widget's source read-only on `connectionId` (at most WIDGET_ROWS_MAX rows). */
		/** `params`: the board's value variables (boardParams); main binds those the statement uses. */
		run: (connectionId: string, source: WidgetSource, params?: QueryParams): Promise<QueryResult> => ipcRenderer.invoke(IPC.BOARD_RUN, connectionId, source, params),
	},
	cloud: {
		/** Cloud SQL proxies that serve an instance, in one kubectl context or (without one) in all of them. */
		kubeProxies: (instanceConnectionName: string, refresh: boolean = false, context?: string): Promise<KubeProxyLookup> => ipcRenderer.invoke(IPC.CLOUD_KUBE_PROXIES, instanceConnectionName, refresh, context),
		/** kubectl contexts, namespaces and forwardable targets (proxy settings). */
		kubeContexts: (): Promise<string[]> => ipcRenderer.invoke(IPC.KUBE_CONTEXTS),
		kubeNamespaces: (context: string): Promise<KubeNamespaces> => ipcRenderer.invoke(IPC.KUBE_NAMESPACES, context),
		kubeTargets: (context: string, namespace: string): Promise<KubeTarget[]> => ipcRenderer.invoke(IPC.KUBE_TARGETS, context, namespace),
		/** Secrets of a namespace with their key names (never values). */
		kubeSecrets: (context: string, namespace: string): Promise<KubeSecretInfo[]> => ipcRenderer.invoke(IPC.KUBE_SECRETS, context, namespace),
		/** Pods a label selector matches, ready ones first. */
		kubeSelect: (context: string, namespace: string, selector: string): Promise<KubeSelection> => ipcRenderer.invoke(IPC.KUBE_SELECT, context, namespace, selector),
	},
	/** kubectl, aws, gcloud, az, … for the tunnels and the cloud import (see shared/cliTools). `fresh`: ask the versions again. */
	cliTools: {
		list: (fresh: boolean = false): Promise<CliToolInfo[]> => ipcRenderer.invoke(CLI_TOOLS_IPC.LIST, fresh),
		pick: (tool: CliTool): Promise<string | null> => ipcRenderer.invoke(CLI_TOOLS_IPC.PICK, tool),
	},
	/** Backup and restore with the databases' own tools (see shared/backup). */
	backup: {
		tools: (): Promise<ToolInfo[]> => ipcRenderer.invoke(BACKUP_IPC.TOOLS),
		pickTool: (tool: DumpTool): Promise<string | null> => ipcRenderer.invoke(BACKUP_IPC.PICK_TOOL, tool),
		pickTarget: (suggested: string): Promise<string | null> => ipcRenderer.invoke(BACKUP_IPC.PICK_TARGET, suggested),
		pickSource: (): Promise<string | null> => ipcRenderer.invoke(BACKUP_IPC.PICK_SOURCE),
		preview: (request: BackupRequest): Promise<CommandPreview> => ipcRenderer.invoke(BACKUP_IPC.PREVIEW, request),
		start: (request: BackupRequest): Promise<JobStarted> => ipcRenderer.invoke(BACKUP_IPC.START, request),
		inspect: (file: string): Promise<BackupFileInfo> => ipcRenderer.invoke(BACKUP_IPC.INSPECT, file),
		databases: (connectionId: string): Promise<string[]> => ipcRenderer.invoke(BACKUP_IPC.DATABASES, connectionId),
		restorePreview: (request: RestoreRequest): Promise<CommandPreview> => ipcRenderer.invoke(BACKUP_IPC.RESTORE_PREVIEW, request),
		restore: (request: RestoreRequest): Promise<JobStarted> => ipcRenderer.invoke(BACKUP_IPC.RESTORE, request),
		cancel: (jobId: string): Promise<void> => ipcRenderer.invoke(BACKUP_IPC.CANCEL, jobId),
		reveal: (file: string): Promise<void> => ipcRenderer.invoke(BACKUP_IPC.REVEAL, file),
		onEvent: (listener: (event: BackupEvent) => void): (() => void) => {
			const handler = (_e: Electron.IpcRendererEvent, event: BackupEvent): void => listener(event);
			ipcRenderer.on(BACKUP_IPC.EVENT, handler);
			return () => ipcRenderer.removeListener(BACKUP_IPC.EVENT, handler);
		},
	},
	copilot: {
		/** Settings without keys: only whether one is stored per provider. */
		settings: (): Promise<CopilotSettingsView> => ipcRenderer.invoke(IPC.COPILOT_SETTINGS_GET),
		updateSettings: (patch: CopilotSettingsPatch): Promise<CopilotSettingsView> => ipcRenderer.invoke(IPC.COPILOT_SETTINGS_UPDATE, patch),
		/** Stores the key in the vault; it is never sent back. */
		setKey: (provider: CopilotProvider, key: string): Promise<CopilotSettingsView> => ipcRenderer.invoke(IPC.COPILOT_KEY_SET, provider, key),
		removeKey: (provider: CopilotProvider): Promise<CopilotSettingsView> => ipcRenderer.invoke(IPC.COPILOT_KEY_REMOVE, provider),
		/** `key`: test a typed key before saving it; omitted: the saved one. */
		test: (provider: CopilotProvider, model: string, baseUrl: string, key?: string): Promise<CopilotTestResult> => ipcRenderer.invoke(IPC.COPILOT_TEST, provider, model, baseUrl, key),
		/** Starts an answer (a new id starts a conversation); it arrives through onEvent. */
		send: (chatId: string, text: string, context: CopilotContext): Promise<CopilotChatSummary> => ipcRenderer.invoke(IPC.COPILOT_SEND, chatId, text, context),
		stop: (chatId: string): Promise<void> => ipcRenderer.invoke(IPC.COPILOT_STOP, chatId),
		reset: (chatId: string): Promise<void> => ipcRenderer.invoke(IPC.COPILOT_RESET, chatId),
		/** Saved conversations, newest first. */
		chats: (): Promise<CopilotChatSummary[]> => ipcRenderer.invoke(IPC.COPILOT_CHATS_LIST),
		loadChat: (chatId: string): Promise<CopilotChatSnapshot | null> => ipcRenderer.invoke(IPC.COPILOT_CHAT_LOAD, chatId),
		renameChat: (chatId: string, title: string): Promise<void> => ipcRenderer.invoke(IPC.COPILOT_CHAT_RENAME, chatId, title),
		deleteChat: (chatId: string): Promise<void> => ipcRenderer.invoke(IPC.COPILOT_CHAT_DELETE, chatId),
		/** Answer to a `ui` event (something main asked the window to do). */
		uiResult: (requestId: string, result: CopilotUiResult): Promise<void> => ipcRenderer.invoke(IPC.COPILOT_UI_RESULT, requestId, result),
		onEvent: (listener: (event: CopilotEvent) => void): (() => void) => {
			const handler = (_e: Electron.IpcRendererEvent, event: CopilotEvent): void => listener(event);
			ipcRenderer.on(IPC.COPILOT_EVENT, handler);
			return () => ipcRenderer.removeListener(IPC.COPILOT_EVENT, handler);
		},
	},
};

export type Api = typeof api;

contextBridge.exposeInMainWorld('api', api);
