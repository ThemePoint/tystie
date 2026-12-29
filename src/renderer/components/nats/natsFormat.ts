import { useI18n } from 'vue-i18n';
import type { Connection } from '../../../shared/ipc';
import type { NatsConfigEntry } from '../../../shared/nats';
import { formatBytes, formatCount } from '../../format';
import { useConfirm } from '../../composables/useConfirm';
import { isProtected } from '../../composables/useEnvironments';
import { formatDuration } from '../kafka/kafkaFormat';

/**
 * Asks before a change: deleting and purging always, sending and putting only on protected
 * connections. Protected connections also want their name typed, as elsewhere in the app.
 */
export function useNatsConfirm(connection: () => Connection) {
	const { confirm } = useConfirm();
	const { t } = useI18n();
	return async (options: { title: string; message?: string; confirmLabel: string; destructive?: boolean }): Promise<boolean> => {
		const c = connection();
		const guarded = isProtected(c);
		if (!options.destructive && !guarded) return true;
		return confirm({
			title: options.title,
			message: [options.message, guarded ? t('nats.protected', { name: c.name }) : ''].filter(Boolean).join(' '),
			confirmLabel: options.confirmLabel,
			cancelLabel: t('nats.cancel'),
			destructive: !!options.destructive,
			...(guarded ? { typeToConfirm: c.name, typeLabel: t('nats.typeName', { name: c.name }) } : {}),
		});
	};
}

/** Milliseconds as a duration; 0 means forever. */
export const ageText = (ms: number, forever: string): string => (ms > 0 ? formatDuration(ms) : forever);

/** A stream setting as text: -1 limits as "unlimited", 0 times as "forever", flags as yes / no. */
export function configText(entry: NatsConfigEntry, t: (key: string) => string): string {
	const v = entry.value;
	if (entry.kind === 'flag') return v ? t('nats.yes') : t('nats.no');
	if (typeof v !== 'number') return String(v);
	if (entry.kind === 'count') return v < 0 ? t('nats.unlimited') : formatCount(v);
	if (entry.kind === 'bytes') return v < 0 ? t('nats.unlimited') : formatBytes(v);
	if (entry.kind === 'ms') return v > 0 ? formatDuration(v) : entry.name === 'max_age' ? t('nats.forever') : t('nats.off');
	return String(v);
}

/** How far behind a consumer is, as a dot colour. */
export function pendingTone(pending: number, ackPending: number): string {
	if (!pending && !ackPending) return 'bg-emerald-500';
	return pending + ackPending < 1000 ? 'bg-amber-500' : 'bg-rose-500';
}
