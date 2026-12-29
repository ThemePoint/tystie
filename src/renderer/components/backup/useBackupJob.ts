import { computed, onBeforeUnmount, ref } from 'vue';
import type { BackupEvent, JobStarted } from '../../../shared/backup';
import { showToast } from '../../composables/useToast';
import { formatBytes } from '../../format';
import i18n from '../../i18n';

/** "1:05" or "12 s". */
export function formatElapsed(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s} s`;
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} min`;
}

type Progress = Extract<BackupEvent, { type: 'progress' }>;
type End = Extract<BackupEvent, { type: 'end' }>;

/**
 * One running backup or restore of a dialog: its progress events and its end. A dialog closed while the
 * job runs keeps listening, so the end still shows up as a message.
 */
export function useBackupJob() {
	const jobId = ref<string | null>(null);
	const progress = ref<Progress | null>(null);
	const end = ref<End | null>(null);
	const running = computed(() => !!jobId.value && !end.value);
	let closed = false;
	let off: (() => void) | null = null;

	function listen(): void {
		off?.();
		off = window.api.backup.onEvent(event => {
			if (event.jobId !== jobId.value) return;
			if (event.type === 'progress') progress.value = event;
			else {
				end.value = event;
				off?.();
				off = null;
				if (closed) {
					const t = i18n.global.t;
					const time = formatElapsed(event.elapsedMs);
					if (event.status === 'done') showToast(event.size !== undefined ? t('backup.doneBackup', { size: formatBytes(event.size), time }) : t('backup.doneRestore', { time }), 'success', 4000);
					else if (event.status === 'failed') showToast(`${t('backup.failed', { time })} ${event.error ?? ''}`, 'error', 8000);
				}
			}
		});
	}

	async function start(run: () => Promise<JobStarted>): Promise<void> {
		progress.value = null;
		end.value = null;
		// Listening first: a quick job may end before `run` returns.
		jobId.value = '\u0000pending';
		const buffered: BackupEvent[] = [];
		const early = window.api.backup.onEvent(e => buffered.push(e));
		try {
			const started = await run();
			jobId.value = started.jobId;
			listen();
			for (const e of buffered.filter(x => x.jobId === started.jobId)) {
				if (e.type === 'progress') progress.value = e;
				else end.value = e;
			}
		} catch (err) {
			jobId.value = null;
			throw err;
		} finally {
			early();
		}
	}

	const cancel = (): void => {
		if (jobId.value && running.value) void window.api.backup.cancel(jobId.value);
	};
	const reset = (): void => {
		jobId.value = null;
		progress.value = null;
		end.value = null;
	};

	onBeforeUnmount(() => {
		closed = true;
		if (!running.value) off?.();
	});

	return { jobId, progress, end, running, start, cancel, reset };
}
