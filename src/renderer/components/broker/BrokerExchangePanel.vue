<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowRight, Loader2, Plus, Trash2, TriangleAlert, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { BrokerExchange, BrokerExchangeRow, BrokerQueueRow } from '../../../shared/broker';
	import { useConfirm } from '../../composables/useConfirm';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiSelect from '../ui/UiSelect.vue';
	import RateChart from './RateChart.vue';

	/**
	 * The exchange picked in the dashboard: where it routes to (bindings, added and removed here), what
	 * routes into it, its throughput and how it is set up. Bound queues and exchanges open on click.
	 */
	const props = defineProps<{ connection: Connection; vhost: string; name: string; tick: number; queues: BrokerQueueRow[]; exchanges: BrokerExchangeRow[] }>();
	const emit = defineEmits<{ changed: []; deleted: []; close: []; open: [kind: 'queue' | 'exchange', name: string] }>();
	const { t } = useI18n();
	const { confirm } = useConfirm();
	const writable = computed(() => !props.connection.readOnly);

	const exchange = ref<BrokerExchange | null>(null);
	const error = ref<string>('');
	let loading = false;
	async function load(): Promise<void> {
		if (loading) return;
		loading = true;
		const name = props.name;
		try {
			const result = await window.api.connections.broker(props.connection.id, { op: 'exchange', vhost: props.vhost, name });
			if (result.op === 'exchange' && name === props.name) exchange.value = result.exchange;
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading = false;
		}
	}
	watch(() => props.tick, load);
	watch(
		() => [props.connection.id, props.vhost, props.name],
		() => {
			exchange.value = null;
			binding.value = null;
			void load();
		},
	);

	const keyless = computed(() => exchange.value?.type === 'fanout' || exchange.value?.type === 'headers');
	const facts = computed(() => {
		const x = exchange.value;
		if (!x) return [];
		const yes = (v: boolean): string => t(v ? 'broker.yes' : 'broker.no');
		return [
			[t('broker.facts.type'), x.type],
			[t('broker.facts.durable'), yes(x.durable)],
			[t('broker.facts.autoDelete'), yes(x.autoDelete)],
			[t('broker.facts.internal'), yes(x.internal)],
			...Object.entries(x.arguments).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
		];
	});

	async function act(run: () => Promise<unknown>, done: string): Promise<boolean> {
		try {
			await run();
			showToast(done, 'success', 2500);
			return true;
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
			return false;
		}
	}
	async function removeExchange(): Promise<void> {
		const ok = await confirm({ title: t('broker.deleteExchange.title', { name: props.name }), message: t('broker.deleteExchange.message'), confirmLabel: t('broker.deleteExchange.confirm'), cancelLabel: t('broker.cancel'), destructive: true });
		if (!ok) return;
		if (await act(() => window.api.connections.broker(props.connection.id, { op: 'deleteExchange', vhost: props.vhost, name: props.name }), t('broker.deleteExchange.done'))) emit('deleted');
	}

	// ---- bindings: to queues and to other exchanges ----
	const targets = computed(() => [
		...props.queues.map(q => ({ value: `queue:${q.name}`, label: q.name })),
		...props.exchanges.filter(x => x.name !== props.name).map(x => ({ value: `exchange:${x.name}`, label: `${x.name} (${t('broker.exchange')})` })),
	]);
	const binding = ref<{ target: string; key: string } | null>(null);
	async function addBinding(): Promise<void> {
		const b = binding.value;
		if (!b?.target) return;
		const cut = b.target.indexOf(':');
		const destinationType = b.target.slice(0, cut) === 'exchange' ? 'exchange' : 'queue';
		const destination = b.target.slice(cut + 1);
		if (await act(() => window.api.connections.broker(props.connection.id, { op: 'bind', vhost: props.vhost, source: props.name, destination, destinationType, routingKey: b.key }), t('broker.bindings.added'))) {
			binding.value = null;
			await load();
			emit('changed');
		}
	}
	async function removeBinding(destination: string, destinationType: 'queue' | 'exchange', propertiesKey: string): Promise<void> {
		if (await act(() => window.api.connections.broker(props.connection.id, { op: 'unbind', vhost: props.vhost, source: props.name, destination, destinationType, propertiesKey }), t('broker.bindings.removed'))) {
			await load();
			emit('changed');
		}
	}

	void load();
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<header class="flex shrink-0 items-start gap-2 border-b border-zinc-200 px-4 py-3">
			<div class="min-w-0 flex-1">
				<h2 class="truncate text-[13px] font-semibold text-zinc-900" :title="name">{{ name }}</h2>
				<p v-if="exchange" class="mt-1 flex flex-wrap items-center gap-x-3 font-mono text-[11px] text-zinc-500 tabular-nums">
					<span class="text-zinc-700">{{ exchange.type }}</span>
					<span>{{ t('broker.dashboard.bindingsN', { n: exchange.bindings.length }, exchange.bindings.length) }}</span>
				</p>
			</div>
			<button v-if="writable && exchange" type="button" class="icon-button hover:bg-danger-soft! hover:text-danger!" :title="t('broker.deleteExchange.button')" @click="removeExchange"><Trash2 class="size-3.5" /></button>
			<button type="button" class="icon-button" :title="t('broker.dashboard.close')" @click="emit('close')"><X class="size-3.5" /></button>
		</header>

		<p v-if="error && !exchange" class="m-4 rounded-md bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<div v-else-if="!exchange" class="grid flex-1 place-items-center text-zinc-400"><Loader2 class="size-4 animate-spin" /></div>

		<div v-else class="min-h-0 flex-1 overflow-y-auto">
			<div class="flex flex-col gap-6 px-4 py-4">
				<p v-if="!exchange.bindings.length" class="flex gap-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800"><TriangleAlert class="mt-px size-3.5 shrink-0" />{{ t('broker.bindings.noneOut') }}</p>

				<!-- Where it routes to -->
				<section>
					<div class="mb-1 flex items-center">
						<h3 class="section-title mr-auto mb-0!">{{ t('broker.bindings.routesTo') }}</h3>
						<button v-if="writable && !binding" type="button" class="quiet-button" :disabled="!targets.length" @click="binding = { target: targets[0]?.value ?? '', key: '' }"
							><Plus class="size-3.5" />{{ t('broker.bindings.add') }}</button
						>
					</div>
					<ul class="text-xs">
						<li v-for="b in exchange.bindings" :key="b.destinationType + b.destination + b.propertiesKey" class="list-row">
							<span v-if="!keyless" class="max-w-[45%] shrink-0 truncate font-mono text-zinc-500">{{ b.routingKey || '—' }}</span>
							<ArrowRight v-if="!keyless" class="size-3 shrink-0 text-zinc-300" />
							<button type="button" class="link min-w-0 flex-1 truncate text-left" @click="emit('open', b.destinationType, b.destination)">
								{{ b.destination }}<span v-if="b.destinationType === 'exchange'" class="ml-1.5 text-zinc-400">{{ t('broker.exchange') }}</span>
							</button>
							<button v-if="writable" type="button" class="row-button" :title="t('broker.bindings.remove')" @click="removeBinding(b.destination, b.destinationType, b.propertiesKey)"><X class="size-3.5" /></button>
						</li>
					</ul>
					<form v-if="binding" class="mt-2 flex flex-col gap-2" @submit.prevent="addBinding">
						<UiSelect v-model="binding.target" variant="field" searchable :options="targets" :label="t('broker.bindings.to')" />
						<div class="flex gap-2">
							<input
								v-if="!keyless"
								v-model="binding.key"
								class="field-input h-8 font-mono text-xs"
								spellcheck="false"
								:placeholder="exchange.type === 'topic' ? 'order.*' : t('broker.routingKey')"
								autofocus
								@keydown.esc="binding = null"
							/>
							<button type="submit" class="action h-8!">{{ t('broker.bindings.save') }}</button>
						</div>
					</form>
				</section>

				<!-- What routes into it -->
				<section v-if="exchange.incoming.length">
					<h3 class="section-title">{{ t('broker.bindings.routesFrom') }}</h3>
					<ul class="text-xs">
						<li v-for="b in exchange.incoming" :key="b.source + b.propertiesKey" class="list-row">
							<button type="button" class="link min-w-0 flex-1 truncate text-left" @click="emit('open', 'exchange', b.source)">{{ b.source }}</button>
							<span class="max-w-[50%] truncate font-mono text-zinc-500">{{ b.routingKey || '—' }}</span>
						</li>
					</ul>
				</section>

				<section>
					<h3 class="section-title">{{ t('broker.chart.title') }}</h3>
					<RateChart
						compact
						:series="[
							{ label: t('broker.chart.in'), rate: exchange.rates.in, tone: 'lead' },
							{ label: t('broker.chart.routed'), rate: exchange.rates.out, tone: 'quiet' },
						]"
					/>
				</section>

				<section>
					<h3 class="section-title">{{ t('broker.facts.title') }}</h3>
					<dl class="facts text-xs" data-selectable>
						<template v-for="[label, value] in facts" :key="label">
							<dt>{{ label }}</dt>
							<dd :title="value">{{ value }}</dd>
						</template>
					</dl>
				</section>
			</div>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.icon-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:pointer-events-none disabled:opacity-40;
	}
	.action {
		@apply inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium whitespace-nowrap text-zinc-700 transition-colors hover:border-zinc-300 hover:text-zinc-900 disabled:opacity-40;
	}
	.quiet-button {
		@apply inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-40;
	}
	.section-title {
		@apply mb-2 text-xs font-medium text-zinc-900;
	}
	.hint {
		@apply text-xs text-zinc-500;
	}
	.message-row {
		@apply flex h-8 w-full items-center gap-2 px-3 text-left text-xs transition-colors hover:bg-zinc-50;
	}
	.list-row {
		@apply flex h-8 items-center gap-3 border-b border-zinc-100 last:border-b-0;
	}
	.row-button {
		@apply grid size-6 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800;
	}
	.link {
		@apply text-zinc-800 underline decoration-zinc-300 underline-offset-2 hover:decoration-zinc-600;
	}
	.facts {
		@apply grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-4 gap-y-1.5;
	}
	.facts dt {
		@apply truncate text-zinc-500;
	}
	.facts dd {
		@apply min-w-0 truncate font-mono text-zinc-800;
	}
</style>
