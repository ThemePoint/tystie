import { reactive } from 'vue';
import type { HeldTransaction } from '../../shared/transactions';
import i18n from '../i18n';
import { useConfirm } from './useConfirm';
import { showToast } from './useToast';

/**
 * Transactions consoles hold open (protected environments with "run writes in a transaction"), as main
 * reports them. Keyed like the console's tab (`console:<id>`, `file:<id>`), so a reloaded window finds
 * them again and the tab bar can mark them.
 */
const held = reactive(new Map<string, HeldTransaction>());

const cleanError = (err: unknown): string => (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

export async function refreshHeld(): Promise<void> {
	try {
		const list = await window.api.transactions.list();
		held.clear();
		for (const tx of list) held.set(tx.key, tx);
	} catch {
		// Main answers again on the next run.
	}
}

export async function commitHeld(key: string): Promise<boolean> {
	return end(key, 'commit');
}

export async function rollbackHeld(key: string): Promise<boolean> {
	return end(key, 'rollback');
}

async function end(key: string, how: 'commit' | 'rollback'): Promise<boolean> {
	const t = i18n.global.t;
	const before = held.get(key);
	try {
		const outcome = how === 'commit' ? await window.api.transactions.commit(key) : await window.api.transactions.rollback(key);
		const n = before?.changed ?? 0;
		showToast(`${t(outcome === 'committed' ? 'writeSafety.tx.committed' : 'writeSafety.tx.rolledBack')} · ${t('writeSafety.tx.changed', { n: n.toLocaleString(i18n.global.locale.value) }, n)}`, 'success', 2500);
		return true;
	} catch (err) {
		showToast(cleanError(err), 'error', 5000);
		return false;
	} finally {
		await refreshHeld();
	}
}

/** One question at a time: closing several tabs or connections at once asks in turn. */
let asking: Promise<unknown> = Promise.resolve();
function ask(run: () => Promise<boolean>): Promise<boolean> {
	const next = asking.then(run, run);
	asking = next.catch(() => undefined);
	return next;
}

/**
 * Before tabs close: their open transactions are named and rolled back once the user agrees. False
 * keeps everything open.
 */
export function confirmCloseHeld(keys: string[], nameOf: (key: string) => string): Promise<boolean> {
	return ask(async () => {
		const open = keys.map(k => held.get(k)).filter((tx): tx is HeldTransaction => !!tx);
		if (!open.length) return true;
		const t = i18n.global.t;
		const n = open.reduce((sum, tx) => sum + tx.changed, 0);
		const ok = await useConfirm().confirm({
			title: t('writeSafety.tx.closeTitle'),
			message: t('writeSafety.tx.closeMessage', { name: open.map(tx => nameOf(tx.key)).join(', '), n: n.toLocaleString(i18n.global.locale.value) }, n),
			confirmLabel: t('writeSafety.tx.rollbackAndClose'),
			cancelLabel: t('writeSafety.dialog.cancel'),
			destructive: true,
		});
		if (!ok) return false;
		for (const tx of open) if (!(await rollbackHeld(tx.key))) return false;
		return true;
	});
}

/** Before a connection is closed: main rolls back its transactions then, so the user is asked first. */
export function confirmDisconnectHeld(connectionId: string, name: string): Promise<boolean> {
	return ask(async () => {
		const open = [...held.values()].filter(tx => tx.connectionId === connectionId);
		if (!open.length) return true;
		const t = i18n.global.t;
		const n = open.reduce((sum, tx) => sum + tx.changed, 0);
		return useConfirm().confirm({
			title: t('writeSafety.tx.closeTitle'),
			message: t('writeSafety.tx.disconnectMessage', { name, n: n.toLocaleString(i18n.global.locale.value) }, n),
			confirmLabel: t('writeSafety.tx.rollbackAndDisconnect'),
			cancelLabel: t('writeSafety.dialog.cancel'),
			destructive: true,
		});
	});
}

export function useHeldTransactions() {
	return { held, refreshHeld, commitHeld, rollbackHeld };
}
