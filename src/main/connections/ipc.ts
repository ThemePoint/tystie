import { PLATFORM_INFO_IPC, type PlatformInfo } from '../../shared/platformInfo';
import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
	IPC,
	type Connection,
	type ConnectionInput,
	type ConnectResult,
	type CreateConnectionResult,
	type KubeProxyLookup,
	type KubeSecretInfo,
	type KubeSelection,
	type ObjectDefinition,
	type ObjectGroup,
	type ObjectKind,
	OBJECT_KINDS,
	type QueryResult,
	type SchemaInfo,
	type TableChanges,
	type TableShape,
	type SchemaDiagram,
	type DiagramLayout,
	type VirtualView,
	type VirtualViewInput,
	type UpdateConnectionResult,
	TableDetails,
	type ColumnCatalog,
	type ActivitySession,
	type KubeTarget,
	type KubeNamespaces,
	type ArrangeRequest,
	type ConnectionSecrets,
} from '../../shared/ipc';
import { GCP_INSTANCE_PATTERN, PLATFORMS, secretFieldsOf } from '../../shared/platforms';
import { findProxies, listContexts, listNamespaces, listSecrets, listTargets, selectPods } from '../cloud/kube';
import { KUBE_SELECTOR_PATTERN } from '../../shared/proxies';
import { trustedHostKey } from '../cloud/proxy';
import { cachedUrl } from '../objectStorage/fileCache';
import { KUBE_CONTEXT_PATTERN, KUBE_NAMESPACE_PATTERN } from '../storage/schema';
import { getVaultData, secretKeys, updateVaultData } from '../storage/vaultStore';
import * as sessions from '../drivers/sessions';
import { inspect } from '../drivers/inspect';
import type { InspectResponse } from '../../shared/inspect';
import { parsePerformanceRequest, type PerformanceReport } from '../../shared/performance';
import type { RedisRequest, RedisResponse } from '../../shared/redisBrowser';
import {
	BROKER_OPS,
	DEFINITIONS_MAX_BYTES,
	PEEK_MAX,
	PUBLISH_MAX_BYTES,
	POLICY_TARGETS,
	QUEUE_ARGUMENTS,
	SHOVEL_ACK_MODES,
	type BrokerPolicy,
	type ShovelEnd,
	type ShovelSpec,
	type BrokerRequest,
	type MoveTarget,
	type BrokerResponse,
} from '../../shared/broker';
import { LINK_MAX_SECONDS, STORAGE_OPS, type StorageRequest, type StorageResponse } from '../../shared/objectStorage';
import type { DocumentsRequest, DocumentsResponse } from '../../shared/documents';
import type { DesignResponse } from '../../shared/tableDesign';
import type { CascadeResponse } from '../../shared/rowCascade';
import { rowCascade } from '../drivers/rowCascadeRun';
import type { MongoAdminResponse } from '../../shared/mongoAdmin';
import { QUEUE_ACTIONS, type QueueAction, type QueueStatus, type SchedulerRequest, type SchedulerResponse, LIMIT_MAX, METRICS_MAX_MINUTES, type LimitsRequest, type QueueMetrics, type JobLookup } from '../../shared/bullmq';
import { connectionLog } from '../logger';
import { checkKafkaRequest } from './kafkaRequest';
import { checkCloudQueueRequest } from './cloudQueueRequest';
import type { CloudQueueResponse } from '../../shared/cloudQueue';
import { checkNatsRequest } from './natsRequest';
import { checkKvRequest } from './kvRequest';
import { checkSearchAdminRequest } from './searchAdminRequest';
import type { SearchAdminResponse } from '../../shared/searchAdmin';
import { checkBigtableRequest } from './bigtableRequest';
import type { BigtableResponse } from '../../shared/bigtable';
import type { KvResponse } from '../../shared/kvStore';
import { expandHome } from '../platform';
import type { NatsResponse } from '../../shared/nats';
import type { KafkaResponse } from '../../shared/kafka';
import { cleanTimeSeriesRequest, type TimeSeriesResponse } from '../../shared/timeseries';
import { cleanParams } from '../../shared/sqlParams';

/** JSON with sorted keys at every level, so field order does not matter when comparing. */
function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
	if (value && typeof value === 'object') {
		const entries = Object.entries(value).filter(([, v]) => v !== undefined);
		return `{${entries
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
			.join(',')}}`;
	}
	return JSON.stringify(value);
}

/** Saves a vhost's (or the whole server's) definitions as JSON where the user chooses. */
async function exportDefinitions(id: string, r: Extract<BrokerRequest, { op: 'exportDefinitions' }>): Promise<BrokerResponse> {
	const window = BrowserWindow.getFocusedWindow();
	const base = (r.server ? 'rabbitmq-definitions' : `rabbitmq-${r.vhost === '/' ? 'default' : r.vhost}`).replace(/[/\\:*?"<>|]+/g, '_').slice(0, 100);
	const options: Electron.SaveDialogOptions = { defaultPath: `${base}-${new Date().toISOString().slice(0, 10)}.json`, filters: [{ name: 'JSON', extensions: ['json'] }] };
	const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
	if (picked.canceled || !picked.filePath) return { op: 'exportDefinitions', file: null, counts: {} };
	const result = await sessions.brokerRequest(id, r);
	if (result.op !== 'definitions') throw new Error('No definitions');
	const d = result.definitions;
	await writeFile(picked.filePath, `${JSON.stringify(d, null, 2)}\n`, { encoding: 'utf8', mode: r.server ? 0o600 : 0o644 });
	const counts = Object.fromEntries((['queues', 'exchanges', 'bindings', 'policies', 'parameters', 'users'] as const).filter(k => Array.isArray(d[k])).map(k => [k, (d[k] as unknown[]).length]));
	return { op: 'exportDefinitions', file: picked.filePath, counts };
}

/**
 * SSH, proxy and TLS secrets of a connection, like its password: a non-empty string replaces the stored one,
 * anything else keeps it, and one the settings no longer use is removed.
 */
function storeTunnelSecrets(secrets: Record<string, string>, id: string, input: ConnectionInput, extra: unknown): void {
	const given = (extra && typeof extra === 'object' ? extra : {}) as Record<string, unknown>;
	const ssh = input?.proxy?.kind === 'ssh' ? input.proxy : undefined;
	const slots: [keyof ConnectionSecrets, string, boolean][] = [
		['sshPassword', secretKeys.sshPassword(id), ssh?.auth === 'password'],
		['sshPassphrase', secretKeys.sshPassphrase(id), ssh?.auth === 'key'],
		['tlsKeyPassword', secretKeys.tlsKeyPassword(id), !!input?.tls?.keyFile && input.tls.mode !== 'disable'],
		['proxyPassword', secretKeys.proxyPassword(id), (input?.proxy?.kind === 'socks5' || input?.proxy?.kind === 'http') && !!input.proxy.user],
	];
	for (const [name, key, used] of slots) {
		const value = given[name];
		if (!used) delete secrets[key];
		else if (typeof value === 'string' && value.length > 0) secrets[key] = value;
	}
	// Secret extra fields: only those the platform has and the chosen login shows are kept.
	const fields = input?.engine ? secretFieldsOf(input) : [];
	const typed = given.paramSecrets && typeof given.paramSecrets === 'object' ? (given.paramSecrets as Record<string, unknown>) : {};
	const prefix = secretKeys.paramSecret(id, '');
	for (const key of Object.keys(secrets)) if (key.startsWith(prefix) && !fields.includes(key.slice(prefix.length))) delete secrets[key];
	for (const param of fields) {
		const value = typed[param];
		if (typeof value === 'string' && value.length > 0) secrets[secretKeys.paramSecret(id, param)] = value;
	}
	// A trusted host key belongs to the jump host it was shown by.
	const trusted = trustedHostKey(id);
	if (trusted && (!ssh || ssh.host !== trusted.host || ssh.port !== trusted.port)) delete secrets[secretKeys.sshHostKey(id)];
}

const PICK_FILTERS: Record<string, Electron.FileFilter[]> = {
	certificate: [{ name: 'PEM', extensions: ['pem', 'crt', 'cer', 'ca-bundle'] }],
	key: [{ name: 'PEM', extensions: ['pem', 'key'] }],
	sshKey: [],
};

export function registerConnectionsIpc(): void {
	ipcMain.handle(IPC.CONNECTIONS_LIST, (): Connection[] => getVaultData().connections);

	// The vault schema validates (and strips unknown fields from) the input; the password goes to the
	// vault's secrets, never into the connection object itself.
	ipcMain.handle(IPC.CONNECTION_CREATE, (_e, input: ConnectionInput, password: string | null, extra?: ConnectionSecrets): CreateConnectionResult => {
		const id = randomUUID();
		const data = updateVaultData(d => {
			d.connections.push({ ...input, id });
			// Only user & password logins keep a password; pgpass/IAM/none never store one.
			if (input?.auth === 'password' && typeof password === 'string' && password.length > 0) d.secrets[secretKeys.connectionPassword(id)] = password;
			storeTunnelSecrets(d.secrets, id, input, extra);
		});
		connectionLog(id).info('Connection created');
		return { connections: data.connections, id };
	});

	// A copy with a new id and name; the saved password is copied too, so the copy works right away.
	ipcMain.handle(IPC.CONNECTION_DUPLICATE, (_e, id: string, name: unknown): CreateConnectionResult => {
		const source = getVaultData().connections.find(c => c.id === id);
		if (!source) throw new Error(`Unknown connection: ${id}`);
		if (typeof name !== 'string' || !name.trim()) throw new Error('A name is required');
		const copyId = randomUUID();
		const data = updateVaultData(d => {
			d.connections.push({ ...structuredClone(source), id: copyId, name: name.trim().slice(0, 100), favorite: false });
			// Every secret of the connection: password, SSH and TLS secrets, the trusted host key.
			const prefix = secretKeys.connectionPrefix(id);
			for (const [key, secret] of Object.entries(d.secrets)) if (key.startsWith(prefix)) d.secrets[secretKeys.connectionPrefix(copyId) + key.slice(prefix.length)] = secret;
			if (d.schemaCache[id]) d.schemaCache[copyId] = structuredClone(d.schemaCache[id]);
		});
		connectionLog(copyId).info(`Connection created as a copy of "${source.name}"`);
		return { connections: data.connections, id: copyId };
	});

	// `password`: a string replaces the stored one; null keeps it (as long as the login still uses one).
	ipcMain.handle(IPC.CONNECTION_UPDATE, async (_e, id: string, input: ConnectionInput, password: string | null, extra?: ConnectionSecrets): Promise<UpdateConnectionResult> => {
		const current = getVaultData().connections.find(c => c.id === id);
		if (!current) throw new Error(`Unknown connection: ${id}`);
		// Name, category, favorite and environment are just labels; anything else applies on the next connect.
		const target = ({ name: _n, categoryId: _c, favorite: _f, id: _i, environment: _env, ...rest }: Partial<Connection>): string => stableJson(rest);
		const newSecret = (value: unknown): boolean => typeof value === 'string' && value.length > 0;
		const disconnected = target(current) !== target({ ...input }) || newSecret(password) || Object.values(extra ?? {}).some(newSecret);
		if (disconnected) await sessions.disconnect(id);
		const data = updateVaultData(d => {
			d.connections = d.connections.map(c => (c.id === id ? { ...input, id } : c));
			// Another server or database: what was cached belongs to the old one.
			if (target(current) !== target({ ...input })) delete d.schemaCache[id];
			const key = secretKeys.connectionPassword(id);
			if (input?.auth !== 'password') delete d.secrets[key];
			else if (typeof password === 'string' && password.length > 0) d.secrets[key] = password;
			storeTunnelSecrets(d.secrets, id, input, extra);
		});
		connectionLog(id).info(disconnected ? 'Settings changed; disconnected to apply them' : 'Settings changed');
		return { connections: data.connections, disconnected };
	});

	// Secrets of the connection go with it (vaultStore.normalize drops orphaned ones).
	// Drag & drop in the explorer: the vault's order of connections is the order in the tree.
	ipcMain.handle(IPC.CONNECTIONS_ARRANGE, (_e, request: ArrangeRequest): Connection[] => {
		const ids = new Set(Array.isArray(request?.ids) ? request.ids.filter(id => typeof id === 'string') : []);
		if (!ids.size) return getVaultData().connections;
		return updateVaultData(d => {
			const moved = d.connections.filter(c => ids.has(c.id));
			const rest = d.connections.filter(c => !ids.has(c.id));
			const target = typeof request.target === 'string' ? rest.find(c => c.id === request.target) : undefined;
			let categoryId: string | null;
			let at: number;
			if (target) {
				categoryId = target.categoryId ?? null;
				at = rest.indexOf(target) + (request.position === 'after' ? 1 : 0);
			} else {
				const wanted = request.categoryId;
				categoryId = typeof wanted === 'string' && d.categories.some(c => c.id === wanted) ? wanted : null;
				at = rest.length;
			}
			for (const c of moved) c.categoryId = categoryId;
			rest.splice(at, 0, ...moved);
			d.connections = rest;
		}).connections;
	});

	ipcMain.handle(IPC.CONNECTION_DELETE, async (_e, id: string): Promise<Connection[]> => {
		await sessions.disconnect(id);
		const data = updateVaultData(d => {
			d.connections = d.connections.filter(c => c.id !== id);
		});
		connectionLog(id).info('Connection deleted');
		return data.connections;
	});

	ipcMain.handle(IPC.KUBE_CONTEXTS, (): Promise<string[]> => listContexts());
	ipcMain.handle(IPC.KUBE_NAMESPACES, (_e, context: unknown): Promise<KubeNamespaces> => {
		if (typeof context !== 'string' || !KUBE_CONTEXT_PATTERN.test(context)) throw new Error('Invalid kubectl context');
		return listNamespaces(context);
	});
	ipcMain.handle(IPC.KUBE_TARGETS, (_e, context: unknown, namespace: unknown): Promise<KubeTarget[]> => {
		if (typeof context !== 'string' || !KUBE_CONTEXT_PATTERN.test(context) || typeof namespace !== 'string' || !KUBE_NAMESPACE_PATTERN.test(namespace)) throw new Error('Invalid kubectl context or namespace');
		return listTargets(context, namespace);
	});
	const contextAndNamespace = (context: unknown, namespace: unknown): [string, string] => {
		if (typeof context !== 'string' || !KUBE_CONTEXT_PATTERN.test(context) || typeof namespace !== 'string' || !KUBE_NAMESPACE_PATTERN.test(namespace)) throw new Error('Invalid kubectl context or namespace');
		return [context, namespace];
	};
	// Names and keys only: the values of a Secret never reach the renderer.
	ipcMain.handle(IPC.KUBE_SECRETS, (_e, context: unknown, namespace: unknown): Promise<KubeSecretInfo[]> => listSecrets(...contextAndNamespace(context, namespace)));
	ipcMain.handle(IPC.KUBE_SELECT, (_e, context: unknown, namespace: unknown, selector: unknown): Promise<KubeSelection> => {
		if (typeof selector !== 'string' || !KUBE_SELECTOR_PATTERN.test(selector)) throw new Error('Invalid label selector');
		return selectPods(...contextAndNamespace(context, namespace), selector);
	});
	ipcMain.handle(IPC.CLOUD_KUBE_PROXIES, (_e, instance: unknown, refresh: unknown, context: unknown): Promise<KubeProxyLookup> => {
		if (typeof instance !== 'string' || !GCP_INSTANCE_PATTERN.test(instance)) throw new Error('Invalid instance connection name');
		if (context !== undefined && context !== null && (typeof context !== 'string' || !KUBE_CONTEXT_PATTERN.test(context))) throw new Error('Invalid kubectl context');
		return findProxies(instance, refresh === true, context || undefined);
	});

	ipcMain.handle(IPC.DIALOG_PICK_DATABASE_FILE, async (e, engine: unknown): Promise<string | null> => {
		const platform = PLATFORMS.find(p => p.id === engine);
		if (!platform || platform.kind !== 'file') throw new Error('Not a file-based platform');
		const win = BrowserWindow.fromWebContents(e.sender);
		const options: Electron.OpenDialogOptions = {
			properties: ['openFile'],
			filters: [
				{ name: platform.label, extensions: [...platform.fileExtensions] },
				{ name: '*', extensions: ['*'] },
			],
		};
		const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
		return result.canceled ? null : (result.filePaths[0] ?? null);
	});

	// Certificates and keys: only the path is kept, the file is read when connecting.
	ipcMain.handle(IPC.DIALOG_PICK_FILE, async (e, kind: unknown, current: unknown): Promise<string | null> => {
		const filters = typeof kind === 'string' ? PICK_FILTERS[kind] : undefined;
		if (!filters) throw new Error('Unknown kind of file');
		const win = BrowserWindow.fromWebContents(e.sender);
		const start = typeof current === 'string' && current.trim() ? expandHome(current.trim()) : kind === 'sshKey' ? path.join(os.homedir(), '.ssh') : undefined;
		const options: Electron.OpenDialogOptions = {
			properties: ['openFile', 'showHiddenFiles'],
			...(start ? { defaultPath: start } : {}),
			filters: [...filters, { name: '*', extensions: ['*'] }],
		};
		const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
		return result.canceled ? null : (result.filePaths[0] ?? null);
	});

	// Only the key the last connect attempt showed can be trusted, and only for the host it came from:
	// the jump host, or the SFTP server of an SFTP connection.
	ipcMain.handle(IPC.CONNECTION_TRUST_HOST_KEY, (_e, id: unknown, fingerprint: unknown): void => {
		const question = typeof id === 'string' ? sessions.hostKeyQuestion(id) : undefined;
		const connection = getVaultData().connections.find(c => c.id === id);
		const proxy = connection?.proxy?.kind === 'ssh' ? connection.proxy : undefined;
		const of = (host: string | undefined, port: number | undefined): boolean => !!question && question.host === host && question.port === port;
		const slot = proxy && of(proxy.host, proxy.port) ? secretKeys.sshHostKey(id as string) : connection?.engine === 'sftp' && of(connection.host?.trim(), connection.port ?? 22) ? secretKeys.sftpHostKey(id as string) : null;
		if (!question || !slot || question.fingerprint !== fingerprint) throw new Error('This host key is no longer the one asked about. Connect again');
		const key = question.fingerprint;
		updateVaultData(d => {
			d.secrets[slot] = JSON.stringify({ host: question.host, port: question.port, fingerprint: key });
		});
		sessions.forgetHostKeyQuestion(id as string);
		connectionLog(id as string).info(`SSH host key ${key} of ${question.host}:${question.port} is trusted for this connection now`);
	});

	ipcMain.handle(IPC.CONNECTION_CONNECT, async (_e, id: string): Promise<ConnectResult> => {
		const connection = getVaultData().connections.find(c => c.id === id);
		if (!connection) return { status: 'error', error: `Unknown connection: ${id}` };
		return sessions.connect(connection);
	});

	ipcMain.handle(IPC.CONNECTION_DISCONNECT, (_e, id: string): Promise<void> => sessions.disconnect(id));

	ipcMain.handle(IPC.CONNECTION_SCHEMAS, async (_e, id: string): Promise<SchemaInfo[]> => {
		const schemas = await sessions.listSchemas(id);
		updateVaultData(d => {
			if (d.connections.some(c => c.id === id)) d.schemaCache[id] = schemas;
		});
		return schemas;
	});

	ipcMain.handle(IPC.CONNECTION_OBJECTS, (_e, id: string): Promise<ObjectGroup[]> => sessions.listObjects(id));
	ipcMain.handle(IPC.CONNECTION_OBJECT_DEFINITION, (_e, id: string, kind: unknown, name: unknown, detail: unknown): Promise<ObjectDefinition | null> => {
		if (typeof kind !== 'string' || !(OBJECT_KINDS as readonly string[]).includes(kind) || typeof name !== 'string') throw new Error('Invalid object');
		return sessions.objectDefinition(id, kind as ObjectKind, name, typeof detail === 'string' ? detail : undefined);
	});

	ipcMain.handle(IPC.CONNECTION_QUERY, (_e, id: string, sql: unknown, maxRows: unknown, schema: unknown, params: unknown): Promise<QueryResult> => {
		if (typeof sql !== 'string' || !sql.trim()) throw new Error('Empty statement');
		return sessions.query(id, sql, typeof maxRows === 'number' && Number.isFinite(maxRows) ? maxRows : undefined, typeof schema === 'string' && schema ? schema.slice(0, 200) : undefined, cleanParams(params));
	});

	ipcMain.handle(IPC.CONNECTION_CANCEL, (_e, id: string): Promise<void> => sessions.cancel(id));

	ipcMain.handle(IPC.CONNECTION_DDL, (_e, id: string, action: unknown, execute: unknown): Promise<string> => sessions.ddl(id, action, execute === true));
	ipcMain.handle(IPC.CONNECTION_TABLE_DESIGN, (_e, id: string, request: unknown): Promise<DesignResponse> => sessions.tableDesign(String(id), request));
	ipcMain.handle(IPC.CONNECTION_ROW_CASCADE, (_e, id: string, request: unknown): Promise<CascadeResponse> => rowCascade(String(id), request));
	ipcMain.handle(IPC.CONNECTION_MONGO_ADMIN, (_e, id: string, request: unknown): Promise<MongoAdminResponse> => sessions.mongoAdmin(String(id), request));
	ipcMain.handle(IPC.CONNECTION_ACTIVE, (): Record<string, ConnectResult> => sessions.active());
	ipcMain.handle(IPC.CONNECTION_ACTIVITY, (_e, id: string): Promise<ActivitySession[]> => sessions.activity(id));
	ipcMain.handle(PLATFORM_INFO_IPC, (_e, id: string): Promise<PlatformInfo> => sessions.platformInfo(String(id)));
	ipcMain.handle(IPC.CONNECTION_PERFORMANCE, (_e, id: string, request: unknown): Promise<PerformanceReport> => sessions.performance(String(id), parsePerformanceRequest(request)));
	ipcMain.handle(IPC.CONNECTION_TERMINATE, (_e, id: string, sessionId: unknown, cancel: unknown): Promise<void> => sessions.stopSession(id, String(sessionId), cancel === true));

	ipcMain.handle(IPC.CONNECTION_COLUMN_CATALOG, (_e, id: string): Promise<ColumnCatalog> => sessions.columnCatalog(id));

	ipcMain.handle(IPC.CONNECTION_TABLE_DETAILS, (_e, id: string, schema: unknown, table: unknown): Promise<TableDetails> => {
		if (typeof schema !== 'string' || typeof table !== 'string') throw new Error('Unknown table');
		return sessions.tableDetails(id, schema, table);
	});
	ipcMain.handle(IPC.CONNECTION_DOCUMENTS, (_e, id: string, request: unknown): Promise<DocumentsResponse> => {
		const r = request as DocumentsRequest | null;
		if (!r || typeof r !== 'object' || !['find', 'replace', 'insert', 'delete', 'children'].includes(r.op) || typeof r.schema !== 'string' || typeof r.table !== 'string') throw new Error('Unknown request');
		if ((r.op === 'replace' || r.op === 'delete') && typeof r.id !== 'string') throw new Error('Unknown document');
		if ((r.op === 'replace' || r.op === 'insert') && typeof r.source !== 'string') throw new Error('No document');
		return sessions.documents(id, r);
	});
	ipcMain.handle(IPC.CONNECTION_STORAGE, (event, id: string, request: unknown): Promise<StorageResponse> => {
		const r = request as StorageRequest | null;
		const text = (v: unknown): boolean => typeof v === 'string' && v.length <= 1024;
		if (!r || typeof r !== 'object' || !(STORAGE_OPS as readonly string[]).includes(r.op) || !text(r.bucket) || !r.bucket) throw new Error('Unknown request');
		if ((r.op === 'details' || r.op === 'preview' || r.op === 'link' || r.op === 'text' || r.op === 'open') && (!text(r.key) || !r.key)) throw new Error('Unknown object');
		if ((r.op === 'delete' || r.op === 'download') && (!Array.isArray(r.keys) || !r.keys.length || r.keys.length > 10_000 || !r.keys.every(k => text(k) && k))) throw new Error('Unknown objects');
		if ((r.op === 'list' || r.op === 'mkdir' || r.op === 'upload') && !text(r.prefix)) throw new Error('Unknown folder');
		if (r.op === 'mkdir' && !r.prefix.replace(/\/+$/, '')) throw new Error('Folder name missing');
		if (r.op === 'link' && (!Number.isInteger(r.seconds) || r.seconds < 60 || r.seconds > LINK_MAX_SECONDS)) throw new Error('Link lifetime out of range');
		if (r.op === 'upload' && r.paths !== undefined && (!Array.isArray(r.paths) || !r.paths.every(p => typeof p === 'string' && (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p))))) throw new Error('Unknown files');
		const window = BrowserWindow.fromWebContents(event.sender);
		return sessions.storageRequest(id, r, {
			async pickFolder() {
				const options = { properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[], buttonLabel: 'Download' };
				const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
				return result.canceled ? null : (result.filePaths[0] ?? null);
			},
			async pickFiles() {
				const options = { properties: ['openFile', 'openDirectory', 'multiSelections'] as ('openFile' | 'openDirectory' | 'multiSelections')[], buttonLabel: 'Upload' };
				const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
				return result.canceled ? [] : result.filePaths;
			},
			// Per connection: the same key on two connections is not the same file.
			cache: (object, name, size, contentType, open) => cachedUrl(`${id}|${object}`, name, size, contentType, open),
		});
	});
	ipcMain.handle(IPC.CONNECTION_BROKER, (_e, id: string, request: unknown): Promise<BrokerResponse> => {
		const r = request as BrokerRequest | null;
		const name = (v: unknown): boolean => typeof v === 'string' && v.length <= 255;
		if (!r || typeof r !== 'object' || !(BROKER_OPS as readonly string[]).includes(r.op) || !name(r.vhost) || !r.vhost) throw new Error('Unknown request');
		if ('name' in r && (!name(r.name) || (!r.name && r.op !== 'exchange'))) throw new Error('Unknown queue or exchange');
		if (r.op === 'setPolicy') {
			const p = r.policy as BrokerPolicy | null;
			if (!p || !name(p.name) || !p.name.trim()) throw new Error('Policy name missing');
			if (typeof p.pattern !== 'string' || !p.pattern || p.pattern.length > 1024) throw new Error('Pattern missing');
			if (!(POLICY_TARGETS as readonly string[]).includes(p.applyTo)) throw new Error('Unknown target');
			if (!Number.isInteger(p.priority) || Math.abs(p.priority) > 1_000_000) throw new Error('Priority must be a whole number');
			if (!p.definition || typeof p.definition !== 'object' || Array.isArray(p.definition) || !Object.keys(p.definition).length || JSON.stringify(p.definition).length > 64 * 1024) throw new Error('A policy needs at least one setting');
		}
		if (r.op === 'move') {
			const target = r.target as MoveTarget | null;
			if (!target || !['queue', 'exchange'].includes(target.kind) || !name(target.name) || !target.name) throw new Error('Unknown target');
			if (target.kind === 'exchange' && !name(target.routingKey)) throw new Error('Unknown routing key');
			if (target.kind === 'queue' && target.name === r.name) throw new Error('Source and target are the same queue');
			if (r.count !== null && (!Number.isInteger(r.count) || r.count < 1)) throw new Error('Message count out of range');
			if (!['shovel', 'fetch'].includes(r.method)) throw new Error('Unknown method');
		}
		if (r.op === 'createShovel') {
			const s = r.shovel as ShovelSpec | null;
			const uri = (v: unknown): boolean => typeof v === 'string' && v.length <= 2048 && (v === '' || /^amqps?:\/\//.test(v));
			const end = (e: ShovelEnd | null | undefined): boolean => !!e && ['queue', 'exchange'].includes(e.kind) && uri(e.uri) && name(e.name) && name(e.key) && (e.kind === 'exchange' || !!e.name);
			if (!s || !name(s.name) || !s.name.trim()) throw new Error('Shovel name missing');
			if (!end(s.source) || !end(s.destination)) throw new Error('Source or destination incomplete');
			if (!(SHOVEL_ACK_MODES as readonly string[]).includes(s.ackMode)) throw new Error('Unknown acknowledgement mode');
			if (s.deleteAfter !== 'never' && s.deleteAfter !== 'queue-length' && !(Number.isInteger(s.deleteAfter) && s.deleteAfter > 0)) throw new Error('Unknown delete-after');
			if (s.deleteAfter === 'queue-length' && s.source.kind !== 'queue') throw new Error('Only a queue can be emptied once');
		}
		if (r.op === 'closeConnection' && (!r.name || typeof r.reason !== 'string' || r.reason.length > 200)) throw new Error('Unknown connection');
		if (r.op === 'peek' && (!Number.isInteger(r.count) || r.count < 1 || r.count > PEEK_MAX)) throw new Error('Message count out of range');
		if (r.op === 'publish') {
			if (!name(r.exchange) || !name(r.routingKey) || typeof r.payload !== 'string' || Buffer.byteLength(r.payload) > PUBLISH_MAX_BYTES) throw new Error('Unknown message');
			if (!r.properties || typeof r.properties !== 'object' || Array.isArray(r.properties)) throw new Error('Unknown message properties');
		}
		if (r.op === 'createQueue' && !['classic', 'quorum', 'stream'].includes(r.type)) throw new Error('Unknown queue type');
		if ((r.op === 'createQueue' || r.op === 'createExchange') && (!r.name.trim() || r.name.startsWith('amq.'))) throw new Error('Names starting with "amq." are reserved');
		if (r.op === 'createQueue' && r.arguments !== undefined) {
			const args = r.arguments as Record<string, unknown>;
			if (!args || typeof args !== 'object' || Object.keys(args).some(k => !(QUEUE_ARGUMENTS as readonly string[]).includes(k))) throw new Error('Unknown queue argument');
			for (const k of ['x-message-ttl', 'x-max-length']) if (args[k] !== undefined && (!Number.isInteger(args[k]) || (args[k] as number) < 0)) throw new Error(`${k} must be a whole number`);
			for (const k of ['x-dead-letter-exchange', 'x-dead-letter-routing-key']) if (args[k] !== undefined && !name(args[k])) throw new Error(`Unknown ${k}`);
		}
		if (r.op === 'createExchange' && !['direct', 'fanout', 'topic', 'headers'].includes(r.type)) throw new Error('Unknown exchange type');
		if ((r.op === 'bind' || r.op === 'unbind') && (!name(r.source) || !r.source || !name(r.destination) || !r.destination || !['queue', 'exchange'].includes(r.destinationType))) throw new Error('Unknown binding');
		if (r.op === 'bind' && !name(r.routingKey)) throw new Error('Unknown routing key');
		if (r.op === 'unbind' && (typeof r.propertiesKey !== 'string' || r.propertiesKey.length > 1024)) throw new Error('Unknown binding');
		if (r.op === 'exportDefinitions' && typeof r.server !== 'boolean') throw new Error('Unknown request');
		if (r.op === 'previewDefinitions' || r.op === 'importDefinitions') {
			const d = r.definitions as unknown;
			if (!d || typeof d !== 'object' || Array.isArray(d)) throw new Error('The file is no RabbitMQ definitions file (a JSON object is expected)');
			if (Buffer.byteLength(JSON.stringify(d)) > DEFINITIONS_MAX_BYTES) throw new Error(`The file is too large (at most ${DEFINITIONS_MAX_BYTES / 1024 / 1024} MB)`);
			if (r.source !== undefined && !name(r.source)) throw new Error('Unknown source vhost');
		}
		// Export: where to save first, then read and write; the definitions never go to the renderer.
		if (r.op === 'exportDefinitions') return exportDefinitions(id, r);
		return sessions.brokerRequest(id, r);
	});
	ipcMain.handle(IPC.CONNECTION_KAFKA, (_e, id: string, request: unknown): Promise<KafkaResponse> => sessions.kafkaRequest(id, checkKafkaRequest(request)));
	ipcMain.handle(IPC.CONNECTION_TIMESERIES, (_e, id: string, request: unknown): Promise<TimeSeriesResponse> => sessions.timeseriesRequest(id, cleanTimeSeriesRequest(request)));
	ipcMain.handle(IPC.CONNECTION_CLOUD_QUEUE, (_e, id: string, request: unknown): Promise<CloudQueueResponse> => sessions.cloudQueueRequest(id, checkCloudQueueRequest(request)));
	ipcMain.handle(IPC.CONNECTION_NATS, (event, id: string, request: unknown): Promise<NatsResponse> => {
		const window = BrowserWindow.fromWebContents(event.sender);
		return sessions.natsRequest(id, checkNatsRequest(request), {
			// An object store's object: saved where the user says, under its own name by default.
			async saveFile(name: string) {
				const options = { defaultPath: path.join(app.getPath('downloads'), path.basename(name)) };
				const picked = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
				return picked.canceled || !picked.filePath ? null : picked.filePath;
			},
		});
	});
	ipcMain.handle(IPC.CONNECTION_KV, (_e, id: string, request: unknown): Promise<KvResponse> => sessions.kvRequest(id, checkKvRequest(request)));
	ipcMain.handle(IPC.CONNECTION_SEARCH_ADMIN, (_e, id: string, request: unknown): Promise<SearchAdminResponse> => sessions.searchAdminRequest(id, checkSearchAdminRequest(request)));
	ipcMain.handle(IPC.CONNECTION_BIGTABLE, (_e, id: string, request: unknown): Promise<BigtableResponse> => sessions.bigtableRequest(id, checkBigtableRequest(request)));
	ipcMain.handle(IPC.CONNECTION_REDIS, (_e, id: string, request: unknown): Promise<RedisResponse> => {
		const r = request as RedisRequest | null;
		if (!r || typeof r !== 'object' || !['keys', 'read', 'edit'].includes(r.op) || !Number.isInteger(r.db) || r.db < 0) throw new Error('Unknown request');
		if (r.op !== 'keys' && typeof r.key !== 'string') throw new Error('Unknown key');
		if (r.op === 'edit' && (!r.edit || typeof r.edit !== 'object' || typeof r.edit.op !== 'string')) throw new Error('Unknown change');
		return sessions.redisBrowse(id, r);
	});
	ipcMain.handle(IPC.CONNECTION_QUEUE_ACTION, (_e, id: string, schema: unknown, table: unknown, action: unknown): Promise<QueueStatus> => {
		if (typeof schema !== 'string' || typeof table !== 'string') throw new Error('Unknown queue');
		if (!(QUEUE_ACTIONS as readonly unknown[]).includes(action)) throw new Error('Unknown queue action');
		return sessions.queueAction(id, schema, table, action as QueueAction);
	});
	ipcMain.handle(IPC.CONNECTION_QUEUE_LIMITS, (_e, id: string, schema: unknown, table: unknown, request: unknown): Promise<QueueStatus> => {
		if (typeof schema !== 'string' || typeof table !== 'string') throw new Error('Unknown queue');
		const r = request as LimitsRequest | null;
		const whole = (v: unknown, max: number): boolean => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max;
		if (!r || typeof r !== 'object' || (r.op !== 'set' && r.op !== 'unthrottle')) throw new Error('Unknown request');
		if (r.op === 'set') {
			if (r.concurrency !== null && !whole(r.concurrency, LIMIT_MAX.concurrency)) throw new Error('Invalid concurrency');
			if (r.rateLimit !== null && (typeof r.rateLimit !== 'object' || !whole(r.rateLimit.max, LIMIT_MAX.jobs) || !whole(r.rateLimit.duration, LIMIT_MAX.duration))) throw new Error('Invalid rate limit');
		}
		return sessions.queueLimits(id, schema, table, r);
	});
	ipcMain.handle(IPC.CONNECTION_QUEUE_JOB, (_e, id: string, schema: unknown, table: unknown, jobId: unknown): Promise<JobLookup> => {
		if (typeof schema !== 'string' || typeof table !== 'string') throw new Error('Unknown queue');
		if (typeof jobId !== 'string' || !jobId || jobId.length > 500) throw new Error('Invalid job id');
		return sessions.queueJob(id, schema, table, jobId);
	});
	ipcMain.handle(IPC.CONNECTION_QUEUE_METRICS, (_e, id: string, schema: unknown, table: unknown, minutes: unknown): Promise<QueueMetrics> => {
		if (typeof schema !== 'string' || typeof table !== 'string') throw new Error('Unknown queue');
		if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > METRICS_MAX_MINUTES) throw new Error('Invalid time range');
		return sessions.queueMetrics(id, schema, table, minutes);
	});
	ipcMain.handle(IPC.CONNECTION_QUEUE_SCHEDULERS, (_e, id: string, schema: unknown, table: unknown, request: unknown): Promise<SchedulerResponse> => {
		if (typeof schema !== 'string' || typeof table !== 'string') throw new Error('Unknown queue');
		const r = request as SchedulerRequest | null;
		if (!r || typeof r !== 'object' || !['list', 'remove', 'runNow'].includes(r.op)) throw new Error('Unknown request');
		if (r.op !== 'list' && (typeof r.id !== 'string' || !r.id)) throw new Error('Unknown scheduler');
		return sessions.queueSchedulers(id, schema, table, r);
	});

	const tableFilter = (filter: unknown): { where?: string; orderBy?: string } => {
		const f = (filter ?? {}) as { where?: unknown; orderBy?: unknown };
		return { where: typeof f.where === 'string' ? f.where : undefined, orderBy: typeof f.orderBy === 'string' ? f.orderBy : undefined };
	};
	ipcMain.handle(IPC.CONNECTION_TABLE_ROWS, (_e, id: string, schema: unknown, table: unknown, filter: unknown, limit: unknown, offset: unknown): Promise<QueryResult> => {
		const connection = getVaultData().connections.find(c => c.id === id);
		if (!connection || typeof schema !== 'string' || typeof table !== 'string') throw new Error('Unknown table');
		const rows = typeof limit === 'number' && Number.isFinite(limit) ? limit : undefined;
		const skip = typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
		return sessions.tableRows(id, connection.engine, schema, table, tableFilter(filter), rows, skip);
	});
	ipcMain.handle(IPC.CONNECTION_TABLE_COUNT, (_e, id: string, schema: unknown, table: unknown, filter: unknown): Promise<number> => {
		const connection = getVaultData().connections.find(c => c.id === id);
		if (!connection || typeof schema !== 'string' || typeof table !== 'string') throw new Error('Unknown table');
		return sessions.tableCount(id, connection.engine, schema, table, tableFilter(filter));
	});
	ipcMain.handle(IPC.CONNECTION_INSPECT, (_e, id: string, request: unknown): Promise<InspectResponse> => {
		const connection = getVaultData().connections.find(c => c.id === id);
		if (!connection) throw new Error('Unknown connection');
		return inspect(id, connection.engine, request);
	});

	ipcMain.handle(IPC.CONNECTION_DIAGRAM, (_e, id: string, schema: unknown): Promise<SchemaDiagram> => {
		if (typeof schema !== 'string') throw new Error('Unknown schema');
		return sessions.diagram(id, schema);
	});

	ipcMain.handle(IPC.DIAGRAM_LAYOUT_GET, (_e, id: string, schema: string): DiagramLayout => getVaultData().diagramLayouts[`${id}|${schema}`] ?? {});

	// An empty layout removes the entry (back to automatic layout); the vault schema checks the numbers.
	ipcMain.handle(IPC.DIAGRAM_LAYOUT_SAVE, (_e, id: string, schema: unknown, layout: DiagramLayout): void => {
		if (typeof schema !== 'string' || !getVaultData().connections.some(c => c.id === id)) throw new Error('Unknown schema');
		updateVaultData(d => {
			if (layout && Object.keys(layout).length) d.diagramLayouts[`${id}|${schema}`] = layout;
			else delete d.diagramLayouts[`${id}|${schema}`];
		});
	});

	ipcMain.handle(IPC.CONNECTION_TABLE_INFO, (_e, id: string, schema: unknown, table: unknown): Promise<TableShape> => {
		if (typeof schema !== 'string' || typeof table !== 'string') throw new Error('Unknown table');
		return sessions.tableShape(id, schema, table);
	});

	// The renderer sends values, never SQL: statements are built (and checked against the table) in main.
	ipcMain.handle(IPC.CONNECTION_APPLY_CHANGES, (_e, id: string, schema: unknown, table: unknown, changes: TableChanges): Promise<void> => {
		const connection = getVaultData().connections.find(c => c.id === id);
		if (!connection || typeof schema !== 'string' || typeof table !== 'string') throw new Error('Unknown table');
		if (!changes || !Array.isArray(changes.updates) || !Array.isArray(changes.inserts) || !Array.isArray(changes.deletes)) throw new Error('Invalid changes');
		return sessions.applyChanges(id, connection.engine, schema, table, changes);
	});

	ipcMain.handle(IPC.CONNECTION_PREVIEW_CHANGES, (_e, id: string, schema: unknown, table: unknown, changes: TableChanges): Promise<string[]> => {
		const connection = getVaultData().connections.find(c => c.id === id);
		if (!connection || typeof schema !== 'string' || typeof table !== 'string') throw new Error('Unknown table');
		if (!changes || !Array.isArray(changes.updates) || !Array.isArray(changes.inserts) || !Array.isArray(changes.deletes)) throw new Error('Invalid changes');
		return sessions.previewChanges(id, connection.engine, schema, table, changes);
	});

	ipcMain.handle(IPC.VIRTUAL_VIEWS_LIST, (): VirtualView[] => getVaultData().virtualViews);

	// New (no id) or changed view; the vault schema validates name and statement.
	ipcMain.handle(IPC.VIRTUAL_VIEW_SAVE, (_e, input: VirtualViewInput): { views: VirtualView[]; id: string } => {
		if (!getVaultData().connections.some(c => c.id === input?.connectionId)) throw new Error('Unknown connection');
		const viewId = input.id ?? randomUUID();
		const view: VirtualView = { id: viewId, connectionId: input.connectionId, name: String(input.name ?? ''), sql: String(input.sql ?? '') };
		const data = updateVaultData(d => {
			const index = d.virtualViews.findIndex(v => v.id === viewId);
			if (index >= 0) d.virtualViews[index] = view;
			else d.virtualViews.push(view);
		});
		return { views: data.virtualViews, id: viewId };
	});

	ipcMain.handle(IPC.VIRTUAL_VIEW_DELETE, (_e, viewId: string): VirtualView[] => updateVaultData(d => void (d.virtualViews = d.virtualViews.filter(v => v.id !== viewId))).virtualViews);

	ipcMain.handle(IPC.CONNECTION_SCHEMA_CACHE, (): Record<string, SchemaInfo[]> => getVaultData().schemaCache);
}
