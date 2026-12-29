import type { Preferences } from '../../shared/ipc';
import { getConfig, updateConfig } from '../storage/configStore';
import { ACCOUNT_PREFERENCE_KEYS } from '../storage/schema';
import { getVaultData, unlockedAccountId, updateVaultData } from '../storage/vaultStore';

/**
 * Preferences come from two places: the device's (config.json: language, appearance, tool paths) and the
 * open account's (its vault: write safety, auto-lock). An account that has not set one yet uses the device's
 * value, which is where all of them lived before accounts had their own.
 */
type AccountKey = (typeof ACCOUNT_PREFERENCE_KEYS)[number];
const isAccountKey = (key: string): key is AccountKey => (ACCOUNT_PREFERENCE_KEYS as readonly string[]).includes(key);

/** What applies right now: the device's preferences with the open account's on top. */
export function effectivePreferences(): Preferences {
	const device = getConfig().preferences;
	if (!unlockedAccountId()) return device;
	return { ...device, ...(getVaultData().preferences ?? {}) };
}

/** Saves a change: account keys into the open vault (the device's while locked), the rest into config.json. */
export function updatePreferences(patch: Partial<Preferences>): Preferences {
	const entries = Object.entries(patch ?? {}).filter(([, value]) => value !== undefined);
	const forAccount = unlockedAccountId() ? Object.fromEntries(entries.filter(([key]) => isAccountKey(key))) : {};
	const forDevice = Object.fromEntries(entries.filter(([key]) => !(key in forAccount)));
	if (Object.keys(forDevice).length) updateConfig(c => void Object.assign(c.preferences, forDevice));
	if (Object.keys(forAccount).length) updateVaultData(d => void (d.preferences = { ...(d.preferences ?? {}), ...forAccount }));
	return effectivePreferences();
}
