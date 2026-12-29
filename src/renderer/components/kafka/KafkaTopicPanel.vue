<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Loader2, Send, Trash2, TriangleAlert, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { KafkaTopicDetail } from '../../../shared/kafka';
	import { formatBytes, formatCount } from '../../format';
	import { useConfirm } from '../../composables/useConfirm';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import KafkaMessageBrowser from './KafkaMessageBrowser.vue';
	import KafkaProduceDialog from './KafkaProduceDialog.vue';
	import { formatDuration, lagTone } from './kafkaFormat';

	/**
	 * The topic picked in the dashboard: its messages (read without a consumer group), the groups that
	 * read it and how far behind they are, its partitions and its settings. Reloads with the dashboard (`tick`).
	 */
	const props = defineProps<{ connection: Connection; name: string; tick: number }>();
	const emit = defineEmits<{ changed: []; deleted: []; close: []; group: [id: string] }>();
	const { t } = useI18n();
	const { confirm } = useConfirm();
	const writable = computed(() => !props.connection.readOnly);

	const topic = ref<KafkaTopicDetail | null>(null);
	const error = ref<string>('');
	let loading = false;
	async function load(): Promise<void> {
		if (loading) return;
		loading = true;
		const name = props.name;
		try {
			const result = await window.api.connections.kafka(props.connection.id, { op: 'topic', name });
			if (result.op === 'topic' && name === props.name) topic.value = result.topic;
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading = false;
		}
	}
	watch(() => props.tick, load);
	watch(
		() => [props.connection.id, props.name],
		() => {
			topic.value = null;
			void load();
		},
	);

	const messages = computed(() => topic.value?.partitions.reduce((n, p) => n + p.messages, 0) ?? 0);
	const bytes = computed(() => (topic.value && topic.value.partitions.every(p => p.bytes !== null) ? topic.value.partitions.reduce((n, p) => n + (p.bytes ?? 0), 0) : null));
	const underReplicated = computed(() => topic.value?.partitions.filter(p => p.isr.length < p.replicas.length).length ?? 0);
	const offline = computed(() => topic.value?.partitions.filter(p => p.leader < 0).length ?? 0);

	// ---- settings: the ones set on the topic first; the defaults on request ----
	const showDefaults = ref<boolean>(false);
	const DURATIONS = new Set(['retention.ms', 'segment.ms', 'delete.retention.ms', 'min.compaction.lag.ms', 'max.compaction.lag.ms', 'file.delete.delay.ms', 'local.retention.ms', 'message.timestamp.difference.max.ms']);
	const BYTES = new Set(['retention.bytes', 'segment.bytes', 'max.message.bytes', 'local.retention.bytes', 'segment.index.bytes']);
	function readable(name: string, value: string | null): string {
		if (value === null) return '••••';
		const n = Number(value);
		if (DURATIONS.has(name) && Number.isFinite(n)) return n < 0 ? t('kafka.forever') : `${formatDuration(n)}`;
		if (BYTES.has(name) && Number.isFinite(n)) return n < 0 ? t('kafka.unlimited') : formatBytes(n);
		return value;
	}
	const configs = computed(() => (topic.value?.configs ?? []).filter(c => showDefaults.value || !c.isDefault));
	const defaultCount = computed(() => topic.value?.configs?.filter(c => c.isDefault).length ?? 0);

	// ---- changes ----
	const producing = ref<boolean>(false);
	const browser = ref<InstanceType<typeof KafkaMessageBrowser> | null>(null);
	function produced(): void {
		void load();
		emit('changed');
		browser.value?.reload();
	}
	async function removeTopic(): Promise<void> {
		const readers = topic.value?.groups.length ?? 0;
		const ok = await confirm({
			title: t('kafka.deleteTopic.title', { name: props.name }),
			message: [t('kafka.deleteTopic.message', { n: formatCount(messages.value) }, messages.value), readers ? t('kafka.deleteTopic.readers', { n: readers }, readers) : ''].filter(Boolean).join(' '),
			confirmLabel: t('kafka.deleteTopic.confirm'),
			cancelLabel: t('kafka.cancel'),
			destructive: true,
		});
		if (!ok) return;
		try {
			await window.api.connections.kafka(props.connection.id, { op: 'deleteTopic', name: props.name });
			showToast(t('kafka.deleteTopic.done', { name: props.name }), 'success', 2500);
			emit('deleted');
		} catch (err) {
			showToast(cleanError(err), 'error', 6000);
		}
	}

	void load();
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<header class="flex shrink-0 items-start gap-2 border-b border-zinc-200 px-4 py-3">
			<div class="min-w-0 flex-1">
				<h2 class="truncate text-[13px] font-semibold text-zinc-900" :title="name">{{ name }}</h2>
				<p v-if="topic" class="mt-1 flex flex-wrap items-center gap-x-3 font-mono text-[11px] text-zinc-500 tabular-nums">
					<span>{{ t('kafka.panel.partitionsN', { n: topic.partitions.length }, topic.partitions.length) }}</span>
					<span>{{ t('kafka.panel.messagesN', { n: formatCount(messages) }) }}</span>
					<span v-if="bytes !== null">{{ formatBytes(bytes) }}</span>
					<span>{{ t('kafka.panel.groupsN', { n: topic.groups.length }, topic.groups.length) }}</span>
				</p>
			</div>
			<template v-if="writable && topic">
				<button type="button" class="icon-button" :title="t('kafka.produce.open')" @click="producing = true"><Send class="size-3.5" /></button>
				<button v-if="!topic.internal" type="button" class="icon-button hover:bg-danger-soft! hover:text-danger!" :title="t('kafka.deleteTopic.button')" @click="removeTopic"><Trash2 class="size-3.5" /></button>
			</template>
			<button type="button" class="icon-button" :title="t('kafka.close')" @click="emit('close')"><X class="size-3.5" /></button>
		</header>

		<p v-if="error && !topic" class="m-4 rounded-md bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<div v-else-if="!topic" class="grid flex-1 place-items-center text-zinc-400"><Loader2 class="size-4 animate-spin" /></div>

		<div v-else class="min-h-0 flex-1 overflow-y-auto">
			<div class="flex flex-col gap-6 px-4 py-4">
				<p v-if="offline || underReplicated" class="flex gap-2 rounded-md px-3 py-2 text-xs" :class="offline ? 'bg-danger-soft text-danger' : 'bg-amber-50 text-amber-800'">
					<TriangleAlert class="mt-px size-3.5 shrink-0" />{{ offline ? t('kafka.panel.offline', { n: offline }, offline) : t('kafka.panel.underReplicated', { n: underReplicated }, underReplicated) }}
				</p>
				<p v-if="topic.internal" class="hint">{{ t('kafka.panel.internal') }}</p>

				<KafkaMessageBrowser ref="browser" :connection="connection" :topic="name" :partitions="topic.partitions" />

				<!-- Who reads it, and how far behind -->
				<section>
					<h3 class="section-title">{{ t('kafka.panel.groups') }}</h3>
					<p v-if="!topic.groups.length" class="hint">{{ t('kafka.panel.noGroups') }}</p>
					<ul v-else class="text-xs">
						<li v-for="g in topic.groups" :key="g.id">
							<button type="button" class="list-row w-full text-left hover:bg-zinc-50" @click="emit('group', g.id)">
								<span class="size-1.5 shrink-0 rounded-full" :class="lagTone(g.lag)" />
								<span class="min-w-0 flex-1 truncate font-medium text-zinc-800">{{ g.id }}</span>
								<span class="shrink-0 text-zinc-500">{{ g.state }}</span>
								<span class="w-24 shrink-0 text-right font-semibold tabular-nums" :class="g.lag ? 'text-amber-800' : 'text-zinc-400'">{{ g.lag === null ? '—' : t('kafka.lagN', { n: formatCount(g.lag) }) }}</span>
							</button>
							<p class="-mt-1 mb-1 flex flex-wrap gap-x-3 pl-4 font-mono text-[11px] text-zinc-400 tabular-nums">
								<span v-for="o in g.offsets" :key="o.partition" :class="{ 'text-amber-700': o.lag }">P{{ o.partition }} {{ o.lag === null ? '—' : formatCount(o.lag) }}</span>
							</p>
						</li>
					</ul>
				</section>

				<section>
					<h3 class="section-title">{{ t('kafka.panel.partitions') }}</h3>
					<div class="overflow-x-auto rounded-lg border border-zinc-200">
						<table class="w-full text-xs tabular-nums">
							<thead class="text-[11px] text-zinc-500">
								<tr>
									<th class="text-left">#</th>
									<th class="text-left">{{ t('kafka.columns.leader') }}</th>
									<th class="text-left">{{ t('kafka.columns.isr') }}</th>
									<th class="text-right">{{ t('kafka.columns.start') }}</th>
									<th class="text-right">{{ t('kafka.columns.end') }}</th>
									<th class="text-right">{{ t('kafka.columns.messages') }}</th>
									<th v-if="bytes !== null" class="text-right">{{ t('kafka.columns.size') }}</th>
								</tr>
							</thead>
							<tbody>
								<tr v-for="p in topic.partitions" :key="p.partition" class="border-t border-zinc-100">
									<td class="font-medium text-zinc-800">{{ p.partition }}</td>
									<td :class="p.leader < 0 ? 'text-rose-600' : 'text-zinc-700'">{{ p.leader < 0 ? t('kafka.panel.noLeader') : p.leader }}</td>
									<td :class="p.isr.length < p.replicas.length ? 'text-amber-700' : 'text-zinc-500'" :title="t('kafka.panel.replicasOf', { replicas: p.replicas.join(', ') })">{{ p.isr.join(', ') }} / {{ p.replicas.length }}</td>
									<td class="text-right text-zinc-500">{{ formatCount(Number(p.low)) }}</td>
									<td class="text-right text-zinc-800">{{ formatCount(Number(p.high)) }}</td>
									<td class="text-right" :class="p.messages ? 'text-zinc-800' : 'text-zinc-300'">{{ formatCount(p.messages) }}</td>
									<td v-if="bytes !== null" class="text-right text-zinc-500">{{ formatBytes(p.bytes ?? 0) }}</td>
								</tr>
							</tbody>
						</table>
					</div>
				</section>

				<section>
					<div class="mb-2 flex items-center">
						<h3 class="section-title mr-auto mb-0!">{{ t('kafka.panel.config') }}</h3>
						<button v-if="defaultCount" type="button" class="quiet-button" @click="showDefaults = !showDefaults">{{ t(showDefaults ? 'kafka.panel.hideDefaults' : 'kafka.panel.showDefaults', { n: defaultCount }) }}</button>
					</div>
					<p v-if="topic.configs === null" class="hint">{{ t('kafka.panel.noConfig') }}</p>
					<p v-else-if="!configs.length" class="hint">{{ t('kafka.panel.allDefault') }}</p>
					<dl v-else class="facts text-xs" data-selectable>
						<template v-for="c in configs" :key="c.name">
							<dt :title="c.name" :class="{ 'text-zinc-400!': c.isDefault }">{{ c.name }}</dt>
							<dd :title="c.value ?? ''" :class="{ 'text-zinc-500!': c.isDefault }">{{ readable(c.name, c.value) }}</dd>
						</template>
					</dl>
				</section>
			</div>
		</div>

		<KafkaProduceDialog v-if="producing && topic" :connection="connection" :topic="name" :partitions="topic.partitions.length" @close="producing = false" @sent="produced" />
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.icon-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:pointer-events-none disabled:opacity-40;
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
	.list-row {
		@apply flex h-8 items-center gap-3 rounded px-1;
	}
	th {
		@apply h-7 px-2.5 font-medium;
	}
	td {
		@apply h-7 px-2.5;
	}
	.facts {
		@apply grid grid-cols-[minmax(8rem,auto)_1fr] gap-x-4 gap-y-1.5;
	}
	.facts dt {
		@apply truncate text-zinc-500;
	}
	.facts dd {
		@apply min-w-0 truncate font-mono text-zinc-800;
	}
</style>
