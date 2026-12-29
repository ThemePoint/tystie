<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { RotateCw, Trash2 } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { BrokerFederationLink, BrokerShovelRow, BrokerUpstream, BrokerQueueRow, BrokerExchangeRow, ShovelEnd } from '../../../shared/broker';
	import { useConfirm } from '../../composables/useConfirm';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import CreateShovelDialog from './CreateShovelDialog.vue';

	/**
	 * What carries messages between queues or servers: shovels (with their state and why one stopped)
	 * and, read-only, federation links and upstreams. A stuck shovel is a silent backlog, so the
	 * state comes first. Each part is hidden with a hint when its plugin is not enabled.
	 */
	const props = defineProps<{ connection: Connection; vhost: string; tick: number; search: string; queues: BrokerQueueRow[]; exchanges: BrokerExchangeRow[] }>();
	const emit = defineEmits<{ changed: []; open: [kind: 'queue' | 'exchange', name: string] }>();
	const { t } = useI18n();
	const { confirm } = useConfirm();
	const writable = computed(() => !props.connection.readOnly);

	const shovels = ref<BrokerShovelRow[] | null>(null);
	const federation = ref<{ links: BrokerFederationLink[]; upstreams: BrokerUpstream[] } | null>(null);
	const loaded = ref<boolean>(false);
	const error = ref<string>('');
	let loading = false;
	async function load(): Promise<void> {
		if (loading) return;
		loading = true;
		const vh = props.vhost;
		try {
			const result = await window.api.connections.broker(props.connection.id, { op: 'shovels', vhost: vh });
			if (result.op === 'shovels' && vh === props.vhost) {
				shovels.value = result.shovels;
				federation.value = result.federation;
				loaded.value = true;
			}
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading = false;
		}
	}
	watch(() => props.tick, load);
	watch(
		() => [props.connection.id, props.vhost],
		() => {
			shovels.value = null;
			federation.value = null;
			loaded.value = false;
			void load();
		},
	);
	void load();

	const needle = computed(() => props.search.trim().toLowerCase());
	const hit = (...values: string[]): boolean => !needle.value || values.some(v => v.toLowerCase().includes(needle.value));
	const rows = computed(() => (shovels.value ?? []).filter(s => hit(s.name, s.source?.name ?? '', s.destination?.name ?? '')).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)));
	/** Stopped ones first: they are why one looks here. */
	const rank = (s: BrokerShovelRow): number => (s.state === 'terminated' ? 0 : s.state === 'running' ? 2 : 1);
	const links = computed(() => (federation.value?.links ?? []).filter(l => hit(l.upstream, l.local, l.remote)));
	const linkCount = (upstream: string): number => (federation.value?.links ?? []).filter(l => l.upstream === upstream).length;

	const dot = (state: string): string => (state === 'running' ? 'bg-emerald-500' : state === 'terminated' || state === 'error' ? 'bg-red-500' : 'bg-amber-500');
	const stateText = (state: string): string => (state ? t(`broker.shovels.states.${state}`, state) : t('broker.shovels.states.unknown'));
	/** A local end can be opened; a remote one is only described. */
	const local = (e: ShovelEnd | null, kind: 'queue' | 'exchange'): boolean => !!e && !e.uri && e.kind === kind && (kind === 'queue' ? props.queues.some(q => q.name === e.name) : props.exchanges.some(x => x.name === e.name));
	const afterText = (s: BrokerShovelRow): string => (s.deleteAfter === 'never' ? t('broker.shovels.keeps') : s.deleteAfter === 'queue-length' ? t('broker.shovels.once') : t('broker.shovels.afterN', { n: s.deleteAfter }));

	async function restart(s: BrokerShovelRow): Promise<void> {
		try {
			await window.api.connections.broker(props.connection.id, { op: 'restartShovel', vhost: props.vhost, name: s.name });
			showToast(t('broker.shovels.restarted'), 'success', 2500);
			await load();
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		}
	}
	async function remove(s: BrokerShovelRow): Promise<void> {
		const ok = await confirm({ title: t('broker.shovels.deleteTitle', { name: s.name }), message: t('broker.shovels.deleteMessage'), confirmLabel: t('broker.shovels.delete'), cancelLabel: t('broker.cancel'), destructive: true });
		if (!ok) return;
		try {
			await window.api.connections.broker(props.connection.id, { op: 'deleteShovel', vhost: props.vhost, name: s.name });
			showToast(t('broker.shovels.deleted'), 'success', 2500);
			await load();
			emit('changed');
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		}
	}

	const creating = ref<boolean>(false);
	defineExpose({ create: () => (creating.value = true) });
	function created(): void {
		creating.value = false;
		void load();
		emit('changed');
	}
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<div class="min-h-0 flex-1 overflow-auto">
			<table v-if="shovels" class="w-full min-w-[52rem] table-fixed text-xs">
				<thead class="sticky top-0 z-10 bg-white text-left text-[11px] text-zinc-500">
					<tr>
						<th class="w-48">{{ t('broker.dashboard.name') }}</th>
						<th class="w-28">{{ t('broker.shovels.state') }}</th>
						<th>{{ t('broker.shovels.from') }}</th>
						<th>{{ t('broker.shovels.to') }}</th>
						<th class="w-36">{{ t('broker.shovels.after') }}</th>
						<th v-if="writable" class="w-18" />
					</tr>
				</thead>
				<tbody>
					<template v-for="s in rows" :key="s.name">
						<tr class="group row">
							<td class="truncate">
								<span class="font-medium text-zinc-900">{{ s.name }}</span>
								<span v-if="s.kind === 'static'" class="ml-2 text-zinc-400" :title="t('broker.shovels.staticHint')">{{ t('broker.shovels.static') }}</span>
							</td>
							<td>
								<span class="flex items-center gap-2"><span class="size-1.5 shrink-0 rounded-full" :class="dot(s.state)" />{{ stateText(s.state) }}</span>
							</td>
							<td
								v-for="[e, side] in [
									[s.source, 'src'],
									[s.destination, 'dest'],
								] as const"
								:key="side"
								class="truncate"
							>
								<template v-if="e">
									<span v-if="e.uri" class="mr-1.5 font-mono text-[11px] text-zinc-400" :title="e.uri">{{ e.uri }}</span>
									<span class="text-zinc-400">{{ e.kind === 'queue' ? t('broker.queue') : t('broker.exchange') }}</span>
									<button v-if="local(e, e.kind)" type="button" class="link ml-1.5" @click="emit('open', e.kind, e.name)">{{ e.name }}</button>
									<span v-else class="ml-1.5 text-zinc-800">{{ e.name || t('broker.defaultExchange') }}</span>
									<span v-if="e.key" class="ml-1.5 font-mono text-[11px] text-zinc-500">{{ e.key }}</span>
								</template>
							</td>
							<td class="truncate text-zinc-500">{{ afterText(s) }}</td>
							<td v-if="writable" class="text-right">
								<span v-if="s.kind === 'dynamic'" class="inline-flex opacity-0 group-hover:opacity-100 focus-within:opacity-100">
									<button type="button" class="row-button" :title="t('broker.shovels.restart')" @click="restart(s)"><RotateCw class="size-3.5" /></button>
									<button type="button" class="row-button hover:bg-danger-soft! hover:text-danger!" :title="t('broker.shovels.delete')" @click="remove(s)"><Trash2 class="size-3.5" /></button>
								</span>
							</td>
						</tr>
						<tr v-if="s.reason" class="border-b border-zinc-100">
							<td :colspan="writable ? 6 : 5" class="px-3 pt-0 pb-2 pl-6 font-mono text-[11px] text-danger" data-selectable>{{ s.reason }}</td>
						</tr>
					</template>
					<tr v-if="loaded && !rows.length">
						<td :colspan="writable ? 6 : 5" class="py-10 text-center text-zinc-400">{{ search ? t('broker.dashboard.noMatch') : t('broker.shovels.none') }}</td>
					</tr>
				</tbody>
			</table>
			<p v-else-if="loaded" class="px-4 py-6 text-xs text-zinc-500"> {{ t('broker.shovels.noPlugin') }} <code class="font-mono text-zinc-700" data-selectable>rabbitmq-plugins enable rabbitmq_shovel rabbitmq_shovel_management</code> </p>

			<section v-if="federation" class="px-3 pt-8 pb-4 text-xs">
				<h3 class="mb-1 font-medium text-zinc-900">{{ t('broker.federation.title') }}</h3>
				<p class="mb-3 text-zinc-500">{{ t('broker.federation.hint') }}</p>
				<table v-if="links.length" class="mb-6 w-full min-w-[46rem] table-fixed">
					<thead class="text-left text-[11px] text-zinc-500">
						<tr>
							<th class="w-40">{{ t('broker.federation.upstream') }}</th>
							<th>{{ t('broker.federation.local') }}</th>
							<th>{{ t('broker.federation.remote') }}</th>
							<th class="w-28">{{ t('broker.shovels.state') }}</th>
						</tr>
					</thead>
					<tbody>
						<template v-for="l in links" :key="l.upstream + l.kind + l.local">
							<tr class="row">
								<td class="truncate font-medium text-zinc-900">{{ l.upstream }}</td>
								<td class="truncate">
									<span class="text-zinc-400">{{ l.kind === 'queue' ? t('broker.queue') : t('broker.exchange') }}</span>
									<button v-if="local({ uri: '', kind: l.kind, name: l.local, key: '' }, l.kind)" type="button" class="link ml-1.5" @click="emit('open', l.kind, l.local)">{{ l.local }}</button>
									<span v-else class="ml-1.5 text-zinc-800">{{ l.local }}</span>
								</td>
								<td class="truncate">
									<span class="text-zinc-800">{{ l.remote }}</span><span class="ml-1.5 font-mono text-[11px] text-zinc-400">{{ l.uri }}</span>
								</td>
								<td>
									<span class="flex items-center gap-2"><span class="size-1.5 shrink-0 rounded-full" :class="dot(l.status)" />{{ stateText(l.status) }}</span>
								</td>
							</tr>
							<tr v-if="l.error" class="border-b border-zinc-100">
								<td colspan="4" class="px-3 pt-0 pb-2 pl-6 font-mono text-[11px] text-danger" data-selectable>{{ l.error }}</td>
							</tr>
						</template>
					</tbody>
				</table>
				<p v-else class="mb-6 text-zinc-400">{{ t('broker.federation.noLinks') }}</p>
				<h4 class="mb-1 font-medium text-zinc-900">{{ t('broker.federation.upstreams') }}</h4>
				<ul v-if="federation.upstreams.length">
					<li v-for="u in federation.upstreams" :key="u.name" class="flex h-8 items-center gap-3 border-b border-zinc-100">
						<span class="w-40 shrink-0 truncate font-medium text-zinc-800">{{ u.name }}</span>
						<span class="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-500" data-selectable>{{ u.uri }}</span>
						<span class="shrink-0 text-zinc-400">{{ t('broker.federation.linksN', { n: linkCount(u.name) }, linkCount(u.name)) }}</span>
					</li>
				</ul>
				<p v-else class="text-zinc-400">{{ t('broker.federation.noUpstreams') }}</p>
			</section>
		</div>

		<CreateShovelDialog v-if="creating" :connection="connection" :vhost="vhost" :queues="queues" :exchanges="exchanges" :taken="(shovels ?? []).map(s => s.name)" @close="creating = false" @created="created" />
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
	.row td {
		@apply px-3;
	}
	.link {
		@apply text-zinc-800 underline decoration-zinc-300 underline-offset-2 hover:decoration-zinc-600;
	}
	.row-button {
		@apply inline-grid size-6 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900;
	}
</style>
