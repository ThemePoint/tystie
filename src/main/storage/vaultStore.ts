import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { deriveKey, KEY_BYTES, newKdfParams, open, seal } from './crypto';
import { VAULT_VERSION, normalizeCopilotChats, vaultDataSchema, vaultFileSchema, type VaultData, type VaultFile } from './schema';
import { readJson, writeJsonAtomic } from './jsonFile';
import { normalizeBoard } from './boardSchema';
import { normalizeRecentTabs, normalizeWorkspaces } from './workspaceSchema';
import { BOARD_TAB_SCOPE } from '../../shared/boards';
import { QUERY_BOOK_TAB_SCOPE } from '../../shared/queryBook';
import log from '../logger';

/**
 * One encrypted vault per account: `<userData>/vaults/<accountId>.vault.json`.
 *
 *   master password ──scrypt(salt)──▶ key-encryption key ──AES-GCM──▶ vault key ──AES-GCM──▶ data
 *
 * The master password is never stored. The vault key is random and only exists decrypted in memory
 * while the vault is unlocked; changing the password later only re-encrypts `keyWrap`.
 * Every write re-encrypts the whole data blob with a fresh IV.
 */

export class VaultLockedError extends Error {
	constructor() {
		super('The vault is locked');
	}
}

interface Session {
	accountId: string;
	key: Buffer;
	file: VaultFile;
	data: VaultData;
}

let session: Session | null = null;

/** Naming scheme for entries in VaultData.secrets. */
export const secretKeys = {
	connectionPassword: (connectionId: string): string => `connection:${connectionId}:password`,
	/** SSH jump host: password, key passphrase, and the host key trusted for it (JSON, see main/cloud/ssh). */
	sshPassword: (connectionId: string): string => `connection:${connectionId}:sshPassword`,
	sshPassphrase: (connectionId: string): string => `connection:${connectionId}:sshPassphrase`,
	sshHostKey: (connectionId: string): string => `connection:${connectionId}:sshHostKey`,
	/** The SFTP server's host key trusted for an SFTP connection (JSON, like sshHostKey). */
	sftpHostKey: (connectionId: string): string => `connection:${connectionId}:sftpHostKey`,
	/** SOCKS5 or HTTP proxy password. */
	proxyPassword: (connectionId: string): string => `connection:${connectionId}:proxyPassword`,
	/** Password of the SSL/TLS client key. */
	tlsKeyPassword: (connectionId: string): string => `connection:${connectionId}:tlsKeyPassword`,
	/** A secret extra field of the platform (Confluent's Schema Registry secret). */
	paramSecret: (connectionId: string, param: string): string => `connection:${connectionId}:param:${param}`,
	connectionPrefix: (connectionId: string): string => `connection:${connectionId}:`,
};

const vaultPath = (accountId: string): string => path.join(app.getPath('userData'), 'vaults', `${accountId}.vault.json`);

// Ties each ciphertext to its account and purpose, so blobs can't be moved between vaults or fields.
// Bound into every vault ever written: stays 'querynook' although the app is called tystie now.
const aad = (accountId: string, part: 'key' | 'data'): string => `querynook/vault/v${VAULT_VERSION}/${accountId}/${part}`;

/** Drops duplicate ids, points connections of unknown categories to "uncategorized" and drops unknown environments. */
export function normalize(data: VaultData): VaultData {
	const unique = <T extends { id: string }>(items: T[]): T[] => items.filter((item, i) => items.findIndex(other => other.id === item.id) === i);
	const categories = unique(data.categories);
	const known = new Set(categories.map(c => c.id));
	const environments = unique(data.environments ?? []);
	const knownEnvironments = new Set(environments.map(e => e.id));
	const connections = unique(data.connections)
		.map(c => (c.categoryId && !known.has(c.categoryId) ? { ...c, categoryId: null } : c))
		.map(c => {
			if (!c.environment || knownEnvironments.has(c.environment)) return c;
			const rest = { ...c };
			delete rest.environment;
			return rest;
		});
	const connectionIds = new Set(connections.map(c => c.id));
	// Secrets of connections that no longer exist are removed with them.
	const secrets = Object.fromEntries(Object.entries(data.secrets).filter(([key]) => !key.startsWith('connection:') || connectionIds.has(key.split(':')[1])));
	const schemaCache = Object.fromEntries(Object.entries(data.schemaCache ?? {}).filter(([id]) => connectionIds.has(id)));
	const virtualViews = unique(data.virtualViews ?? []).filter(v => connectionIds.has(v.connectionId));
	const consoles = unique(data.consoles ?? []).filter(c => connectionIds.has(c.connectionId));
	const consoleIds = new Set(consoles.map(c => c.id));
	const pinnedResults = (data.pinnedResults ?? []).filter(p => consoleIds.has(p.consoleId));
	const queryFiles = unique(data.queryFiles ?? []).filter(f => connectionIds.has(f.connectionId));
	const diagramLayouts = Object.fromEntries(Object.entries(data.diagramLayouts ?? {}).filter(([key]) => connectionIds.has(key.split('|')[0])));
	// Boards belong to no connection: kept as they are, also when a connection they read from is deleted (its widgets then say so).
	const boards = unique(data.boards ?? []).map(normalizeBoard);
	const boardIds = new Set(boards.map(b => b.id));
	// Query Book entries belong to no connection either: kept whatever connections are deleted.
	const queryBook = data.queryBook ? unique(data.queryBook) : undefined;
	const bookIds = new Set((queryBook ?? []).map(e => e.id));
	const openTabs = (data.openTabs ?? []).filter(t =>
		t.kind === 'board' ? t.connectionId === BOARD_TAB_SCOPE && !!t.id && boardIds.has(t.id) : t.kind === 'querybook' ? t.connectionId === QUERY_BOOK_TAB_SCOPE && !!t.id && bookIds.has(t.id) : connectionIds.has(t.connectionId),
	);
	const queryHistory = (data.queryHistory ?? []).filter(h => connectionIds.has(h.connectionId));
	return {
		categories,
		environments,
		connections,
		secrets,
		schemaCache,
		virtualViews,
		boards,
		consoles,
		...(queryBook ? { queryBook } : {}),
		...(pinnedResults.length ? { pinnedResults } : {}),
		queryFiles,
		diagramLayouts,
		openTabs,
		queryHistory,
		...(data.copilot ? { copilot: data.copilot } : {}),
		...(data.preferences ? { preferences: data.preferences } : {}),
		...(data.copilotChats ? { copilotChats: normalizeCopilotChats(data.copilotChats) } : {}),
		...(data.recentTabs ? { recentTabs: normalizeRecentTabs(data.recentTabs, connectionIds) } : {}),
		...(data.workspaces ? { workspaces: normalizeWorkspaces(data.workspaces) } : {}),
	};
}

function write(accountId: string, key: Buffer, kdfAndWrap: Pick<VaultFile, 'kdf' | 'keyWrap'>, data: VaultData): VaultFile {
	const file: VaultFile = { formatVersion: VAULT_VERSION, ...kdfAndWrap, data: seal(key, Buffer.from(JSON.stringify(data), 'utf8'), aad(accountId, 'data')) };
	writeJsonAtomic(vaultPath(accountId), file);
	return file;
}

export const vaultExists = (accountId: string): boolean => fs.existsSync(vaultPath(accountId));

/** The vault file of a deleted account, for the trash (never of the open one). */
export function vaultFileOf(accountId: string): string {
	if (session?.accountId === accountId) throw new Error('Lock the vault before removing it');
	return vaultPath(accountId);
}

/** Creates a new vault for `accountId` and leaves it unlocked. */
export async function createVault(accountId: string, password: string, initial: VaultData): Promise<void> {
	if (vaultExists(accountId)) throw new Error(`Vault for ${accountId} already exists`);
	const kdf = newKdfParams();
	const kek = await deriveKey(password, kdf);
	const key = randomBytes(KEY_BYTES);
	try {
		const keyWrap = seal(kek, key, aad(accountId, 'key'));
		const data = normalize(vaultDataSchema.parse(initial));
		lock();
		session = { accountId, key, data, file: write(accountId, key, { kdf, keyWrap }, data) };
	} finally {
		kek.fill(0);
	}
	log.info(`[vault] created vault for ${accountId}`);
}

/** `false` for a wrong password. Throws if the file is missing or damaged. */
export async function unlockVault(accountId: string, password: string): Promise<boolean> {
	const file = vaultFileSchema.parse(readJson(vaultPath(accountId)));
	const kek = await deriveKey(password, file.kdf);
	let key: Buffer;
	try {
		key = open(kek, file.keyWrap, aad(accountId, 'key'));
	} catch {
		return false; // GCM tag mismatch: wrong password
	} finally {
		kek.fill(0);
	}
	// The key is right, so a failure from here on means the data blob itself is damaged or tampered with.
	const data = normalize(vaultDataSchema.parse(JSON.parse(open(key, file.data, aad(accountId, 'data')).toString('utf8'))));
	lock();
	session = { accountId, key, file, data };
	log.info(`[vault] unlocked ${accountId}`);
	return true;
}

/**
 * Unlocks with the vault key itself (Touch ID keeps it, sealed by the OS keychain). `false` when the
 * key does not open this vault, e.g. a blob left from an older vault.
 */
export function unlockVaultWithKey(accountId: string, key: Buffer): boolean {
	const file = vaultFileSchema.parse(readJson(vaultPath(accountId)));
	let plain: Buffer;
	try {
		plain = open(key, file.data, aad(accountId, 'data'));
	} catch {
		return false;
	}
	const data = normalize(vaultDataSchema.parse(JSON.parse(plain.toString('utf8'))));
	lock();
	session = { accountId, key: Buffer.from(key), file, data };
	log.info(`[vault] unlocked ${accountId} with its stored key`);
	return true;
}

/** Whether `password` opens the unlocked vault (asked again before changing security settings). */
export async function verifyPassword(password: string): Promise<boolean> {
	const current = session;
	if (!current) throw new VaultLockedError();
	const kek = await deriveKey(password, current.file.kdf);
	try {
		const key = open(kek, current.file.keyWrap, aad(current.accountId, 'key'));
		const same = key.length === current.key.length && timingSafeEqual(key, current.key);
		key.fill(0);
		return same;
	} catch {
		return false;
	} finally {
		kek.fill(0);
	}
}

/**
 * New master password for the unlocked vault: a fresh salt and key-encryption key wrap the same
 * vault key; the data is re-sealed and the file replaced atomically. The vault key itself stays,
 * so a Touch ID unlock keeps working. `false` when `current` is wrong.
 */
export async function changeMasterPassword(current: string, next: string): Promise<boolean> {
	if (!(await verifyPassword(current))) return false;
	const active = session;
	if (!active) throw new VaultLockedError();
	const kdf = newKdfParams();
	const kek = await deriveKey(next, kdf);
	try {
		// Locked or switched while scrypt ran: change nothing.
		if (session !== active) throw new VaultLockedError();
		const keyWrap = seal(kek, active.key, aad(active.accountId, 'key'));
		// Written before the session takes it: a failed write leaves the old file (and password) in place.
		active.file = write(active.accountId, active.key, { kdf, keyWrap }, active.data);
	} finally {
		kek.fill(0);
	}
	log.info(`[vault] master password changed for ${active.accountId}`);
	return true;
}

/** A copy of the unlocked vault's key, for sealing it with the OS keychain (Touch ID). Wipe it after use. */
export function vaultKeyCopy(): { accountId: string; key: Buffer } {
	if (!session) throw new VaultLockedError();
	return { accountId: session.accountId, key: Buffer.from(session.key) };
}

const lockListeners = new Set<() => void>();
/** Runs `listener` whenever the vault locks (also before another account's vault opens), to drop decrypted state. */
export function onVaultLock(listener: () => void): void {
	lockListeners.add(listener);
}

/** Wipes the vault key from memory. Decrypted data objects are dropped for the GC. */
export function lock(): void {
	if (!session) return;
	session.key.fill(0);
	log.info(`[vault] locked ${session.accountId}`);
	session = null;
	for (const listener of lockListeners) listener();
}

export const unlockedAccountId = (): string | null => session?.accountId ?? null;

export function getVaultData(): VaultData {
	if (!session) throw new VaultLockedError();
	return session.data;
}

/** `mutate` works on a copy; the result is validated, re-encrypted and written atomically. */
export function updateVaultData(mutate: (draft: VaultData) => void): VaultData {
	if (!session) throw new VaultLockedError();
	const draft = structuredClone(session.data);
	mutate(draft);
	const data = normalize(vaultDataSchema.parse(draft));
	session.file = write(session.accountId, session.key, session.file, data);
	session.data = data;
	return data;
}
