import { ref } from 'vue';
import { DEFAULT_WRITE_SAFETY, type WriteSafety } from '../../shared/writeSafety';

/** The console's safety net for writes (Settings → General), the open account's; module-level, shared by every console. */
const settings = ref<WriteSafety>({ ...DEFAULT_WRITE_SAFETY });
let loading: Promise<void> | null = null;

const withDefaults = (value: Partial<WriteSafety> | undefined): WriteSafety => ({ ...DEFAULT_WRITE_SAFETY, ...(value ?? {}) });

/** Loads the settings once; a failure keeps the defaults and tries again next time. */
export function loadWriteSafety(): Promise<void> {
	loading ??= window.api.preferences
		.get()
		.then(p => void (settings.value = withDefaults(p.writeSafety)))
		.catch(() => void (loading = null));
	return loading;
}

// Each account has its own: after locking (or switching accounts) they are loaded again.
window.addEventListener('tystie:locked', () => {
	loading = null;
	settings.value = { ...DEFAULT_WRITE_SAFETY };
});

export async function saveWriteSafety(patch: Partial<WriteSafety>): Promise<void> {
	const next = await window.api.preferences.update({ writeSafety: { ...settings.value, ...patch } });
	settings.value = withDefaults(next.writeSafety);
}

export function useWriteSafety() {
	return { settings, loadWriteSafety, saveWriteSafety };
}
