<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Pencil, Trash2, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { BrokerExchangeRow, BrokerPolicy, BrokerQueueRow } from '../../../shared/broker';
	import { useConfirm } from '../../composables/useConfirm';
	import { useSidePanel } from '../../composables/useSidePanel';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import PolicyDialog from './PolicyDialog.vue';
	import { effectOf, settingText, type PolicyObject } from './policyMatch';

	/**
	 * The vhost's policies: what each matches, what it sets, and where it actually applies (only the
	 * highest-priority match counts per queue or exchange, so a policy can be fully overshadowed).
	 * Operator policies, set by admins, are listed read-only below. Reloads with the dashboard (`tick`).
	 */
	const props = defineProps<{ connection: Connection; vhost: string; tick: number; search: string; queues: BrokerQueueRow[]; exchanges: BrokerExchangeRow[]; version: string }>();
	const emit = defineEmits<{ changed: []; open: [kind: 'queue' | 'exchange', name: string] }>();
	/** The picked policy, kept by the dashboard so a queue's panel can jump to its policy. */
	const selected = defineModel<string | null>('selected', { default: null });
	const { t } = useI18n();
	const { confirm } = useConfirm();
	const writable = computed(() => !props.connection.readOnly);

	const policies = ref<BrokerPolicy[]>([]);
	const operator = ref<BrokerPolicy[] | null>(null);
	const loaded = ref<boolean>(false);
	const error = ref<string>('');
	let loading = false;
	async function load(): Promise<void> {
		if (loading) return;
		loading = true;
		const vh = props.vhost;
		try {
			const result = await window.api.connections.broker(props.connection.id, { op: 'policies', vhost: vh });
			if (result.op === 'policies' && vh === props.vhost) {
				policies.value = result.policies;
				operator.value = result.operator;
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
			policies.value = [];
			operator.value = null;
			loaded.value = false;
			selected.value = null;
			void load();
		},
	);
	void load();

	const objects = computed<PolicyObject[]>(() => [...props.queues.map(q => ({ kind: 'queue' as const, name: q.name, type: q.type })), ...props.exchanges.map(x => ({ kind: 'exchange' as const, name: x.name, type: x.type }))]);
	const effect = computed(() => effectOf(policies.value, objects.value));
	const rows = computed(() => {
		const needle = props.search.trim().toLowerCase();
		return [...policies.value].filter(p => !needle || p.name.toLowerCase().includes(needle) || p.pattern.toLowerCase().includes(needle)).sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
	});
	const current = computed(() => policies.value.find(p => p.name === selected.value) ?? null);
	const currentEffect = computed(() => (current.value ? effect.value.get(current.value.name) : undefined));

	/** "3 queues, 1 exchange" for the table. */
	function reach(name: string): string {
		const e = effect.value.get(name);
		if (!e?.applied.length) return '';
		const queues = e.applied.filter(o => o.kind === 'queue').length;
		const exchanges = e.applied.length - queues;
		return [queues ? t('broker.policies.queuesN', { n: queues }, queues) : '', exchanges ? t('broker.policies.exchangesN', { n: exchanges }, exchanges) : ''].filter(Boolean).join(', ');
	}

	// ---- changes ----
	const editing = ref<BrokerPolicy | 'new' | null>(null);
	function create(): void {
		editing.value = 'new';
	}
	defineExpose({ create });
	function saved(name: string): void {
		selected.value = name;
		void load();
		emit('changed');
	}
	async function remove(p: BrokerPolicy): Promise<void> {
		const n = effect.value.get(p.name)?.applied.length ?? 0;
		const ok = await confirm({ title: t('broker.policies.deleteTitle', { name: p.name }), message: t('broker.policies.deleteMessage', { n }, n), confirmLabel: t('broker.policies.delete'), cancelLabel: t('broker.cancel'), destructive: true });
		if (!ok) return;
		try {
			await window.api.connections.broker(props.connection.id, { op: 'deletePolicy', vhost: props.vhost, name: p.name });
			showToast(t('broker.policies.deleted'), 'success', 2500);
			selected.value = null;
			await load();
			emit('changed');
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		}
	}

	const listArea = ref<HTMLElement | null>(null);
	const panelSize = useSidePanel('brokerPolicy', listArea, 400);
</script>

<template>
	<div ref="listArea" class="flex min-h-0 flex-1">
		<div class="flex min-w-0 flex-1 flex-col">
			<p v-if="error" class="shrink-0 border-b border-zinc-200 bg-danger-soft px-4 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
			<div class="min-h-0 flex-1 overflow-auto">
				<table class="w-full min-w-[52rem] table-fixed text-xs">
					<thead class="sticky top-0 z-10 bg-white text-left text-[11px] text-zinc-500">
						<tr>
							<th class="w-40">{{ t('broker.dashboard.name') }}</th>
							<th class="w-32">{{ t('broker.policies.pattern') }}</th>
							<th class="w-28">{{ t('broker.policies.applyTo') }}</th>
							<th class="w-16 text-right">{{ t('broker.policies.priorityShort') }}</th>
							<th>{{ t('broker.policies.settings') }}</th>
							<th class="w-32">{{ t('broker.policies.appliesTo') }}</th>
						</tr>
					</thead>
					<tbody>
						<tr v-for="p in rows" :key="p.name" class="row" :class="{ selected: p.name === selected }" :aria-selected="p.name === selected" @click="selected = p.name">
							<td class="truncate font-medium text-zinc-900">{{ p.name }}</td>
							<td class="truncate font-mono text-[11px] text-zinc-600">{{ p.pattern }}</td>
							<td class="truncate text-zinc-500">{{ t(`broker.policies.targets.${p.applyTo}`) }}</td>
							<td class="text-right text-zinc-800 tabular-nums">{{ p.priority }}</td>
							<td class="truncate font-mono text-[11px] text-zinc-500">{{
								Object.entries(p.definition)
									.map(([k, v]) => settingText(k, v))
									.join(' · ')
							}}</td>
							<td class="truncate">
								<span v-if="reach(p.name)" class="text-zinc-700">{{ reach(p.name) }}</span>
								<span v-else-if="effect.get(p.name)?.shadowed.length" class="text-amber-700" :title="t('broker.policies.shadowedHint')">{{ t('broker.policies.shadowed') }}</span>
								<span v-else class="text-zinc-300">{{ t('broker.policies.nothing') }}</span>
							</td>
						</tr>
						<tr v-if="loaded && !rows.length">
							<td colspan="6" class="py-10 text-center text-zinc-400">{{ search ? t('broker.dashboard.noMatch') : t('broker.policies.none') }}</td>
						</tr>
					</tbody>
				</table>

				<section v-if="operator?.length" class="px-3 pt-6 pb-4">
					<h3 class="mb-1 text-xs font-medium text-zinc-900">{{ t('broker.policies.operator') }}</h3>
					<p class="mb-2 text-xs text-zinc-500">{{ t('broker.policies.operatorHint') }}</p>
					<ul class="text-xs">
						<li v-for="p in operator" :key="p.name" class="flex h-8 items-center gap-3 border-b border-zinc-100">
							<span class="w-44 shrink-0 truncate font-medium text-zinc-800">{{ p.name }}</span>
							<span class="w-36 shrink-0 truncate font-mono text-[11px] text-zinc-600">{{ p.pattern }}</span>
							<span class="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-500">{{
								Object.entries(p.definition)
									.map(([k, v]) => settingText(k, v))
									.join(' · ')
							}}</span>
						</li>
					</ul>
				</section>
			</div>
		</div>

		<aside v-if="current" class="relative flex max-w-[60%] shrink-0 flex-col border-l border-zinc-200" :style="{ width: `${panelSize.width.value}px` }">
			<div class="panel-edge" role="separator" aria-orientation="vertical" @pointerdown.prevent="panelSize.startResize" @dblclick="panelSize.reset" />
			<header class="flex shrink-0 items-start gap-2 border-b border-zinc-200 px-4 py-3">
				<div class="min-w-0 flex-1">
					<h2 class="truncate text-[13px] font-semibold text-zinc-900">{{ current.name }}</h2>
					<p class="mt-1 flex flex-wrap gap-x-3 font-mono text-[11px] text-zinc-500">
						<span class="text-zinc-700">{{ current.pattern }}</span><span>{{ t(`broker.policies.targets.${current.applyTo}`) }}</span
						><span>{{ t('broker.policies.priorityN', { n: current.priority }) }}</span>
					</p>
				</div>
				<template v-if="writable">
					<button type="button" class="icon-button" :title="t('broker.policies.edit')" @click="editing = current"><Pencil class="size-3.5" /></button>
					<button type="button" class="icon-button hover:bg-danger-soft! hover:text-danger!" :title="t('broker.policies.delete')" @click="remove(current)"><Trash2 class="size-3.5" /></button>
				</template>
				<button type="button" class="icon-button" :title="t('broker.dashboard.close')" @click="selected = null"><X class="size-3.5" /></button>
			</header>
			<div class="min-h-0 flex-1 overflow-y-auto">
				<div class="flex flex-col gap-6 px-4 py-4 text-xs">
					<section>
						<h3 class="section-title">{{ t('broker.policies.settings') }}</h3>
						<dl class="facts" data-selectable>
							<template v-for="(v, k) in current.definition" :key="k">
								<dt>{{ k }}</dt>
								<dd>{{ typeof v === 'string' ? v : JSON.stringify(v) }}</dd>
							</template>
						</dl>
					</section>
					<section>
						<h3 class="section-title">{{ t('broker.policies.appliesTo') }}</h3>
						<p v-if="!currentEffect?.applied.length" class="text-zinc-500">{{ t('broker.policies.appliesNone') }}</p>
						<ul v-else>
							<li v-for="o in currentEffect.applied" :key="o.kind + o.name" class="list-row">
								<button type="button" class="link min-w-0 flex-1 truncate text-left" @click="emit('open', o.kind, o.name)">{{ o.name }}</button>
								<span class="shrink-0 text-zinc-400">{{ o.kind === 'queue' ? o.type : t('broker.exchange') }}</span>
							</li>
						</ul>
					</section>
					<section v-if="currentEffect?.shadowed.length">
						<h3 class="section-title">{{ t('broker.policies.shadowedBy') }}</h3>
						<p class="mb-2 text-zinc-500">{{ t('broker.policies.shadowedHint') }}</p>
						<ul>
							<li v-for="s in currentEffect.shadowed" :key="s.object.kind + s.object.name" class="list-row">
								<span class="min-w-0 flex-1 truncate text-zinc-800">{{ s.object.name }}</span>
								<button type="button" class="link shrink-0" @click="selected = s.by">{{ s.by }}</button>
							</li>
						</ul>
					</section>
				</div>
			</div>
		</aside>

		<PolicyDialog
			v-if="editing"
			:connection="connection"
			:vhost="vhost"
			:policy="editing === 'new' ? null : editing"
			:objects="objects"
			:exchanges="exchanges.map(x => x.name)"
			:version="version"
			:taken="policies.map(p => p.name)"
			@close="editing = null"
			@saved="saved"
		/>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	th {
		@apply h-8 border-b border-zinc-200 px-3 font-medium;
	}
	.row {
		@apply h-8 cursor-default border-b border-zinc-100 hover:bg-zinc-50;
	}
	.row.selected {
		@apply bg-zinc-100 hover:bg-zinc-100;
	}
	.row td {
		@apply px-3;
	}
	.panel-edge {
		@apply absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-zinc-300/50 active:bg-zinc-400/50;
	}
	.icon-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900;
	}
	.section-title {
		@apply mb-2 text-xs font-medium text-zinc-900;
	}
	.list-row {
		@apply flex h-8 items-center gap-3 border-b border-zinc-100 last:border-b-0;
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
