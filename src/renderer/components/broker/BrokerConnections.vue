<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Lock, Unplug } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { BrokerChannelRow, BrokerConnectionRow } from '../../../shared/broker';
	import { formatBytes, formatCount } from '../../format';
	import { useConfirm } from '../../composables/useConfirm';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';

	/**
	 * Who is connected to the vhost: client name, user, origin, protocol, channels and traffic, newest
	 * first. A row opens to its channels (prefetch, unacknowledged messages). A connection can be closed (the client gets the reason and usually reconnects).
	 * Reloads whenever the dashboard does (`tick`).
	 */
	const props = defineProps<{ connection: Connection; vhost: string; tick: number; search: string; /** Opens this connection's channels (picked in the explorer). */ focus?: string | null }>();
	const emit = defineEmits<{ changed: [] }>();
	const { t, locale } = useI18n();
	const { confirm } = useConfirm();
	const writable = computed(() => !props.connection.readOnly);

	const list = ref<BrokerConnectionRow[]>([]);
	const loaded = ref<boolean>(false);
	const error = ref<string>('');
	let loading = false;
	async function load(): Promise<void> {
		if (loading) return;
		loading = true;
		const vh = props.vhost;
		try {
			const result = await window.api.connections.broker(props.connection.id, { op: 'connections', vhost: vh });
			if (result.op === 'connections' && vh === props.vhost) {
				list.value = result.connections;
				loaded.value = true;
			}
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading = false;
		}
	}
	watch(
		() => props.tick,
		() => {
			void load();
			if (open.value) void loadChannels(open.value);
		},
	);

	// ---- channels of the opened connection ----
	const open = ref<string | null>(null);
	const channels = ref<BrokerChannelRow[] | null>(null);
	const channelError = ref<string>('');
	async function loadChannels(name: string): Promise<void> {
		try {
			const result = await window.api.connections.broker(props.connection.id, { op: 'channels', vhost: props.vhost, name });
			if (result.op === 'channels' && open.value === name) channels.value = result.channels;
			channelError.value = '';
		} catch (err) {
			if (open.value === name) channelError.value = cleanError(err);
		}
	}
	function toggle(name: string): void {
		open.value = open.value === name ? null : name;
		channels.value = null;
		channelError.value = '';
		if (open.value) void loadChannels(open.value);
	}
	/** Every consumer on the channel holds as many unacknowledged messages as it may: it waits for its own acks. */
	const saturated = (ch: BrokerChannelRow): boolean => ch.prefetch > 0 && ch.consumers > 0 && ch.unacked >= ch.prefetch * ch.consumers;
	watch(
		() => [props.connection.id, props.vhost],
		() => {
			list.value = [];
			loaded.value = false;
			open.value = null;
			void load();
		},
	);

	const rows = computed(() => {
		const needle = props.search.trim().toLowerCase();
		return list.value.filter(c => !needle || [c.client, c.user, c.peer].some(v => v.toLowerCase().includes(needle))).sort((a, b) => (b.connectedAt ?? 0) - (a.connectedAt ?? 0));
	});

	const since = (ms: number | null): string => {
		if (!ms) return '';
		const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
		const rtf = new Intl.RelativeTimeFormat(locale.value, { numeric: 'auto', style: 'narrow' });
		if (s < 60) return rtf.format(-s, 'second');
		if (s < 3600) return rtf.format(-Math.floor(s / 60), 'minute');
		if (s < 86400) return rtf.format(-Math.floor(s / 3600), 'hour');
		return rtf.format(-Math.floor(s / 86400), 'day');
	};
	const rate = (bytes: number): string => (bytes ? `${formatBytes(bytes)}/s` : '0');

	async function close(c: BrokerConnectionRow): Promise<void> {
		const ok = await confirm({
			title: t('broker.connections.closeTitle', { name: c.client || c.peer }),
			message: t('broker.connections.closeMessage', { n: c.channels }, c.channels),
			confirmLabel: t('broker.connections.close'),
			cancelLabel: t('broker.cancel'),
			destructive: true,
		});
		if (!ok) return;
		try {
			await window.api.connections.broker(props.connection.id, { op: 'closeConnection', vhost: props.vhost, name: c.name, reason: 'Closed from tystie' });
			showToast(t('broker.connections.closed'), 'success', 2500);
			list.value = list.value.filter(x => x.name !== c.name);
			emit('changed');
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		}
	}

	watch(
		() => props.focus,
		name => {
			if (name && open.value !== name) toggle(name);
		},
		{ immediate: true },
	);

	void load();
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<div class="min-h-0 flex-1 overflow-auto">
			<table class="w-full min-w-[64rem] table-fixed text-xs">
				<thead class="sticky top-0 z-10 bg-white text-left text-[11px] text-zinc-500">
					<tr>
						<th class="min-w-48">{{ t('broker.connections.client') }}</th>
						<th class="w-28">{{ t('broker.connections.user') }}</th>
						<th class="w-40">{{ t('broker.connections.peer') }}</th>
						<th class="w-24">{{ t('broker.connections.protocol') }}</th>
						<th class="w-20 text-right">{{ t('broker.connections.channels') }}</th>
						<th class="w-24 text-right">{{ t('broker.connections.recv') }}</th>
						<th class="w-24 text-right">{{ t('broker.connections.send') }}</th>
						<th class="w-24 text-right">{{ t('broker.connections.since') }}</th>
						<th v-if="writable" class="w-10" />
					</tr>
				</thead>
				<tbody>
					<template v-for="c in rows" :key="c.name">
						<tr class="group row cursor-default" :class="{ opened: open === c.name }" :aria-expanded="open === c.name" @click="toggle(c.name)">
							<td>
								<span class="flex min-w-0 items-center gap-2" :title="c.name">
									<ChevronRight class="size-3 shrink-0 text-zinc-400 transition-transform" :class="{ 'rotate-90': open === c.name }" />
									<span class="size-1.5 shrink-0 rounded-full" :class="c.state === 'running' ? 'bg-emerald-500' : c.state === 'blocked' || c.state === 'blocking' ? 'bg-amber-500' : 'bg-zinc-300'" />
									<span class="truncate font-medium" :class="c.client ? 'text-zinc-900' : 'text-zinc-400'">{{ c.client || t('broker.connections.unnamed') }}</span>
									<span v-if="c.state !== 'running'" class="shrink-0 text-amber-700">{{ c.state }}</span>
								</span>
							</td>
							<td class="truncate text-zinc-600">{{ c.user }}</td>
							<td class="truncate font-mono text-[11px] text-zinc-500">
								<span class="inline-flex items-center gap-1"><Lock v-if="c.tls" class="size-3 text-zinc-400" :aria-label="t('broker.connections.tls')" />{{ c.peer }}</span>
							</td>
							<td class="truncate text-zinc-500">{{ c.protocol }}</td>
							<td class="num" :class="{ zero: !c.channels }">{{ formatCount(c.channels) }}</td>
							<td class="num" :class="{ zero: !c.recvRate }">{{ rate(c.recvRate) }}</td>
							<td class="num" :class="{ zero: !c.sendRate }">{{ rate(c.sendRate) }}</td>
							<td class="text-right text-zinc-500" :title="c.connectedAt ? new Date(c.connectedAt).toLocaleString(locale) : undefined">{{ since(c.connectedAt) }}</td>
							<td v-if="writable" class="text-right">
								<button type="button" class="row-button opacity-0 group-hover:opacity-100 focus-visible:opacity-100" :title="t('broker.connections.close')" @click.stop="close(c)"><Unplug class="size-3.5" /></button>
							</td>
						</tr>
						<tr v-if="open === c.name" class="border-b border-zinc-100 bg-zinc-50/60">
							<td :colspan="writable ? 9 : 8" class="px-3 pt-1 pb-3 pl-8">
								<p v-if="channelError" class="py-2 font-mono text-danger" data-selectable>{{ channelError }}</p>
								<p v-else-if="channels && !channels.length" class="py-2 text-zinc-500">{{ t('broker.channels.none') }}</p>
								<table v-else-if="channels" class="w-full table-fixed">
									<thead class="text-left text-[11px] text-zinc-500">
										<tr>
											<th class="sub w-24">{{ t('broker.channels.channel') }}</th>
											<th class="sub w-24 text-right">{{ t('broker.channels.prefetch') }}</th>
											<th class="sub w-24 text-right">{{ t('broker.stats.consumers') }}</th>
											<th class="sub w-28 text-right">{{ t('broker.channels.unacked') }}</th>
											<th class="sub w-28 text-right">{{ t('broker.channels.unconfirmed') }}</th>
											<th class="sub w-24 text-right">{{ t('broker.channels.ackRate') }}</th>
											<th class="sub">{{ t('broker.channels.mode') }}</th>
										</tr>
									</thead>
									<tbody>
										<tr v-for="ch in channels" :key="ch.name" class="h-7">
											<td class="px-2 text-zinc-800 tabular-nums">
												#{{ ch.number }}<span v-if="ch.state !== 'running'" class="ml-2 text-amber-700">{{ ch.state }}</span>
											</td>
											<td class="num px-2" :title="ch.prefetch ? undefined : t('broker.channels.unlimitedHint')">{{ ch.prefetch || t('broker.channels.unlimited') }}</td>
											<td class="num px-2" :class="{ zero: !ch.consumers }">{{ ch.consumers }}</td>
											<td class="num px-2" :class="saturated(ch) ? 'text-amber-700!' : { zero: !ch.unacked }" :title="saturated(ch) ? t('broker.channels.saturated') : undefined">{{ formatCount(ch.unacked) }}</td>
											<td class="num px-2" :class="{ zero: !ch.unconfirmed }">{{ formatCount(ch.unconfirmed) }}</td>
											<td class="num px-2" :class="{ zero: !ch.ackRate }">{{ ch.ackRate ? `${ch.ackRate.toFixed(1)}/s` : '0' }}</td>
											<td class="truncate px-2 text-zinc-500">{{ [ch.confirm ? t('broker.channels.confirm') : '', ch.transactional ? t('broker.channels.tx') : ''].filter(Boolean).join(', ') }}</td>
										</tr>
									</tbody>
								</table>
								<p v-else class="py-2 text-zinc-400">…</p>
								<p v-if="channels?.some(saturated)" class="mt-2 text-amber-700">{{ t('broker.channels.saturatedHint') }}</p>
							</td>
						</tr>
					</template>
					<tr v-if="loaded && !rows.length">
						<td :colspan="writable ? 9 : 8" class="py-10 text-center text-zinc-400">{{ search ? t('broker.dashboard.noMatch') : t('broker.connections.none') }}</td>
					</tr>
				</tbody>
			</table>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	th {
		@apply h-8 border-b border-zinc-200 px-3 font-medium;
	}
	.row {
		@apply h-8 border-b border-zinc-100 hover:bg-zinc-50;
	}
	.row.opened {
		@apply bg-zinc-50;
	}
	.sub {
		@apply h-7 px-2 font-medium;
	}
	.row td {
		@apply px-3;
	}
	.num {
		@apply text-right text-zinc-800 tabular-nums;
	}
	.num.zero {
		@apply text-zinc-300;
	}
	.row-button {
		@apply inline-grid size-6 place-items-center rounded text-zinc-400 hover:bg-danger-soft hover:text-danger;
	}
</style>
