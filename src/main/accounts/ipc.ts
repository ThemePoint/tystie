import { disconnectAll } from '../drivers/sessions';
import { cancelAllJobs } from '../backup/run';
import { BrowserWindow, ipcMain, shell } from 'electron';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DEFAULT_ENVIRONMENTS, IPC, type ChangePasswordResult, type DeleteAccountResult, type SessionState, type TouchIdStatus, type TouchIdUnlockResult, type UnlockResult } from '../../shared/ipc';
import { getConfig, updateConfig } from '../storage/configStore';
import { changeMasterPassword, createVault, lock, unlockedAccountId, unlockVault, vaultFileOf, verifyPassword } from '../storage/vaultStore';
import { disableTouchId, enableTouchId, touchIdAvailable, touchIdEnabled, unlockWithTouchId } from './touchId';
import { startAutoLock } from './autoLock';
import type { VaultData } from '../storage/schema';
import log from '../logger';

const DEFAULT_VAULT: VaultData = {
	categories: [
		{ id: 'production', name: 'Production', color: 'rose' },
		{ id: 'staging', name: 'Staging', color: 'amber' },
		{ id: 'development', name: 'Development', color: 'sky' },
	],
	environments: DEFAULT_ENVIRONMENTS.map(e => ({ ...e })),
	connections: [],
	secrets: {},
	schemaCache: {},
	virtualViews: [],
	boards: [],
	consoles: [],
	queryFiles: [],
	diagramLayouts: {},
	openTabs: [],
	queryHistory: [],
};

/**
 * Brute-force brake on top of scrypt's cost: after 3 wrong passwords each further attempt waits
 * 2s, 4s, 8s … up to 60s. Kept in memory per account (an attacker with the file can skip it,
 * scrypt is what protects the file itself).
 */
const failures = new Map<string, { count: number; until: number }>();
const FREE_ATTEMPTS = 3;

/**
 * Runs a password check under the brute-force brake: refused while the account waits, counted
 * when wrong, forgotten when right.
 */
async function braked(accountId: string, check: () => Promise<boolean>): Promise<UnlockResult> {
	const state = failures.get(accountId);
	if (state && state.until > Date.now()) return { ok: false, reason: 'tooManyAttempts', retryAfterMs: state.until - Date.now() };
	if (await check()) {
		failures.delete(accountId);
		return { ok: true };
	}
	const count = (state?.count ?? 0) + 1;
	const waitMs = count < FREE_ATTEMPTS ? 0 : Math.min(60_000, 1000 * 2 ** (count - FREE_ATTEMPTS + 1));
	failures.set(accountId, { count, until: Date.now() + waitMs });
	log.warn(`[accounts] wrong master password for ${accountId} (${count}x)`);
	return { ok: false, reason: 'wrongPassword', retryAfterMs: waitMs || undefined };
}

/** The account whose vault is open; security changes need one. */
function openAccount(): string {
	const id = unlockedAccountId();
	if (!id) throw new Error('The vault is locked');
	return id;
}

/** Closes every database session and wipes the vault key: the lock button, idle and sleep. */
async function lockAll(): Promise<void> {
	cancelAllJobs();
	await disconnectAll();
	lock();
}

function sessionState(): SessionState {
	const { accounts, lastAccountId } = getConfig();
	return { accounts, lastAccountId, unlockedAccountId: unlockedAccountId() };
}

function checkPassword(password: unknown): string {
	// Weak passwords are allowed on purpose (the user decides); only an empty one is refused.
	if (typeof password !== 'string' || password.length === 0) throw new Error('Master password must not be empty');
	return password;
}

export function registerAccountsIpc(): void {
	ipcMain.handle(IPC.SESSION_STATE, (): SessionState => sessionState());

	ipcMain.handle(IPC.ACCOUNT_CREATE_LOCAL, async (_e, name: string, password: string): Promise<SessionState> => {
		// Several local accounts side by side, each with its own vault; names tell them apart on the lock screen.
		const wanted = typeof name === 'string' ? name.trim().toLowerCase() : '';
		if (wanted && getConfig().accounts.some(a => a.name.trim().toLowerCase() === wanted)) throw new Error('An account with this name already exists');
		const id = randomUUID();
		const initial: VaultData = structuredClone(DEFAULT_VAULT);
		const account = { id, kind: 'local' as const, name: typeof name === 'string' ? name.trim() : '', createdAt: new Date().toISOString() };
		checkPassword(password);
		// Register the account first (validates the name); if creating the vault fails, it is removed again.
		updateConfig(c => void c.accounts.push(account));
		try {
			await createVault(id, password, initial);
		} catch (err) {
			updateConfig(c => void (c.accounts = c.accounts.filter(a => a.id !== id)));
			throw err;
		}
		updateConfig(c => void (c.lastAccountId = id));
		log.info(`[accounts] created local account ${id}`);
		return sessionState();
	});

	ipcMain.handle(IPC.ACCOUNT_RENAME, (_e, name: unknown): SessionState => {
		const accountId = openAccount();
		const next = typeof name === 'string' ? name.trim() : '';
		if (!next) throw new Error('The name must not be empty');
		if (getConfig().accounts.some(a => a.id !== accountId && a.name.trim().toLowerCase() === next.toLowerCase())) throw new Error('An account with this name already exists');
		updateConfig(c => void c.accounts.forEach(a => a.id === accountId && (a.name = next)));
		log.info(`[accounts] renamed ${accountId}`);
		return sessionState();
	});

	// Deleting the open account: its master password once more, then lock, then the vault (and the Touch ID key)
	// go to the system trash rather than being erased, so a mistake can still be undone from there.
	ipcMain.handle(IPC.ACCOUNT_DELETE, async (_e, password: unknown): Promise<DeleteAccountResult> => {
		const accountId = openAccount();
		const checked = await braked(accountId, async () => typeof password === 'string' && (await verifyPassword(password)));
		if (!checked.ok) return checked;
		await lockAll();
		disableTouchId(accountId);
		const file = vaultFileOf(accountId);
		if (fs.existsSync(file)) {
			try {
				await shell.trashItem(file);
			} catch (err) {
				log.warn('[accounts] could not move the vault to the trash, removing it', err);
				fs.rmSync(file, { force: true });
			}
		}
		updateConfig(c => {
			c.accounts = c.accounts.filter(a => a.id !== accountId);
			if (c.lastAccountId === accountId) c.lastAccountId = c.accounts[0]?.id ?? null;
		});
		failures.delete(accountId);
		log.info(`[accounts] deleted account ${accountId}`);
		return { ok: true, state: sessionState() };
	});

	ipcMain.handle(IPC.VAULT_UNLOCK, async (_e, accountId: string, password: string): Promise<UnlockResult> => {
		if (!getConfig().accounts.some(a => a.id === accountId)) throw new Error(`Unknown account: ${accountId}`);
		const result = await braked(accountId, async () => typeof password === 'string' && (await unlockVault(accountId, password)));
		if (result.ok) updateConfig(c => void (c.lastAccountId = accountId));
		return result;
	});

	ipcMain.handle(IPC.VAULT_CHANGE_PASSWORD, async (_e, current: unknown, next: unknown): Promise<ChangePasswordResult> => {
		const accountId = openAccount();
		const password = checkPassword(next);
		if (typeof current !== 'string') return { ok: false, reason: 'wrongPassword' };
		return braked(accountId, () => changeMasterPassword(current, password));
	});

	// ---- Touch ID ----
	ipcMain.handle(IPC.TOUCHID_STATUS, async (_e, accountId: unknown): Promise<TouchIdStatus> => {
		const available = await touchIdAvailable();
		return { available, enabled: available && typeof accountId === 'string' && touchIdEnabled(accountId) };
	});
	/** Asks for the master password once more, then for the fingerprint. */
	ipcMain.handle(IPC.TOUCHID_ENABLE, async (_e, password: unknown, reason: unknown): Promise<ChangePasswordResult | TouchIdUnlockResult> => {
		const accountId = openAccount();
		const checked = await braked(accountId, async () => typeof password === 'string' && (await verifyPassword(password)));
		if (!checked.ok) return checked;
		return (await enableTouchId(typeof reason === 'string' ? reason : 'unlock tystie')) ? { ok: true } : { ok: false, reason: 'cancelled' };
	});
	ipcMain.handle(IPC.TOUCHID_DISABLE, (): void => disableTouchId(openAccount()));
	ipcMain.handle(IPC.TOUCHID_UNLOCK, async (_e, accountId: string, reason: unknown): Promise<TouchIdUnlockResult> => {
		if (!getConfig().accounts.some(a => a.id === accountId)) throw new Error(`Unknown account: ${accountId}`);
		const result = await unlockWithTouchId(accountId, typeof reason === 'string' ? reason : 'unlock tystie');
		if (result !== 'ok') return { ok: false, reason: result };
		failures.delete(accountId);
		updateConfig(c => void (c.lastAccountId = accountId));
		return { ok: true };
	});

	ipcMain.handle(IPC.VAULT_LOCK, async (): Promise<SessionState> => {
		await lockAll();
		return sessionState();
	});

	// Locked by main (idle, sleep): the windows drop what they hold and show the lock screen.
	startAutoLock(async why => {
		await lockAll();
		log.info(`[autolock] locked: ${why}`);
		for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send(IPC.SESSION_LOCKED);
	});
}
