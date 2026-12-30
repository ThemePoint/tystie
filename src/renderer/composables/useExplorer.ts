import { getCloudProvider } from '../../shared/platforms';
import { computed, reactive, ref } from 'vue';
import { environments, loadEnvironments, resetEnvironments } from './useEnvironments';
import { useConfirm } from './useConfirm';
import { confirmDisconnectHeld, refreshHeld } from './useHeldTransactions';
import i18n from '../i18n';
import type { ArrangeRequest, Category, CategoryInput, Connection, ConnectionInput, ConnectionSecrets, HostKeyQuestion, ConnectionStatus, ConnectResult, ObjectGroup, ObjectKind, SchemaInfo, VirtualView, VirtualViewInput } from '../../shared/ipc';
import { useView } from './useView';

/** `all`, `favorites` or a category id. */
export type CategoryFilter = 'all' | 'favorites' | string;

export interface TableRef {
	connectionId: string;
	schema: string;
	table: string;
}

// Module-level state: one explorer per window, shared by every component that calls useExplorer().
const categories = ref<Category[]>([]);
const connections = ref<Connection[]>([]);
const search = ref<string>('');
const activeCategory = ref<CategoryFilter>('all');
/** Only connections of this environment (id); null: all. Combines with the category filter. */
const activeEnvironment = ref<string | null>(null);
const inEnvironment = (c: Connection): boolean => !activeEnvironment.value || c.environment === activeEnvironment.value;
/** Further filters of the connection list: one platform, and only connected ones. Combine with the rest. */
const activeEngine = ref<Connection['engine'] | null>(null);
const onlyConnected = ref<boolean>(false);
const inFilters = (c: Connection): boolean => (!activeEngine.value || c.engine === activeEngine.value) && (!onlyConnected.value || sessions.get(c.id)?.status === 'connected');
const selectedConnectionId = ref<string | null>(null);
const selectedTable = ref<TableRef | null>(null);
const expanded = reactive(new Set<string>());
const schemas = reactive(new Map<string, SchemaInfo[]>());
/** Schemas from the last connect; the tree shows them (muted) while a connection is not live. */
const cachedSchemas = reactive(new Map<string, SchemaInfo[]>());
const sessions = reactive(new Map<string, ConnectResult>());
/** Objects outside the schemas, loaded when "Database objects" is opened. */
const objects = reactive(new Map<string, ObjectGroup[]>());
const virtualViews = ref<VirtualView[]>([]);
const selectedVirtualViewId = ref<string | null>(null);
/** Open console or query file (see useQueryDocs). */
export interface DocumentRef {
	kind: 'console' | 'file';
	id: string;
	connectionId: string;
}
const selectedDocument = ref<DocumentRef | null>(null);
/** Open schema diagram. */
const selectedDiagram = ref<{ connectionId: string; schema: string } | null>(null);
/** Schema comparison: this connection's schema against `other` (`connectionId|schema`). */
const selectedCompare = ref<{ connectionId: string; schema: string; other: string } | null>(null);
/** The structure editor in a tab: of `table`, or of a new table in `schema` (then `id` tells new tables apart). */
export interface DesignRef {
	connectionId: string;
	schema: string;
	table: string | null;
	id: string;
}

/** A function, sequence, type, trigger, … whose definition is shown in a tab. */
export interface ObjectRef {
	connectionId: string;
	/** Empty for objects outside the schemas (extensions, …). */
	schema: string;
	kind: ObjectKind;
	name: string;
	detail?: string;
}
const selectedObject = ref<ObjectRef | null>(null);
const selectedDesign = ref<DesignRef | null>(null);
/** The preview of deleting rows with their dependents or of a key update, in a tab (see useRowCascade). */
export interface CascadeRef {
	connectionId: string;
	schema: string;
	table: string;
	id: string;
}
const selectedCascade = ref<CascadeRef | null>(null);
/** A file of an object store or file server, shown in a tab of its own (see StorageFileView). */
export interface StorageFileRef {
	connectionId: string;
	bucket: string;
	key: string;
}
const selectedStorageFile = ref<StorageFileRef | null>(null);

const query = computed(() => search.value.trim().toLowerCase());
const matches = (text: string | undefined): boolean => !!text && text.toLowerCase().includes(query.value);

function connectionMatches(c: Connection): boolean {
	return !query.value || [c.name, c.database, c.host, c.cloud && getCloudProvider(c.cloud.provider).describe(c.cloud)].some(matches);
}

/** Schemas of a connection as the tree shows them: everything, or only what the search hits. */
function visibleSchemas(c: Connection): SchemaInfo[] {
	const loaded = schemas.get(c.id) ?? cachedSchemas.get(c.id) ?? [];
	if (connectionMatches(c)) return loaded;
	return loaded
		.map(s => {
			if (matches(s.name)) return s;
			const groups = (s.groups ?? []).map(g => ({ ...g, items: g.items.filter(i => matches(i.name)) })).filter(g => g.items.length > 0);
			return { ...s, tables: s.tables.filter(t => matches(t.name)), groups };
		})
		.filter(s => s.tables.length > 0 || (s.groups?.length ?? 0) > 0);
}

function inCategory(c: Connection, filter: CategoryFilter): boolean {
	if (filter === 'all') return true;
	if (filter === 'favorites') return c.favorite;
	return c.categoryId === filter;
}

const visibleConnections = computed(() => connections.value.filter(c => inCategory(c, activeCategory.value) && inEnvironment(c) && inFilters(c) && (connectionMatches(c) || visibleSchemas(c).length > 0)));

export interface ConnectionGroup {
	/** `null`: connections without (or with a deleted) category. */
	category: Category | null;
	connections: Connection[];
}

const groupedConnections = computed((): ConnectionGroup[] => {
	const known = new Set(categories.value.map(c => c.id));
	const groups: ConnectionGroup[] = categories.value.map(category => ({ category, connections: visibleConnections.value.filter(c => c.categoryId === category.id) }));
	groups.push({ category: null, connections: visibleConnections.value.filter(c => !c.categoryId || !known.has(c.categoryId)) });
	return groups.filter(g => g.connections.length > 0);
});

const selectedConnection = computed(() => connections.value.find(c => c.id === selectedConnectionId.value) ?? null);
const connectedCount = computed(() => [...sessions.values()].filter(s => s.status === 'connected').length);

const statusOf = (id: string): ConnectionStatus => sessions.get(id)?.status ?? 'disconnected';
const categoryById = (id: string | null): Category | undefined => categories.value.find(c => c.id === id);
/** Snippets and Views under the category filter: a picked category shows only its own; All and Favorites show all. */
const inPickedCategory = (categoryId: string | undefined): boolean => activeCategory.value === 'all' || activeCategory.value === 'favorites' || categoryId === activeCategory.value;
const countIn = (filter: CategoryFilter): number => connections.value.filter(c => inCategory(c, filter) && inEnvironment(c) && inFilters(c)).length;
/** Connections of an environment within the chosen category. */
const countInEnvironment = (id: string): number => connections.value.filter(c => c.environment === id && inCategory(c, activeCategory.value) && inFilters(c)).length;

/**
 * Tree keys: `c:<connectionId>`, `s:<connectionId>:<schema>[:<folder or group>]`, and `o:`/`q:`/`v:`
 * for objects, queries and virtual views. While searching, only the path to a hit opens on its own:
 * the connection, then a schema whose hits are inside it (its tables or groups, not its own name),
 * then the folders in it (which the search has already narrowed to the hits). A match on the
 * connection or schema itself opens nothing, and objects, queries and virtual views never open.
 */
function isExpanded(key: string): boolean {
	if (expanded.has(key)) return true;
	if (!query.value) return false;
	const [kind, connectionId] = key.split(':');
	if (kind !== 'c' && kind !== 's') return false;
	const connection = connections.value.find(c => c.id === connectionId);
	if (!connection || connectionMatches(connection)) return false;
	const hits = visibleSchemas(connection);
	if (kind === 'c') return hits.length > 0;
	const rest = key.slice(`s:${connectionId}:`.length);
	return hits.some(s => !matches(s.name) && (rest === s.name || rest.startsWith(`${s.name}:`)));
}

function toggle(key: string): void {
	if (expanded.has(key)) expanded.delete(key);
	else expanded.add(key);
}

async function load(): Promise<void> {
	const [nextCategories, nextConnections, cache, views] = await Promise.all([window.api.categories.list(), window.api.connections.list(), window.api.connections.schemaCache(), window.api.virtualViews.list(), loadEnvironments()]);
	virtualViews.value = views;
	categories.value = nextCategories;
	connections.value = nextConnections;
	cachedSchemas.clear();
	for (const [id, list] of Object.entries(cache)) cachedSchemas.set(id, list);
	// After a window reload (⌘R) main still holds the open connections: show them as they are.
	const open = await window.api.connections.active();
	await Promise.all(
		Object.entries(open).map(async ([id, result]) => {
			sessions.set(id, result);
			try {
				setSchemas(id, await window.api.connections.schemas(id));
			} catch {
				// The connection dropped in the meantime; the tree keeps the cached schemas.
			}
		}),
	);
}

/** Applies a category list from main; connections are reloaded because a delete moves them to "uncategorized". */
async function applyCategories(next: Category[]): Promise<void> {
	categories.value = next;
	connections.value = await window.api.connections.list();
	const filter = activeCategory.value;
	if (filter !== 'all' && filter !== 'favorites' && !next.some(c => c.id === filter)) activeCategory.value = 'all';
}

const createCategory = async (input: CategoryInput): Promise<void> => applyCategories(await window.api.categories.create(input));
const updateCategory = async (id: string, patch: Partial<CategoryInput>): Promise<void> => applyCategories(await window.api.categories.update(id, patch));
const removeCategory = async (id: string): Promise<void> => applyCategories(await window.api.categories.remove(id));
const reorderCategories = async (ids: string[]): Promise<void> => applyCategories(await window.api.categories.reorder([...ids]));

/** Deletes an environment; its connections lose it, so they are reloaded. */
async function removeEnvironment(id: string): Promise<void> {
	environments.value = await window.api.environments.remove(id);
	connections.value = await window.api.connections.list();
}

/** Drops all account data, e.g. when the vault is locked. */
function reset(): void {
	categories.value = [];
	resetEnvironments();
	connections.value = [];
	search.value = '';
	activeCategory.value = 'all';
	activeEnvironment.value = null;
	activeEngine.value = null;
	onlyConnected.value = false;
	selectedConnectionId.value = null;
	selectedTable.value = null;
	expanded.clear();
	schemas.clear();
	cachedSchemas.clear();
	sessions.clear();
	objects.clear();
	virtualViews.value = [];
	selectedVirtualViewId.value = null;
	selectedDocument.value = null;
	selectedDiagram.value = null;
	selectedCompare.value = null;
	selectedObject.value = null;
	selectedDesign.value = null;
	selectedCascade.value = null;
	selectedStorageFile.value = null;
}

/** Saves a new connection in the vault and selects it. */
async function createConnection(input: ConnectionInput, password: string | null, secrets?: ConnectionSecrets): Promise<void> {
	const result = await window.api.connections.create(input, password, secrets);
	connections.value = result.connections;
	selectConnection(result.id);
}

/** Live schemas; main also stores them as the connection's cache. */
function setSchemas(id: string, list: SchemaInfo[]): void {
	schemas.set(id, list);
	cachedSchemas.set(id, list);
}

/** Counts connect attempts per connection; an answer for an older attempt (cancelled meanwhile) is dropped. */
const attempts = new Map<string, number>();
const nextAttempt = (id: string): number => {
	const n = (attempts.get(id) ?? 0) + 1;
	attempts.set(id, n);
	return n;
};

/** Asks whether to trust the SSH host key a connect attempt was shown; trusts it in main when yes. */
async function trustHostKey(id: string, question: HostKeyQuestion): Promise<boolean> {
	const t = i18n.global.t;
	const key = question.changed ? 'Changed' : 'Unknown';
	const ok = await useConfirm().confirm({
		title: t(`connectionDialog.ssh.hostKey${key}Title`),
		message: t(`connectionDialog.ssh.hostKey${key}`, { host: question.host, port: question.port }),
		detail: `${question.keyType} ${question.fingerprint}`,
		confirmLabel: t('connectionDialog.ssh.trust'),
		cancelLabel: t('connectionDialog.ssh.cancel'),
		destructive: question.changed,
	});
	if (!ok) return false;
	await window.api.connections.trustHostKey(id, question.fingerprint);
	return true;
}

async function connect(id: string): Promise<void> {
	if (statusOf(id) === 'connecting') return;
	const attempt = nextAttempt(id);
	const current = (): boolean => attempts.get(id) === attempt;
	sessions.set(id, { status: 'connecting' });
	try {
		const result = await window.api.connections.connect(id);
		if (!current()) return;
		if (result.status === 'disconnected') sessions.delete(id);
		else sessions.set(id, result);
		// An SSH host key to trust first: once the user said yes, connect again.
		if (result.hostKey && (await trustHostKey(id, result.hostKey)) && current()) {
			sessions.delete(id);
			return void (await connect(id));
		}
		if (result.status === 'connected') {
			const list = await window.api.connections.schemas(id);
			if (current()) setSchemas(id, list);
		}
	} catch (err) {
		if (current()) sessions.set(id, { status: 'error', error: (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') });
	}
}

/** Forgets everything the renderer knows about a live connection (status, schemas, open branches). */
function forgetSession(id: string): void {
	nextAttempt(id);
	sessions.delete(id);
	schemas.delete(id);
	objects.delete(id);
	for (const key of [...expanded]) if (key.startsWith(`s:${id}:`)) expanded.delete(key);
	if (selectedTable.value?.connectionId === id) selectedTable.value = null;
}

async function disconnect(id: string): Promise<void> {
	// Open console transactions are rolled back by main; the user is asked first.
	if (!(await confirmDisconnectHeld(id, connections.value.find(c => c.id === id)?.name ?? ''))) return;
	await window.api.connections.disconnect(id);
	forgetSession(id);
	void refreshHeld();
}

/** Reloads the schema tree of a connected connection. */
async function refresh(id: string): Promise<void> {
	if (statusOf(id) !== 'connected') return;
	try {
		setSchemas(id, await window.api.connections.schemas(id));
	} catch (err) {
		sessions.set(id, { status: 'error', error: (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') });
	}
}

/** Saves changed settings; main closes a live connection, so the renderer forgets it too. */
async function updateConnection(id: string, input: ConnectionInput, password: string | null, secrets?: ConnectionSecrets): Promise<void> {
	const result = await window.api.connections.update(id, input, password, secrets);
	connections.value = result.connections;
	if (result.disconnected) forgetSession(id);
	// Main drops the cache when the connection now points somewhere else.
	const cache = await window.api.connections.schemaCache();
	if (!cache[id]) cachedSchemas.delete(id);
}

async function toggleFavorite(id: string): Promise<void> {
	const connection = connections.value.find(c => c.id === id);
	if (!connection) return;
	const input: ConnectionInput & { id?: string } = { ...connection, favorite: !connection.favorite };
	delete input.id;
	connections.value = (await window.api.connections.update(id, input, null)).connections;
}

/** Copies a connection under `name`, selects the copy and returns its id. */
async function duplicateConnection(id: string, name: string): Promise<string> {
	const result = await window.api.connections.duplicate(id, name);
	connections.value = result.connections;
	const cached = cachedSchemas.get(id);
	if (cached) cachedSchemas.set(result.id, cached);
	selectConnection(result.id);
	return result.id;
}

/** Moves connections in the tree (drag & drop, "move to category"); see ArrangeRequest. */
async function arrangeConnections(request: ArrangeRequest): Promise<void> {
	// A plain copy: the ids often come from reactive state, and IPC cannot clone Vue's proxies.
	connections.value = await window.api.connections.arrange({ ...request, ids: [...request.ids] });
}

async function deleteConnection(id: string): Promise<void> {
	connections.value = await window.api.connections.remove(id);
	forgetSession(id);
	expanded.delete(`c:${id}`);
	if (selectedConnectionId.value === id) selectedConnectionId.value = null;
	cachedSchemas.delete(id);
	virtualViews.value = virtualViews.value.filter(v => v.connectionId !== id);
	if (selectedVirtualView.value?.connectionId === id) selectedVirtualViewId.value = null;
	if (selectedDocument.value?.connectionId === id) selectedDocument.value = null;
	if (selectedDiagram.value?.connectionId === id) selectedDiagram.value = null;
	if (selectedCompare.value?.connectionId === id || selectedCompare.value?.other.startsWith(`${id}|`)) selectedCompare.value = null;
	if (selectedObject.value?.connectionId === id) selectedObject.value = null;
	if (selectedDesign.value?.connectionId === id) selectedDesign.value = null;
	if (selectedCascade.value?.connectionId === id) selectedCascade.value = null;
	if (selectedStorageFile.value?.connectionId === id) selectedStorageFile.value = null;
}

/** Only opens or closes the branch; connecting is always an explicit action. */
function toggleConnection(id: string): void {
	toggle(`c:${id}`);
}

// Picking something in the explorer always brings the workspace back (e.g. from settings).
const { closeSettings } = useView();

function selectConnection(id: string): void {
	selectedConnectionId.value = id;
	selectedTable.value = null;
	selectedVirtualViewId.value = null;
	selectedDocument.value = null;
	selectedDiagram.value = null;
	selectedCompare.value = null;
	selectedObject.value = null;
	selectedDesign.value = null;
	selectedCascade.value = null;
	selectedStorageFile.value = null;
	closeSettings();
}

/** Shows the definition of a database object (function, sequence, …) in a tab. */
function selectObject(ref: ObjectRef): void {
	selectConnection(ref.connectionId);
	selectedObject.value = ref;
}

/** Shows the structure editor in a tab. */
function selectDesign(ref: DesignRef): void {
	selectConnection(ref.connectionId);
	selectedDesign.value = ref;
}

/** Shows a delete or key update preview in a tab. */
function selectCascade(ref: CascadeRef): void {
	selectConnection(ref.connectionId);
	selectedCascade.value = ref;
}

/** Shows a file of an object store or file server in a tab. */
function selectStorageFile(ref: StorageFileRef): void {
	selectConnection(ref.connectionId);
	selectedStorageFile.value = ref;
}

function selectTable(ref: TableRef): void {
	selectedConnectionId.value = ref.connectionId;
	selectedTable.value = ref;
	selectedVirtualViewId.value = null;
	selectedDocument.value = null;
	selectedDiagram.value = null;
	selectedCompare.value = null;
	selectedObject.value = null;
	selectedDesign.value = null;
	selectedCascade.value = null;
	selectedStorageFile.value = null;
	closeSettings();
}

const selectedVirtualView = computed(() => virtualViews.value.find(v => v.id === selectedVirtualViewId.value) ?? null);

/** Loads extensions, roles, users, … of a connected connection. */
async function loadObjects(id: string): Promise<void> {
	if (statusOf(id) !== 'connected') return;
	try {
		objects.set(id, await window.api.connections.objects(id));
	} catch {
		objects.set(id, []);
	}
}

function selectVirtualView(view: VirtualView): void {
	selectedConnectionId.value = view.connectionId;
	selectedTable.value = null;
	selectedVirtualViewId.value = view.id;
	selectedDocument.value = null;
	selectedDiagram.value = null;
	selectedCompare.value = null;
	selectedObject.value = null;
	selectedDesign.value = null;
	selectedCascade.value = null;
	selectedStorageFile.value = null;
	closeSettings();
}

function selectDocument(doc: DocumentRef): void {
	selectedConnectionId.value = doc.connectionId;
	selectedTable.value = null;
	selectedVirtualViewId.value = null;
	selectedDocument.value = doc;
	selectedDiagram.value = null;
	selectedCompare.value = null;
	selectedObject.value = null;
	selectedDesign.value = null;
	selectedCascade.value = null;
	selectedStorageFile.value = null;
	closeSettings();
}

function selectDiagram(connectionId: string, schema: string): void {
	selectedConnectionId.value = connectionId;
	selectedTable.value = null;
	selectedVirtualViewId.value = null;
	selectedDocument.value = null;
	selectedDiagram.value = { connectionId, schema };
	selectedCompare.value = null;
	selectedObject.value = null;
	selectedDesign.value = null;
	selectedCascade.value = null;
	selectedStorageFile.value = null;
	closeSettings();
}

function selectCompare(connectionId: string, schema: string, other: string): void {
	selectedConnectionId.value = connectionId;
	selectedTable.value = null;
	selectedVirtualViewId.value = null;
	selectedDocument.value = null;
	selectedDiagram.value = null;
	selectedCompare.value = { connectionId, schema, other };
	selectedCascade.value = null;
	selectedStorageFile.value = null;
	closeSettings();
}

async function saveVirtualView(input: VirtualViewInput): Promise<VirtualView | undefined> {
	const result = await window.api.virtualViews.save(input);
	virtualViews.value = result.views;
	return result.views.find(v => v.id === result.id);
}

async function deleteVirtualView(id: string): Promise<void> {
	virtualViews.value = await window.api.virtualViews.remove(id);
	if (selectedVirtualViewId.value === id) selectedVirtualViewId.value = null;
}

export function useExplorer() {
	return {
		categories,
		connections,
		search,
		activeCategory,
		selectedObject,
		selectObject,
		selectedDesign,
		selectDesign,
		selectedCascade,
		selectCascade,
		selectedStorageFile,
		selectStorageFile,
		activeEnvironment,
		activeEngine,
		inPickedCategory,
		onlyConnected,
		countInEnvironment,
		selectedConnectionId,
		selectedConnection,
		selectedTable,
		schemas,
		/** Schemas of the last connect, also for connections that are not live (search, command palette). */
		cachedSchemas,
		sessions,
		visibleConnections,
		groupedConnections,
		connectedCount,
		statusOf,
		categoryById,
		countIn,
		visibleSchemas,
		isExpanded,
		/** Open tree branches, to bring them back after a window reload. */
		expandedKeys: (): string[] => [...expanded],
		restoreExpanded: (keys: string[]): void => keys.forEach(k => expanded.add(k)),
		toggle,
		toggleConnection,
		load,
		reset,
		removeEnvironment,
		createConnection,
		connect,
		disconnect,
		refresh,
		updateConnection,
		toggleFavorite,
		deleteConnection,
		arrangeConnections,
		duplicateConnection,
		selectConnection,
		selectTable,
		objects,
		loadObjects,
		virtualViews,
		selectedVirtualView,
		selectVirtualView,
		saveVirtualView,
		deleteVirtualView,
		selectedDocument,
		selectDocument,
		selectedDiagram,
		selectedCompare,
		selectCompare,
		selectDiagram,
		createCategory,
		updateCategory,
		removeCategory,
		reorderCategories,
	};
}
