import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_LOCALE } from '../../shared/i18n';
import { accountSchema, CONFIG_VERSION, configSchema, preferencesSchema, type ConfigFile } from './schema';
import { FutureVersionError, migrate } from './migrations';
import { quarantine, readJson, writeJsonAtomic } from './jsonFile';
import log from '../logger';

/**
 * App-level, unencrypted state: `<userData>/config.json` — preferences and the list of accounts,
 * i.e. what is needed before a vault is unlocked. Read once, kept in memory, every change
 * validated and written atomically.
 */

const DEFAULT_CONFIG: ConfigFile = {
	formatVersion: CONFIG_VERSION,
	preferences: { locale: DEFAULT_LOCALE, theme: 'system', autoLockMinutes: 15, lockOnSleep: true },
	accounts: [],
	lastAccountId: null,
};

let config: ConfigFile | null = null;
/** Set when config.json comes from a newer app version: we show it but never overwrite it. */
let readOnly = false;

export const configPath = (): string => path.join(app.getPath('userData'), 'config.json');

/** Keeps every entry that is still valid when the document as a whole is not. */
function salvage(doc: Record<string, unknown>): ConfigFile {
	const accounts = Array.isArray(doc.accounts)
		? doc.accounts.flatMap(item => {
				const result = accountSchema.safeParse(item);
				return result.success ? [result.data] : [];
			})
		: [];
	return {
		formatVersion: CONFIG_VERSION,
		preferences: preferencesSchema.safeParse(doc.preferences).data ?? DEFAULT_CONFIG.preferences,
		accounts: accounts.filter((a, i) => accounts.findIndex(b => b.id === a.id) === i),
		lastAccountId: null,
	};
}

function load(): ConfigFile {
	const file = configPath();
	let raw: unknown;
	try {
		raw = readJson(file);
	} catch (err) {
		// Not even valid JSON: keep the broken file for inspection and start over.
		log.error('[config] config.json is unreadable, moving it aside', err);
		const moved = quarantine(file);
		if (moved) log.warn(`[config] broken config saved as ${moved}`);
		return persist(structuredClone(DEFAULT_CONFIG));
	}

	if (raw === undefined) {
		log.info(`[config] no config yet, creating ${file}`);
		return persist(structuredClone(DEFAULT_CONFIG));
	}

	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		quarantine(file);
		return persist(structuredClone(DEFAULT_CONFIG));
	}

	let doc: Record<string, unknown>;
	try {
		doc = migrate(raw as Record<string, unknown>);
	} catch (err) {
		if (err instanceof FutureVersionError) {
			log.warn(`[config] ${err.message} — opening read-only`);
			readOnly = true;
			return salvage(raw as Record<string, unknown>);
		}
		throw err;
	}

	const parsed = configSchema.safeParse(doc);
	if (parsed.success) {
		const migrated = (raw as Record<string, unknown>).formatVersion !== CONFIG_VERSION;
		return migrated ? persist(parsed.data) : parsed.data;
	}

	// Partly invalid (e.g. edited by hand): keep a backup, then continue with what is still valid.
	log.warn('[config] config.json has invalid entries, keeping the valid ones', parsed.error.issues);
	fs.copyFileSync(file, `${file}.backup-${Date.now()}`);
	return persist(salvage(doc));
}

function persist(next: ConfigFile): ConfigFile {
	if (!readOnly) writeJsonAtomic(configPath(), next);
	return next;
}

export function getConfig(): ConfigFile {
	config ??= load();
	return config;
}

/**
 * Changes the config: `mutate` works on a copy, the result is validated before anything is written.
 * An invalid change throws and leaves both memory and disk untouched.
 */
export function updateConfig(mutate: (draft: ConfigFile) => void): ConfigFile {
	if (readOnly) throw new Error('config.json was written by a newer version of the app and is read-only');
	const draft = structuredClone(getConfig());
	mutate(draft);
	config = persist(configSchema.parse(draft));
	return config;
}
