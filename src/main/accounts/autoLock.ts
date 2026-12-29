import { powerMonitor } from 'electron';
import { effectivePreferences } from '../preferences/accountPreferences';
import { unlockedAccountId } from '../storage/vaultStore';
import log from '../logger';

/**
 * Locks the vault on its own: after `autoLockMinutes` without keyboard or mouse input (the whole
 * system's idle time, so working in another app keeps it open) and, with `lockOnSleep`, when the
 * Mac sleeps or its screen locks. `lockNow` is the same path as the lock button.
 */
const CHECK_MS = 30_000;

export function startAutoLock(lockNow: (why: string) => Promise<void>): void {
	const lockIfOpen = (why: string): void => {
		if (unlockedAccountId()) void lockNow(why);
	};
	setInterval(() => {
		// The open account's setting (see preferences/accountPreferences).
		const minutes = effectivePreferences().autoLockMinutes;
		if (!minutes || !unlockedAccountId()) return;
		if (powerMonitor.getSystemIdleTime() >= minutes * 60) lockIfOpen(`idle for ${minutes} min`);
	}, CHECK_MS).unref();
	const onSleep = (why: string) => (): void => {
		if (effectivePreferences().lockOnSleep) lockIfOpen(why);
	};
	powerMonitor.on('lock-screen', onSleep('screen locked'));
	powerMonitor.on('suspend', onSleep('system sleep'));
	log.info('[autolock] watching idle time and sleep');
}
