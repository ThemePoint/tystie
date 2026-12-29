import type { Component } from 'vue';
import { isProtected } from '../../composables/useEnvironments';
import { useI18n } from 'vue-i18n';
import { Brush, FastForward, Pause, Play, RotateCcw, Trash2 } from 'lucide-vue-next';
import type { Connection } from '../../../shared/ipc';
import { splitQueue, type JobStateName, type QueueAction, type QueueStatus } from '../../../shared/bullmq';
import type { ContextMenuItem } from '../../composables/useContextMenu';
import { useConfirm } from '../../composables/useConfirm';
import { useExplorer } from '../../composables/useExplorer';
import { showToast } from '../../composables/useToast';
import { cleanError } from '../query/useStatementRunner';
import { reloadTable, tableKey } from './tableLinks';

type Action = Exclude<QueueAction, 'status'>;

/** Per action: which jobs it works on (their count goes into the menu and the question), and whether it destroys them. */
const ACTIONS: Record<Exclude<Action, 'pause' | 'resume'>, { state: JobStateName; destructive: boolean }> = {
	retryFailed: { state: 'failed', destructive: false },
	promoteDelayed: { state: 'delayed', destructive: false },
	cleanCompleted: { state: 'completed', destructive: true },
	cleanFailed: { state: 'failed', destructive: true },
};
const isAction = (id: string): id is Action => id === 'pause' || id === 'resume' || id in ACTIONS;

/**
 * Actions on a whole BullMQ queue, from the explorer and the data view: pause / resume, retry all
 * failed jobs, run all delayed ones now, remove completed or failed ones. Asks first where it
 * changes what workers do or removes jobs, then refreshes the counts and an open data view.
 */
export function useQueueActions() {
	const { t } = useI18n();
	const { confirm } = useConfirm();
	const { refresh } = useExplorer();

	const status = (connection: Connection, schema: string, table: string): Promise<QueueStatus> => window.api.connections.queueAction(connection.id, schema, table, 'status');

	/** Menu entries for a queue in this state; `pause` is left out where the caller has a button of its own for it. */
	function menuItems(connection: Connection, queue: QueueStatus, withPause: boolean = true): ContextMenuItem[] {
		const writable = !connection.readOnly;
		const n = (state: JobStateName): number => queue.counts[state] ?? 0;
		const item = (id: keyof typeof ACTIONS, icon: Component): ContextMenuItem => ({
			id,
			label: t(`queue.${id}`, { n: n(ACTIONS[id].state) }, n(ACTIONS[id].state)),
			icon,
			enabled: writable && n(ACTIONS[id].state) > 0,
			danger: ACTIONS[id].destructive,
		});
		return [
			...(withPause ? [queue.paused ? { id: 'resume', label: t('queue.resume'), icon: Play, enabled: writable } : { id: 'pause', label: t('queue.pause'), icon: Pause, enabled: writable }] : []),
			item('retryFailed', RotateCcw),
			item('promoteDelayed', FastForward),
			{ type: 'separator' },
			item('cleanCompleted', Brush),
			item('cleanFailed', Trash2),
		];
	}

	async function run(connection: Connection, schema: string, table: string, action: string, queue: QueueStatus | null): Promise<QueueStatus | null> {
		if (!isAction(action)) return null;
		const name = splitQueue(table).queue;
		const production = isProtected(connection) ? t('activity.production') : '';
		// Resuming only lets workers go on: no question.
		if (action !== 'resume') {
			const n = action === 'pause' ? 0 : (queue?.counts[ACTIONS[action].state] ?? 0);
			const ok = await confirm({
				title: t(`queue.titles.${action}`, { queue: name, n }, n),
				message: [t(`queue.messages.${action}`), production].filter(Boolean).join(' '),
				confirmLabel: t(`queue.confirm.${action}`),
				cancelLabel: t('queue.cancel'),
				destructive: action === 'pause' || ACTIONS[action as keyof typeof ACTIONS]?.destructive === true,
			});
			if (!ok) return null;
		}
		try {
			const next = await window.api.connections.queueAction(connection.id, schema, table, action);
			const affected = next.affected ?? 0;
			showToast(action === 'pause' || action === 'resume' ? t(`queue.done.${action}`, { queue: name }) : t(`queue.done.${action}`, { n: affected }, affected));
			void refresh(connection.id);
			reloadTable(tableKey(connection.id, schema, table));
			return next;
		} catch (err) {
			showToast(cleanError(err), 'error', 5000);
			return null;
		}
	}

	return { status, menuItems, run };
}
