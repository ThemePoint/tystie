import { shallowRef } from 'vue';

export interface ConfirmOptions {
	title: string;
	message?: string;
	/** Monospace text below the message, selectable (e.g. a fingerprint). */
	detail?: string;
	confirmLabel: string;
	cancelLabel: string;
	/** Red confirm button, e.g. for deleting. */
	destructive?: boolean;
	/** Protected environments: this text must be typed before confirming (`typeLabel` asks for it). */
	typeToConfirm?: string;
	typeLabel?: string;
}

interface OpenConfirm extends ConfirmOptions {
	resolve: (ok: boolean) => void;
}

/** The one open confirmation of the window; rendered by UiConfirmDialog in App.vue. */
const pending = shallowRef<OpenConfirm | null>(null);

/** Asks the user; resolves true on confirm, false on cancel / Escape / click outside. */
function confirm(options: ConfirmOptions): Promise<boolean> {
	pending.value?.resolve(false);
	return new Promise(resolve => {
		pending.value = { ...options, resolve };
	});
}

function settle(ok: boolean): void {
	const open = pending.value;
	pending.value = null;
	open?.resolve(ok);
}

export function useConfirm() {
	return { pending, confirm, settle };
}
