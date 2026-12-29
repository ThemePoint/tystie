import { computed, ref } from 'vue';
import type { DeleteAccountResult, SessionState, TouchIdUnlockResult, UnlockResult } from '../../shared/ipc';
import { useQueryDocs } from './useQueryDocs';
import { useTabs } from './useTabs';
import { clearAllTableEdits } from '../components/data/useTableEdits';
import { useExplorer } from './useExplorer';
import { useView } from './useView';

/** `setup`: the first account was just created and unlocked; the setup's second step (first connection) is still showing. */
export type SessionPhase = 'loading' | 'onboarding' | 'setup' | 'locked' | 'unlocked';
/** What the workspace opens right after the setup finished. */
export type SetupNext = 'connection' | 'import' | null;

const state = ref<SessionState | null>(null);
const inSetup = ref<boolean>(false);
/** The lock screen shows the form for another local account instead of the unlock form. */
const creatingAccount = ref<boolean>(false);
let setupNext: SetupNext = null;

const phase = computed((): SessionPhase => {
	if (!state.value) return 'loading';
	if (state.value.unlockedAccountId) return inSetup.value ? 'setup' : 'unlocked';
	return state.value.accounts.length > 0 && !creatingAccount.value ? 'locked' : 'onboarding';
});

const currentAccount = computed(() => state.value?.accounts.find(a => a.id === state.value?.unlockedAccountId) ?? null);

async function refresh(): Promise<void> {
	state.value = await window.api.session.state();
}

async function createLocalAccount(name: string, password: string): Promise<void> {
	const next = await window.api.session.createLocalAccount(name, password);
	creatingAccount.value = false;
	inSetup.value = true;
	state.value = next;
}

/** Leaves the setup for the workspace; `next` is opened there once the account's data has loaded. */
function finishSetup(next: SetupNext = null): void {
	setupNext = next;
	inSetup.value = false;
}

/** Returns what the setup asked to open, once. */
function takeSetupNext(): SetupNext {
	const next = setupNext;
	setupNext = null;
	return next;
}

async function unlock(accountId: string, password: string): Promise<UnlockResult> {
	const result = await window.api.session.unlock(accountId, password);
	if (result.ok) await refresh();
	return result;
}

/** Touch ID: the system's fingerprint prompt, then main opens the vault with the stored key. */
async function unlockWithTouchId(accountId: string, reason: string): Promise<TouchIdUnlockResult> {
	const result = await window.api.session.touchId.unlock(accountId, reason);
	if (result.ok) await refresh();
	return result;
}

/** Forgets every decrypted thing the renderer holds (after main locked or deleted the account). */
function forget(): void {
	inSetup.value = false;
	setupNext = null;
	useExplorer().reset();
	useQueryDocs().reset();
	clearAllTableEdits();
	useTabs().reset();
	useView().closeSettings();
	// For memory that can not be imported here without an import cycle (parameter values of consoles).
	window.dispatchEvent(new Event('tystie:locked'));
}

/** Locks the vault in main and forgets every decrypted thing the renderer holds. */
async function lock(): Promise<void> {
	state.value = await window.api.session.lock();
	forget();
}

async function renameAccount(name: string): Promise<void> {
	state.value = await window.api.session.renameAccount(name);
}

/** Deletes the open account (its master password once more); afterwards the lock screen or onboarding. */
async function deleteAccount(password: string): Promise<DeleteAccountResult> {
	const result = await window.api.session.deleteAccount(password);
	if (!result.ok) return result;
	state.value = result.state;
	forget();
	return result;
}

// Main locked on its own (idle, sleep): forget everything here too and show the lock screen.
window.api.session.onLocked(() => {
	if (state.value?.unlockedAccountId) void lock();
});

/** Another local account: locks the open one first (its data leaves memory), then shows the form. */
async function startNewAccount(): Promise<void> {
	if (state.value?.unlockedAccountId) await lock();
	creatingAccount.value = true;
}

/** Back from that form to unlocking an existing account. */
function cancelNewAccount(): void {
	creatingAccount.value = false;
}

export function useSession() {
	return { state, phase, currentAccount, creatingAccount, refresh, createLocalAccount, startNewAccount, cancelNewAccount, renameAccount, deleteAccount, finishSetup, takeSetupNext, unlock, unlockWithTouchId, lock };
}
