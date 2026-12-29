import { app, safeStorage, systemPreferences } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { unlockVaultWithKey, vaultKeyCopy } from '../storage/vaultStore';
import log from '../logger';

/**
 * Unlock with Touch ID (macOS): the vault key, sealed with Electron's safeStorage (whose key lives
 * in the login keychain), in `<userData>/vaults/<accountId>.touchid`. Touch ID gates opening it;
 * the master password itself is never stored. Changing the master password keeps the vault key, so
 * the blob stays valid; turning Touch ID off deletes it.
 */

const blobPath = (accountId: string): string => path.join(app.getPath('userData'), 'vaults', `${accountId}.touchid`);

export function touchIdAvailable(): boolean {
	if (process.platform !== 'darwin') return false;
	try {
		return systemPreferences.canPromptTouchID() && safeStorage.isEncryptionAvailable();
	} catch {
		return false;
	}
}

export const touchIdEnabled = (accountId: string): boolean => fs.existsSync(blobPath(accountId));

export function disableTouchId(accountId: string): void {
	fs.rmSync(blobPath(accountId), { force: true });
	log.info(`[touchid] turned off for ${accountId}`);
}

/** Asks for the fingerprint; `false` when the user cancels or it fails. */
async function prompt(reason: string): Promise<boolean> {
	try {
		await systemPreferences.promptTouchID(reason);
		return true;
	} catch {
		return false;
	}
}

/** Seals the unlocked vault's key for Touch ID, after one fingerprint to make sure it works. */
export async function enableTouchId(reason: string): Promise<boolean> {
	if (!touchIdAvailable()) throw new Error('Touch ID is not available');
	if (!(await prompt(reason))) return false;
	const { accountId, key } = vaultKeyCopy();
	try {
		const sealed = safeStorage.encryptString(key.toString('base64'));
		const file = blobPath(accountId);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, sealed, { mode: 0o600 });
		fs.renameSync(tmp, file);
	} finally {
		key.fill(0);
	}
	log.info(`[touchid] turned on for ${accountId}`);
	return true;
}

export type TouchIdUnlock = 'ok' | 'cancelled' | 'unavailable';

/** Fingerprint, then the stored key opens the vault. A blob that no longer fits is removed. */
export async function unlockWithTouchId(accountId: string, reason: string): Promise<TouchIdUnlock> {
	if (!touchIdAvailable() || !touchIdEnabled(accountId)) return 'unavailable';
	if (!(await prompt(reason))) return 'cancelled';
	let key: Buffer | null = null;
	try {
		key = Buffer.from(safeStorage.decryptString(fs.readFileSync(blobPath(accountId))), 'base64');
		if (unlockVaultWithKey(accountId, key)) return 'ok';
		log.warn(`[touchid] stored key does not open ${accountId}; removing it`);
	} catch (err) {
		log.warn(`[touchid] stored key for ${accountId} is unreadable; removing it`, err);
	} finally {
		key?.fill(0);
	}
	disableTouchId(accountId);
	return 'unavailable';
}
