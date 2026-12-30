import type { Locale } from './i18n';
import { PLATFORM_IDS, type AuthMethod, type CloudTarget, type PlatformId } from './platforms';
import type { SealedSecrets } from './importers';
import type { ToolPaths } from './backup';
import type { WriteSafety } from './writeSafety';

export const IPC = {
	APP_INFO: 'app:info',
	APP_BROTLI: 'app:brotli',
	PREFERENCES_GET: 'preferences:get',
	PREFERENCES_UPDATE: 'preferences:update',
	SESSION_STATE: 'session:state',
	ACCOUNT_CREATE_LOCAL: 'account:createLocal',
	ACCOUNT_RENAME: 'account:rename',
	ACCOUNT_DELETE: 'account:delete',
	VAULT_UNLOCK: 'vault:unlock',
	VAULT_LOCK: 'vault:lock',
	VAULT_CHANGE_PASSWORD: 'vault:changePassword',
	TOUCHID_STATUS: 'touchId:status',
	TOUCHID_ENABLE: 'touchId:enable',
	TOUCHID_DISABLE: 'touchId:disable',
	TOUCHID_UNLOCK: 'touchId:unlock',
	/** main → renderer push: the vault was locked by main (idle, sleep). */
	SESSION_LOCKED: 'session:locked',
	CATEGORIES_LIST: 'categories:list',
	CATEGORY_CREATE: 'category:create',
	CATEGORY_UPDATE: 'category:update',
	CATEGORY_DELETE: 'category:delete',
	CATEGORIES_REORDER: 'categories:reorder',
	ENVIRONMENTS_LIST: 'environments:list',
	ENVIRONMENT_CREATE: 'environment:create',
	ENVIRONMENT_UPDATE: 'environment:update',
	ENVIRONMENT_DELETE: 'environment:delete',
	ENVIRONMENTS_REORDER: 'environments:reorder',
	LOGS_LIST: 'logs:list',
	LOGS_WRITE: 'logs:write',
	LOGS_OPEN_FILE: 'logs:openFile',
	/** main → renderer push */
	LOGS_ENTRY: 'logs:entry',
	CONNECTIONS_LIST: 'connections:list',
	CONNECTION_CREATE: 'connection:create',
	CONNECTION_UPDATE: 'connection:update',
	CONNECTION_DELETE: 'connection:delete',
	CONNECTION_DUPLICATE: 'connection:duplicate',
	CONNECTIONS_ARRANGE: 'connections:arrange',
	CONNECTION_SCHEMA_CACHE: 'connection:schemaCache',
	CONNECTION_OBJECTS: 'connection:objects',
	CONNECTION_OBJECT_DEFINITION: 'connection:objectDefinition',
	CONNECTION_QUERY: 'connection:query',
	CONNECTION_TABLE_ROWS: 'connection:tableRows',
	CONNECTION_TABLE_COUNT: 'connection:tableCount',
	/** Foreign key counts and column profiles (see shared/inspect). */
	CONNECTION_INSPECT: 'connection:inspect',
	CONNECTION_TABLE_INFO: 'connection:tableInfo',
	CONNECTION_CANCEL: 'connection:cancel',
	CONNECTION_TABLE_DETAILS: 'connection:tableDetails',
	CONNECTION_QUEUE_ACTION: 'connection:queueAction',
	CONNECTION_QUEUE_SCHEDULERS: 'connection:queueSchedulers',
	CONNECTION_QUEUE_METRICS: 'connection:queueMetrics',
	CONNECTION_QUEUE_LIMITS: 'connection:queueLimits',
	CONNECTION_QUEUE_JOB: 'connection:queueJob',
	CONNECTION_REDIS: 'connection:redis',
	CONNECTION_STORAGE: 'connection:storage',
	CONNECTION_BROKER: 'connection:broker',
	CONNECTION_KAFKA: 'connection:kafka',
	CONNECTION_CLOUD_QUEUE: 'connection:cloudQueue',
	CONNECTION_NATS: 'connection:nats',
	CONNECTION_KV: 'connection:kv',
	CONNECTION_SEARCH_ADMIN: 'connection:searchAdmin',
	CONNECTION_BIGTABLE: 'connection:bigtable',
	CONNECTION_TIMESERIES: 'connection:timeseries',
	CONNECTION_DOCUMENTS: 'connection:documents',
	CONNECTION_COLUMN_CATALOG: 'connection:columnCatalog',
	HISTORY_LIST: 'history:list',
	HISTORY_ADD: 'history:add',
	HISTORY_CLEAR: 'history:clear',
	CONNECTION_ACTIVITY: 'connection:activity',
	CONNECTION_PERFORMANCE: 'connection:performance',
	CONNECTION_DDL: 'connection:ddl',
	CONNECTION_TABLE_DESIGN: 'connection:tableDesign',
	CONNECTION_ROW_CASCADE: 'connection:rowCascade',
	CONNECTION_MONGO_ADMIN: 'connection:mongoAdmin',
	CONNECTION_TERMINATE: 'connection:terminate',
	EXPORT_ROWS: 'export:rows',
	EXPORT_QUERY: 'export:query',
	DATA_IMPORT_PICK: 'dataImport:pick',
	DATA_IMPORT_OPEN: 'dataImport:open',
	DATA_IMPORT_SAMPLE: 'dataImport:sample',
	DATA_IMPORT_CHECK: 'dataImport:check',
	DATA_IMPORT_PREVIEW: 'dataImport:preview',
	DATA_IMPORT_RUN: 'dataImport:run',
	DATA_IMPORT_CANCEL: 'dataImport:cancel',
	DATA_IMPORT_CLOSE: 'dataImport:close',
	DATA_IMPORT_PROGRESS: 'dataImport:progress',
	CONNECTION_PREVIEW_CHANGES: 'connection:previewChanges',
	CONNECTION_DIAGRAM: 'connection:diagram',
	DIAGRAM_LAYOUT_GET: 'diagramLayout:get',
	WORKSPACE_TABS_GET: 'workspace:tabs',
	WORKSPACE_TABS_SAVE: 'workspace:saveTabs',
	/** Recent tabs per connection and named workspaces (see shared/workspaces). */
	WORKSPACE_RECENT_GET: 'workspace:recent',
	WORKSPACE_RECENT_SAVE: 'workspace:saveRecent',
	WORKSPACES_LIST: 'workspaces:list',
	WORKSPACE_SAVE: 'workspaces:save',
	WORKSPACE_RENAME: 'workspaces:rename',
	WORKSPACE_DELETE: 'workspaces:delete',
	WORKSPACE_REORDER: 'workspaces:reorder',
	/** Transactions a console holds open (see shared/transactions). */
	TRANSACTION_QUERY: 'transaction:query',
	TRANSACTION_COMMIT: 'transaction:commit',
	TRANSACTION_ROLLBACK: 'transaction:rollback',
	TRANSACTION_CANCEL: 'transaction:cancel',
	TRANSACTION_LIST: 'transaction:list',
	TRANSACTION_SUPPORTED: 'transaction:supported',
	/** Console results read through an open cursor (see shared/cursors). */
	CURSOR_SUPPORTED: 'cursor:supported',
	CURSOR_OPEN: 'cursor:open',
	CURSOR_FETCH: 'cursor:fetch',
	CURSOR_CLOSE: 'cursor:close',
	DIAGRAM_LAYOUT_SAVE: 'diagramLayout:save',
	CONNECTION_APPLY_CHANGES: 'connection:applyChanges',
	CONSOLES_LIST: 'consoles:list',
	CONSOLE_SAVE: 'consoles:save',
	CONSOLE_DELETE: 'consoles:delete',
	/** Results pinned in consoles and kept with them (see shared/pinnedResults). */
	CONSOLE_PINS_LIST: 'consoles:pins',
	CONSOLE_PIN_SAVE: 'consoles:savePin',
	/** Last parameter values per console or file, kept in the vault. */
	CONSOLE_PARAMS_LIST: 'consoles:params',
	CONSOLE_PARAMS_SAVE: 'consoles:saveParams',
	QUERY_FILES_LIST: 'queryFiles:list',
	QUERY_FILE_OPEN: 'queryFiles:open',
	QUERY_FILE_READ: 'queryFiles:read',
	QUERY_FILE_WRITE: 'queryFiles:write',
	QUERY_FILE_SAVE_AS: 'queryFiles:saveAs',
	QUERY_FILE_FORGET: 'queryFiles:forget',
	QUERY_FILE_REVEAL: 'queryFiles:reveal',
	VIRTUAL_VIEWS_LIST: 'virtualViews:list',
	VIRTUAL_VIEW_SAVE: 'virtualViews:save',
	VIRTUAL_VIEW_DELETE: 'virtualViews:delete',
	BOARDS_LIST: 'boards:list',
	BOARD_SAVE: 'boards:save',
	BOARD_DELETE: 'boards:delete',
	BOARD_RUN: 'boards:run',
	/** The Query Book: saved queries and snippets (see shared/queryBook). */
	QUERY_BOOK_LIST: 'queryBook:list',
	QUERY_BOOK_SAVE: 'queryBook:save',
	QUERY_BOOK_DELETE: 'queryBook:delete',
	CONNECTION_CONNECT: 'connection:connect',
	IMPORT_DETECT: 'import:detect',
	IMPORT_FILE: 'import:file',
	IMPORT_TEXT: 'import:text',
	IMPORT_CREATE: 'import:create',
	EXPORT_CONNECTIONS: 'export:connections',
	IMPORT_UNLOCK: 'import:unlock',
	IMPORT_CLOUD_STATUS: 'import:cloudStatus',
	IMPORT_CLOUD_SCAN: 'import:cloudScan',
	CONNECTION_ACTIVE: 'connection:active',
	CONNECTION_DISCONNECT: 'connection:disconnect',
	CONNECTION_SCHEMAS: 'connection:schemas',
	DIALOG_PICK_DATABASE_FILE: 'dialog:pickDatabaseFile',
	/** Any file (certificates, keys); returns its path. */
	DIALOG_PICK_FILE: 'dialog:pickFile',
	/** Trusts the SSH host key the last connect attempt of a connection was asked about. */
	CONNECTION_TRUST_HOST_KEY: 'connection:trustHostKey',
	CLOUD_KUBE_PROXIES: 'cloud:kubeProxies',
	KUBE_CONTEXTS: 'kube:contexts',
	KUBE_NAMESPACES: 'kube:namespaces',
	KUBE_TARGETS: 'kube:targets',
	KUBE_SECRETS: 'kube:secrets',
	KUBE_SELECT: 'kube:select',
	COPILOT_SETTINGS_GET: 'copilot:settings',
	COPILOT_SETTINGS_UPDATE: 'copilot:updateSettings',
	COPILOT_KEY_SET: 'copilot:setKey',
	COPILOT_KEY_REMOVE: 'copilot:removeKey',
	COPILOT_TEST: 'copilot:test',
	COPILOT_SEND: 'copilot:send',
	COPILOT_STOP: 'copilot:stop',
	COPILOT_RESET: 'copilot:reset',
	COPILOT_UI_RESULT: 'copilot:uiResult',
	COPILOT_CHATS_LIST: 'copilot:chats',
	COPILOT_CHAT_LOAD: 'copilot:loadChat',
	COPILOT_CHAT_RENAME: 'copilot:renameChat',
	COPILOT_CHAT_DELETE: 'copilot:deleteChat',
	/** main → renderer push: streamed text, tool steps, requests for the window (see shared/copilot). */
	COPILOT_EVENT: 'copilot:event',
} as const;

/** Platform ids; the platforms themselves (ports, logins, URL formats, icons, …) live in ./platforms. */
export type DbEngine = PlatformId;
export const DB_ENGINES = PLATFORM_IDS;
export type { AuthMethod, CloudTarget, CloudProviderId, GcpTarget, AwsTarget, AzureTarget } from './platforms';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export const CATEGORY_COLORS = ['rose', 'amber', 'sky', 'emerald', 'violet', 'zinc'] as const;
export type CategoryColor = (typeof CATEGORY_COLORS)[number];

export interface Category {
	id: string;
	name: string;
	color: CategoryColor;
}

export type CategoryInput = Pick<Category, 'name' | 'color'>;

export const CATEGORY_NAME_MAX = 40;

export interface Connection {
	id: string;
	name: string;
	engine: DbEngine;
	/** `null`: uncategorized (e.g. after its category was deleted). */
	categoryId: string | null;
	favorite: boolean;
	auth: AuthMethod;
	database: string;
	user: string;
	host?: string;
	port?: number;
	/** Set when connecting through a cloud connector instead of host:port. */
	cloud?: CloudTarget;
	/** SQLite: absolute path of the database file. */
	filePath?: string;
	/** Extra driver options from the connection URL, e.g. `sslmode=require`. */
	params?: Record<string, string>;
	/** Id of an EnvironmentDef: a label, and if it says so a frame and a question before writes. */
	environment?: Environment;
	/** Refuses statements that write (in tystie and, where the database supports it, in the session). */
	readOnly?: boolean;
	/** Reached through a tunnel (kubectl port-forward, an SSH jump host, SSM, IAP or a SOCKS5/HTTP proxy) instead of directly. */
	proxy?: ConnectionProxy;
	/** SSL/TLS of the connection; unset: the driver's default and TLS options in `params` (sslmode, …). */
	tls?: TlsSettings;
}

/** A tunnel in front of a connection. */
export type ConnectionProxy = KubectlProxy | SshProxy | SsmProxy | IapProxy | Socks5Proxy | HttpProxy;

/**
 * AWS Systems Manager port forwarding (`aws ssm start-session` with session-manager-plugin) through an
 * EC2 instance to the connection's host and port, as the instance sees them. Credentials come from the
 * AWS CLI configuration (profile, SSO).
 */
export interface SsmProxy {
	kind: 'ssm';
	/** `i-…`; or else `instanceName`, the value of the instance's Name tag. */
	instanceId?: string;
	instanceName?: string;
	region: string;
	profile?: string;
	/** Fixed port on 127.0.0.1; unset: a free one is picked. */
	localPort?: number;
}

/**
 * Google IAP TCP forwarding (`gcloud compute start-iap-tunnel`). Either to a Compute Engine instance
 * (`zone` + `instance`, port of the connection on the instance) or to the connection's host, an IP or
 * name in a VPC network (`region` + `network`, optionally a destination group). Credentials come from gcloud.
 */
export interface IapProxy {
	kind: 'iap';
	project: string;
	zone?: string;
	instance?: string;
	region?: string;
	network?: string;
	destGroup?: string;
	localPort?: number;
}

/** A SOCKS5 proxy; the connection's host is resolved by the proxy. The password lives in the vault. */
export interface Socks5Proxy {
	kind: 'socks5';
	host: string;
	port: number;
	user?: string;
	localPort?: number;
}

/** An HTTP proxy that tunnels with CONNECT, optionally spoken to over TLS. The password lives in the vault. */
export interface HttpProxy {
	kind: 'http';
	host: string;
	port: number;
	user?: string;
	/** TLS to the proxy itself (an https:// proxy); its certificate is checked. */
	tls?: boolean;
	localPort?: number;
}

/** Login of a connection read from a Kubernetes Secret when connecting (never stored). */
export interface KubeSecretRef {
	name: string;
	passwordKey: string;
	userKey?: string;
}

export const SSH_AUTH_KINDS = ['password', 'key', 'agent'] as const;
export type SshAuthKind = (typeof SSH_AUTH_KINDS)[number];

/**
 * An SSH jump host: a local port is forwarded through it to the connection's own host and port, which
 * are then the database as seen from the jump host. Password and key passphrase live in the vault.
 */
export interface SshProxy {
	kind: 'ssh';
	host: string;
	port: number;
	user: string;
	auth: SshAuthKind;
	/** Private key file (auth `key`), e.g. ~/.ssh/id_ed25519. */
	keyPath?: string;
	/** Fixed port on 127.0.0.1; unset: a free one is picked. */
	localPort?: number;
}

/** libpq's names; every driver maps them to its own options (see shared/connectionSecurity). */
export const TLS_MODES = ['disable', 'prefer', 'require', 'verify-ca', 'verify-full'] as const;
export type TlsMode = (typeof TLS_MODES)[number];

/** SSL/TLS of a connection. Files are read when connecting; the client key's password lives in the vault. */
export interface TlsSettings {
	mode: TlsMode;
	caFile?: string;
	certFile?: string;
	keyFile?: string;
}

/** What the connection dialog sends besides the connection: a string replaces a stored secret, null keeps it. */
export interface ConnectionSecrets {
	sshPassword?: string | null;
	sshPassphrase?: string | null;
	tlsKeyPassword?: string | null;
	/** SOCKS5 or HTTP proxy password. */
	proxyPassword?: string | null;
	/** Secret extra fields of the platform (ExtraField.secret): param → value. */
	paramSecrets?: Record<string, string> | null;
}

/** An SSH host key that is not trusted yet (or changed), for the question before trusting it. */
export interface HostKeyQuestion {
	host: string;
	port: number;
	/** OpenSSH style, `SHA256:…`. */
	fingerprint: string;
	keyType: string;
	/** Differs from the key tystie stored for this connection before. */
	changed: boolean;
}

/**
 * `kubectl port-forward` to a service, deployment, statefulset or pod; the database is then reached on
 * 127.0.0.1. For Cloud SQL an empty `target` finds the Cloud SQL proxy serving the instance by itself:
 * only in `context` when that is set, otherwise in every kubectl context.
 */
export interface KubectlProxy {
	kind: 'kubectl';
	context?: string;
	namespace?: string;
	/** `service/name`, `deployment/name`, `statefulset/name` or `pod/name`. */
	target?: string;
	/** Instead of `target`: a label selector. A running and ready pod that matches is picked each time the tunnel opens. */
	selector?: string;
	/** Login from a Secret in the namespace; replaces the stored password (and the user, if a key is given). */
	secret?: KubeSecretRef;
	/** Port on the target; for a found Cloud SQL proxy taken from its arguments. */
	port?: number;
	/** Fixed port on 127.0.0.1, e.g. so other tools can use the same tunnel. Unset: a free one is picked. */
	localPort?: number;
}

/** The kinds of resources kubectl can forward to, as they are written in a target (`kind/name`). */
export const KUBE_TARGET_KINDS = ['service', 'deployment', 'statefulset', 'pod'] as const;
export type KubeTargetKind = (typeof KUBE_TARGET_KINDS)[number];

/** A port a resource declares, with its name if it has one (e.g. `postgres`). */
export interface KubePort {
	port: number;
	name?: string;
}

/** Something in a namespace kubectl can forward to, with the ports it declares. */
export interface KubeTarget {
	target: string;
	ports: KubePort[];
	/** Ready pods of all wanted, e.g. `2/3`. A service has none, a pod `1/1` or `0/1`. */
	ready?: string;
}

/** The namespaces of a context, and the one the context itself is set to (if any). */
export interface KubeNamespaces {
	names: string[];
	preferred: string | null;
}

/** The environments a new account starts with (their names come from the translations while unrenamed). */
export const ENVIRONMENTS = ['development', 'test', 'staging', 'production'] as const;
/** An environment's id (see EnvironmentDef). */
export type Environment = string;

export interface EnvironmentDef {
	id: string;
	/** Empty: the translated default name (only the built-in ids have one). */
	name: string;
	/** Compact label for the tree; empty: derived from the name. */
	short: string;
	color: CategoryColor;
	/** A coloured frame around the window while one of its connections is shown. */
	frame: boolean;
	/** Asks before anything that writes or deletes. */
	confirm: boolean;
}

export type EnvironmentInput = Pick<EnvironmentDef, 'name' | 'short' | 'color' | 'frame' | 'confirm'>;
export const ENVIRONMENT_SHORT_MAX = 8;

export const DEFAULT_ENVIRONMENTS: EnvironmentDef[] = [
	{ id: 'development', name: '', short: '', color: 'zinc', frame: false, confirm: false },
	{ id: 'test', name: '', short: '', color: 'sky', frame: false, confirm: false },
	{ id: 'staging', name: '', short: '', color: 'amber', frame: true, confirm: false },
	{ id: 'production', name: '', short: '', color: 'rose', frame: true, confirm: true },
];

/** What the "new connection" dialog sends; main assigns the id. */
export type ConnectionInput = Omit<Connection, 'id'>;

/** Result of importing data sources. */
export interface ImportResult {
	connections: Connection[];
	created: number;
	skipped: number;
	/** Categories and environments that were missing and got created ("as in the source"). */
	createdCategories: number;
	createdEnvironments: number;
	/** Connections that got their password (or other secrets) from the file. */
	withSecrets: number;
}

/**
 * Where imported connections go: a category id, none, or `source`: the folder / category they had
 * in the source (a missing category is created).
 */
export type ImportTarget = { kind: 'category'; id: string } | { kind: 'none' } | { kind: 'source' };

export interface ImportOptions {
	target: ImportTarget;
	/** tystie's own files: the sealed secrets and the password that opens them (null: leave them out). */
	secrets?: { sealed: SealedSecrets; password: string } | null;
	/** tystie's own files: environments to create when a connection names one that does not exist. */
	environments?: EnvironmentDef[];
}

/** Export: which connections, and the password to seal their secrets with (null: no secrets in the file). */
export interface ExportRequest {
	ids: string[];
	password: string | null;
}

/** Minimum length of an export file's password. */
export const EXPORT_PASSWORD_MIN = 8;

/**
 * Moves connections in the explorer: next to another connection (`target`, before or after it, into
 * its category) or to the end of a category (`target: null`; `categoryId` null = uncategorized).
 */
export interface ArrangeRequest {
	ids: string[];
	target: string | null;
	position: 'before' | 'after';
	/** Only with `target: null`: the category to move to. */
	categoryId?: string | null;
}

export interface ExportResult {
	count: number;
	/** Connections whose secrets went into the file. */
	withSecrets: number;
	/** Where it was written, shortened (~/…). */
	path: string;
}

export interface CreateConnectionResult {
	connections: Connection[];
	id: string;
}

export interface TableInfo {
	name: string;
	kind: 'table' | 'view';
	rowEstimate: number;
	sizeBytes: number;
	/** A short note the tree shows beside the name (a RabbitMQ exchange's type). */
	note?: string;
	/** A BullMQ queue that is paused (Redis). */
	paused?: boolean;
	/** A BullMQ queue's job schedulers, for the tree: id and schedule (cron pattern, or every n ms). */
	schedulers?: { id: string; pattern: string | null; every: number | null }[];
}

/** Objects the explorer shows besides tables and views, in schema folders or under "Database objects". */
export const OBJECT_KINDS = [
	'function',
	'procedure',
	'sequence',
	'type',
	'trigger',
	'event',
	'extension',
	'role',
	'user',
	'foreignServer',
	'eventTrigger',
	'language',
	'propertyKey',
	'index',
	'constraint',
	'source',
	'sink',
	'cluster',
	'connection',
	'secret',
	'catalog',
] as const;
export type ObjectKind = (typeof OBJECT_KINDS)[number];

export interface ObjectInfo {
	name: string;
	/** Short extra, e.g. a function's arguments or the table a trigger belongs to. */
	detail?: string;
}

export interface ObjectGroup {
	kind: ObjectKind;
	items: ObjectInfo[];
}

/** A user's or role's definition read by the driver itself, for platforms without SQL (RabbitMQ, MongoDB, Redis). Never holds passwords. */
export interface ObjectDefinition {
	text: string;
	language: 'json' | 'javascript' | 'text';
}

export interface SchemaInfo {
	name: string;
	tables: TableInfo[];
	/** Functions, sequences, triggers, … of this schema (only non-empty groups). */
	groups?: ObjectGroup[];
}

/** A saved query that the explorer lists like a view; it lives in tystie, not in the database. */
export interface VirtualView {
	id: string;
	connectionId: string;
	name: string;
	sql: string;
}

export type VirtualViewInput = Omit<VirtualView, 'id'> & { id?: string };

/** A tab of the main panel, restored after unlocking. */
export interface OpenTab {
	kind: 'table' | 'virtual' | 'console' | 'file' | 'diagram' | 'compare' | 'board' | 'object' | 'design' | 'querybook' | 'cascade' | 'storagefile';
	/** A board's tab ("View") has BOARD_TAB_SCOPE here, a Query Book entry's QUERY_BOOK_TAB_SCOPE: both belong to no connection. */
	connectionId: string;
	/**
	 * Virtual view, console, file or board id; for a comparison the other side as `connectionId|schema`;
	 * for a database object (function, sequence, …) `kind|detail`, its name in `table`;
	 * for the structure editor (`design`) of a new table an id of its own, `table` unset. Editor tabs are not saved.
	 * A delete or key update preview (`cascade`): `kind:n` (see useRowCascade), not saved either.
	 * A file of an object store or file server (`storagefile`): its key, the bucket in `table`.
	 */
	id?: string;
	schema?: string;
	table?: string;
}

/** Tables, columns and foreign keys of one schema, for the diagram. */
export interface DiagramColumn {
	name: string;
	type: string;
	nullable: boolean;
	pk: boolean;
}

export interface DiagramTable {
	name: string;
	kind: 'table' | 'view';
	columns: DiagramColumn[];
}

export interface DiagramRelation {
	name: string;
	from: string;
	fromColumns: string[];
	/** Table in `toSchema`; relations into other schemas are listed but not drawn. */
	to: string;
	toSchema: string;
	toColumns: string[];
}

export interface SchemaDiagram {
	tables: DiagramTable[];
	relations: DiagramRelation[];
}

/** Where the user put tables in a diagram; tables without a position are laid out automatically. */
export type DiagramLayout = Record<string, { x: number; y: number }>;

/** A column as the data editor needs it. */
export interface ColumnInfo {
	name: string;
	type: string;
	nullable: boolean;
	/** Has a default, identity or sequence: may be left out when inserting. */
	hasDefault: boolean;
	/** Generated or computed: never written. */
	generated: boolean;
	/** Allowed values of an enum column, in their defined order. */
	options?: string[];
}

export interface TableShape {
	kind: 'table' | 'view';
	columns: ColumnInfo[];
	primaryKey: string[];
	/** Why rows can't be edited; unset when they can. */
	readOnly?: 'view' | 'noPrimaryKey' | 'route' | 'connection';
}

/** A foreign key seen from one table: `columns` are this table's, `otherColumns` those of `schema.table`. */
export interface ForeignKeyRef {
	name: string;
	schema: string;
	table: string;
	columns: string[];
	otherColumns: string[];
}

export interface TableIndex {
	name: string;
	columns: string[];
	unique: boolean;
	primary: boolean;
	definition?: string;
}

export interface TableConstraint {
	name: string;
	type: 'primary' | 'unique' | 'foreign' | 'check';
	definition: string;
}

export interface TableTrigger {
	name: string;
	timing?: string;
	events?: string;
	definition: string;
}

/** Structure of a table: keys in both directions, indexes, constraints, triggers and its CREATE statement. */
export interface TableDetails {
	foreignKeys: ForeignKeyRef[];
	referencedBy: ForeignKeyRef[];
	indexes: TableIndex[];
	constraints: TableConstraint[];
	triggers: TableTrigger[];
	ddl: string;
}

export const EXPORT_FORMATS = ['csv', 'tsv', 'json', 'xlsx', 'sql', 'markdown', 'xml'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** Where an export went; `null` when the save dialog was cancelled. */
export type ExportOutcome = { file: string; rows: number; truncated: boolean } | null;

/** Column of the column catalog: name, type, nullable (1) or not (0) — tuples keep large schemas small. */
export type CatalogColumn = [name: string, type: string, nullable: 0 | 1];
/** schema → table → columns. */
export type ColumnCatalog = Record<string, Record<string, CatalogColumn[]>>;

/** A session on the server, for the activity view. */
export interface ActivitySession {
	id: string;
	user: string;
	client: string;
	database: string;
	application: string;
	state: string;
	wait: string;
	/** When the current (or last) statement started. */
	startedAt: string | null;
	durationMs: number | null;
	query: string;
	/** Sessions holding a lock this one waits for. */
	blockedBy: string[];
	/** The lock it waits for, where the server says: mode, relation (or lock type), how long. */
	lock?: { mode: string; relation: string; waitMs: number | null } | null;
	/** Idle with a transaction open, for this long. Unset: not idle in a transaction (or unknown). */
	idleInTransactionMs?: number | null;
}

/** A statement run in a console (kept in the vault, per connection). */
export interface HistoryEntry {
	id: string;
	connectionId: string;
	sql: string;
	at: string;
	durationMs: number;
	rows?: number;
	failed?: boolean;
}

export type CellValue = string | null;

/**
 * Edits of one table's data, applied together in one transaction. Rows are found by their primary key;
 * a column left out of `values` keeps its value (update) or gets its default (insert).
 */
export interface TableChanges {
	updates: { key: Record<string, CellValue>; values: Record<string, CellValue> }[];
	inserts: { values: Record<string, CellValue> }[];
	deletes: { key: Record<string, CellValue> }[];
}

/** A scratch editor of a connection, like DataGrip's query console; its text lives in the vault. */
export interface QueryConsole {
	id: string;
	connectionId: string;
	name: string;
	sql: string;
	/** Schema (or database) the console runs in: unqualified names resolve there. */
	schema?: string;
	/** Typed parameters, copied from the snippet it was opened from (it may change or go away later). */
	params?: import('./paramSpecs').ParamSpec[];
	updatedAt: string;
}

export type QueryConsoleInput = Omit<QueryConsole, 'id' | 'updatedAt'> & { id?: string };

/** A .sql file on disk, bound to the connection it runs against; only path and binding are kept in the vault. */
export interface QueryFile {
	id: string;
	connectionId: string;
	path: string;
	/** File name without the folder. */
	name: string;
}

export interface QueryFileContent {
	file: QueryFile;
	content: string;
}

export interface QueryResult {
	columns: string[];
	/** Values as text; null for SQL NULL. */
	rows: (string | null)[][];
	/** More rows existed than were returned. */
	truncated: boolean;
	/** Redis SCAN, HSCAN, SSCAN, ZSCAN: the cursor to go on from; `'0'` when the scan is complete. */
	cursor?: string;
	/** Rows changed by insert, update, delete, … when the database reports it. */
	affected?: number;
	durationMs: number;
	/** Messages the server sent while the statement ran (PostgreSQL NOTICE, WARNING, …). */
	notices?: string[];
	/** Neo4j, Memgraph: the nodes and relationships in the result, for the graph and JSON views. */
	graph?: import('./graph').GraphResult;
	/** Loki: the rows are log lines (time, line, labels), shown in the log view by default. */
	logs?: true;
}

export interface ConnectResult {
	status: ConnectionStatus;
	serverVersion?: string;
	latencyMs?: number;
	error?: string;
	/** The SSH jump host showed a key that has to be trusted first (see CONNECTION_TRUST_HOST_KEY). */
	hostKey?: HostKeyQuestion;
}

export type AccountKind = 'local' | 'remote';

interface AccountBase {
	id: string;
	name: string;
	createdAt: string;
}

/** Lives only on this machine; its vault is unlocked with the master password. */
export interface LocalAccount extends AccountBase {
	kind: 'local';
}

/** Account at the (future) sync web service. */
export interface RemoteAccount extends AccountBase {
	kind: 'remote';
	serverUrl: string;
	email: string;
}

export type Account = LocalAccount | RemoteAccount;

/** Recommended, not enforced: any non-empty master password is accepted, shorter ones get a warning. */
export const MASTER_PASSWORD_RECOMMENDED = 12;

export interface SessionState {
	accounts: Account[];
	/** Pre-selected on the unlock screen. */
	lastAccountId: string | null;
	/** Account whose vault is currently open, `null` while locked. */
	unlockedAccountId: string | null;
}

export type UnlockResult = { ok: true } | { ok: false; reason: 'wrongPassword' | 'tooManyAttempts'; retryAfterMs?: number };

/** `system` follows the operating system's light or dark appearance. */
export const THEMES = ['system', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

export interface Preferences {
	locale: Locale;
	theme: Theme;
	/** Lock after this many minutes without keyboard or mouse input; 0 = never. */
	autoLockMinutes: AutoLockMinutes;
	/** Lock when the computer sleeps or its screen locks. */
	lockOnSleep: boolean;
	/** Own paths of pg_dump, mysqldump, … (Settings → Tools); unset: found on this machine. */
	toolPaths?: ToolPaths;
	/** The console's safety net for writes (Settings → General); unset: DEFAULT_WRITE_SAFETY. */
	writeSafety?: WriteSafety;
}

export const AUTO_LOCK_MINUTES = [0, 5, 15, 30, 60] as const;
export type AutoLockMinutes = (typeof AUTO_LOCK_MINUTES)[number];

/** Touch ID on this machine, for one account. */
export interface TouchIdStatus {
	/** macOS with a Touch ID sensor and a usable keychain. */
	available: boolean;
	enabled: boolean;
}

export type TouchIdUnlockResult = { ok: true } | { ok: false; reason: 'cancelled' | 'unavailable' };

export type ChangePasswordResult = { ok: true } | { ok: false; reason: 'wrongPassword' | 'tooManyAttempts'; retryAfterMs?: number };
/** Deleting the open account: on success the session as it is afterwards (locked, the account gone). */
export type DeleteAccountResult = { ok: true; state: SessionState } | { ok: false; reason: 'wrongPassword' | 'tooManyAttempts'; retryAfterMs?: number };

export interface AppInfo {
	name: string;
	version: string;
	platform: NodeJS.Platform;
}

/** Same table, same place: used to compare the selection in tree and overview. */
export function isSameTable(a: { connectionId: string; schema: string; table: string } | null, connectionId: string, schema: string, table: string): boolean {
	return !!a && a.connectionId === connectionId && a.schema === schema && a.table === table;
}

export interface UpdateConnectionResult {
	connections: Connection[];
	/** True when the change affects how to connect, so a live connection was closed. */
	disconnected: boolean;
}

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';

/** `start` opens an attempt, `done` ends it connected, `fail` ends it failed (diagnostics may follow); `ok` / `info` are steps in between. */
export type LogStep = 'start' | 'ok' | 'done' | 'fail' | 'info';

export interface LogEntry {
	id: number;
	/** ISO timestamp */
	time: string;
	level: LogLevel;
	source: 'main' | 'renderer';
	/** Set for entries about one connection (connecting, diagnostics, …). */
	connectionId?: string;
	/** Entries of one connection attempt share this id; `step` says how that step went. */
	attempt?: string;
	step?: LogStep;
	/** Part of the app the entry is about (`vault`, `config`, `app`, …), taken from a `[area]` prefix. */
	area?: string;
	text: string;
}

/** A Cloud SQL proxy deployment in a GKE cluster that serves an instance (reached with kubectl port-forward). */
export interface KubeProxyRoute {
	/** `context/namespace/deployment` */
	id: string;
	instanceConnectionName: string;
	context: string;
	namespace: string;
	deployment: string;
	targetPort: number;
	/** At least one pod is running. */
	ready: boolean;
}

/** A Secret of a namespace with the names of its keys (never the values). */
export interface KubeSecretInfo {
	name: string;
	keys: string[];
}

/** Pods a label selector matches, for the proxy settings. */
export interface KubeSelection {
	pods: { name: string; ready: boolean }[];
}

export interface KubeProxyLookup {
	routes: KubeProxyRoute[];
	/** Contexts that could not be read (no access, cluster down, …). */
	errors: string[];
}
