<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Eraser, Loader2, Send, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { NatsStreamDetail } from '../../../shared/nats';
	import { formatBytes, formatCount } from '../../format';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import { formatStamp } from '../kafka/kafkaFormat';
	import NatsMessageBrowser from './NatsMessageBrowser.vue';
	import NatsSendDialog from './NatsSendDialog.vue';
	import { configText, pendingTone, useNatsConfirm } from './natsFormat';

	/**
	 * The stream picked in the dashboard: its messages, its consumers with how far behind they are, its
	 * subjects and settings. Publishing (through JetStream) and purging when the connection is writable.
	 * Reloads with the dashboard (`tick`).
	 */
	const props = defineProps<{ connection: Connection; name: string; tick: number }>();
	const emit = defineEmits<{ changed: []; close: [] }>();
	const { t } = useI18n();
	const ask = useNatsConfirm(() => props.connection);
	const writable = computed(() => !props.connection.readOnly);

	const stream = ref<NatsStreamDetail | null>(null);
	const error = ref<string>('');
	let loading = false;
	async function load(): Promise<void> {
		if (loading) return;
		loading = true;
		const name = props.name;
		try {
			const result = await window.api.connections.nats(props.connection.id, { op: 'stream', name });
			if (result.op === 'stream' && name === props.name) stream.value = result.stream;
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
			stream.value = null;
			void load();
		},
	);

	const row = computed(() => stream.value?.row ?? null);
	/** A subject to publish to: the stream's first one without wildcards. */
	const publishSubject = computed(() => row.value?.subjects.find(s => !s.split('.').some(x => x === '*' || x === '>')) ?? '');

	const browser = ref<InstanceType<typeof NatsMessageBrowser> | null>(null);
	function changed(): void {
		void load();
		emit('changed');
		browser.value?.reload();
	}
	const publishing = ref<boolean>(false);

	async function purge(): Promise<void> {
		const n = row.value?.messages ?? 0;
		const ok = await ask({ title: t('nats.purge.title', { name: props.name }), message: t('nats.purge.message', { n: formatCount(n) }, n), confirmLabel: t('nats.purge.confirm'), destructive: true });
		if (!ok) return;
		try {
			const result = await window.api.connections.nats(props.connection.id, { op: 'purge', stream: props.name, subject: null });
			if (result.op === 'purge') showToast(t('nats.purge.done', { n: formatCount(result.purged) }, result.purged), 'success', 3000);
			changed();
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
				<p v-if="row" class="mt-1 flex flex-wrap items-center gap-x-3 font-mono text-[11px] text-zinc-500 tabular-nums">
					<span>{{ t('nats.panel.messagesN', { n: formatCount(row.messages) }) }}</span>
					<span>{{ formatBytes(row.bytes) }}</span>
					<span>{{ t('nats.panel.consumersN', { n: row.consumers }, row.consumers) }}</span>
					<span>{{ t(`nats.storage.${row.storage}`) }} · {{ t(`nats.retention.${row.retention}`) }}</span>
					<span v-if="row.replicas > 1">R{{ row.replicas }}</span>
				</p>
			</div>
			<template v-if="writable && row && !row.sealed">
				<button type="button" class="icon-button" :title="t('nats.send.publishTitle')" @click="publishing = true"><Send class="size-3.5" /></button>
				<button type="button" class="icon-button hover:bg-danger-soft! hover:text-danger!" :title="t('nats.purge.button')" :disabled="!row.messages" @click="purge"><Eraser class="size-3.5" /></button>
			</template>
			<button type="button" class="icon-button" :title="t('nats.close')" @click="emit('close')"><X class="size-3.5" /></button>
		</header>

		<p v-if="error && !stream" class="m-4 rounded-md bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<div v-else-if="!stream || !row" class="grid flex-1 place-items-center text-zinc-400"><Loader2 class="size-4 animate-spin" /></div>

		<div v-else class="min-h-0 flex-1 overflow-y-auto">
			<div class="flex flex-col gap-6 px-4 py-4">
				<p v-if="stream.description" class="text-xs text-zinc-600" data-selectable>{{ stream.description }}</p>
				<p v-if="row.backing" class="hint">{{ t(row.backing === 'kv' ? 'nats.panel.kvBacking' : 'nats.panel.objectBacking') }}</p>

				<NatsMessageBrowser ref="browser" :connection="connection" :stream="name" :first-seq="row.firstSeq" :last-seq="row.lastSeq" :total="row.messages" @changed="changed" />

				<section>
					<h3 class="section-title">{{ t('nats.panel.consumers') }}</h3>
					<p v-if="!stream.consumers.length" class="hint">{{ t('nats.panel.noConsumers') }}</p>
					<div v-else class="overflow-x-auto rounded-lg border border-zinc-200">
						<table class="w-full table-fixed text-xs tabular-nums">
							<thead class="text-[11px] text-zinc-500">
								<tr>
									<th class="text-left">{{ t('nats.columns.consumer') }}</th>
									<th class="w-18 truncate text-right" :title="t('nats.panel.pendingHint')">{{ t('nats.columns.pending') }}</th>
									<th class="w-22 truncate text-right" :title="t('nats.panel.ackPendingHint')">{{ t('nats.columns.ackPending') }}</th>
									<th class="w-22 truncate text-right" :title="t('nats.columns.redelivered')">{{ t('nats.columns.redelivered') }}</th>
								</tr>
							</thead>
							<tbody>
								<tr v-for="c in stream.consumers" :key="c.name" class="border-t border-zinc-100">
									<td class="min-w-0">
										<span class="flex min-w-0 items-center gap-2">
											<span class="size-1.5 shrink-0 rounded-full" :class="pendingTone(c.pending, c.ackPending)" />
											<span class="min-w-0 flex-1 truncate font-medium text-zinc-800" :title="[c.name, c.description, c.filterSubjects.join(', ')].filter(Boolean).join(' · ')">{{ c.name }}</span>
											<span v-if="c.paused" class="badge">{{ t('nats.panel.paused') }}</span>
										</span>
										<span class="mt-0.5 block truncate pl-3.5 text-[11px] text-zinc-400" :title="[c.filterSubjects.join(', '), c.description].filter(Boolean).join(' · ')">
											{{
												[
													c.durable ? t('nats.panel.durable') : t('nats.panel.ephemeral'),
													c.pull ? t('nats.panel.pull') : t('nats.panel.push'),
													c.filterSubjects.join(', ') || t('nats.panel.allSubjects'),
													c.ackPolicy && `ack ${c.ackPolicy}`,
													c.lastActive ? formatStamp(c.lastActive) : '',
												]
													.filter(Boolean)
													.join(' · ')
											}}
										</span>
									</td>
									<td class="text-right font-semibold" :class="c.pending ? 'text-amber-800' : 'text-zinc-300'">{{ formatCount(c.pending) }}</td>
									<td class="text-right" :class="c.ackPending ? 'text-amber-800' : 'text-zinc-300'">{{ formatCount(c.ackPending) }}</td>
									<td class="text-right" :class="c.redelivered ? 'text-rose-700' : 'text-zinc-300'">{{ formatCount(c.redelivered) }}</td>
								</tr>
							</tbody>
						</table>
					</div>
				</section>

				<section>
					<h3 class="section-title">{{ t('nats.panel.subjects') }}</h3>
					<p v-if="!row.subjects.length" class="hint">{{ t('nats.panel.noSubjects') }}</p>
					<p v-else class="flex flex-wrap gap-1.5" data-selectable>
						<span v-for="s in row.subjects" :key="s" class="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[11px] text-zinc-700">{{ s }}</span>
					</p>
					<p class="hint mt-2">{{ t('nats.panel.subjectCount', { n: formatCount(stream.subjectCount) }, stream.subjectCount) }}</p>
				</section>

				<section>
					<h3 class="section-title">{{ t('nats.panel.state') }}</h3>
					<dl class="facts text-xs" data-selectable>
						<dt>{{ t('nats.panel.firstSeq') }}</dt>
						<dd>{{ formatCount(row.firstSeq) }}{{ stream.firstTs ? ` · ${formatStamp(stream.firstTs)}` : '' }}</dd>
						<dt>{{ t('nats.panel.lastSeq') }}</dt>
						<dd>{{ formatCount(row.lastSeq) }}{{ row.lastTs ? ` · ${formatStamp(row.lastTs)}` : '' }}</dd>
						<dt>{{ t('nats.panel.deleted') }}</dt>
						<dd>{{ formatCount(stream.deleted) }}</dd>
						<template v-if="stream.cluster">
							<dt>{{ t('nats.panel.cluster') }}</dt>
							<dd>{{ stream.cluster.name ?? '—' }}</dd>
							<dt>{{ t('nats.panel.leader') }}</dt>
							<dd>{{ stream.cluster.leader ?? '—' }}</dd>
							<template v-for="r in stream.cluster.replicas" :key="r.name">
								<dt>{{ r.name }}</dt>
								<dd :class="{ 'text-amber-700!': !r.current }">{{ r.current ? t('nats.panel.current') : t('nats.panel.lagging', { n: formatCount(r.lag) }) }}</dd>
							</template>
						</template>
					</dl>
				</section>

				<section>
					<h3 class="section-title">{{ t('nats.panel.config') }}</h3>
					<dl class="facts text-xs" data-selectable>
						<template v-for="c in stream.config" :key="c.name">
							<dt :title="c.name">{{ c.name }}</dt>
							<dd :title="String(c.value)">{{ configText(c, t) }}</dd>
						</template>
					</dl>
				</section>
			</div>
		</div>

		<NatsSendDialog v-if="publishing" :connection="connection" mode="publish" :subject="publishSubject" jetstream :jetstream-on="true" @close="publishing = false" @sent="changed" />
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.icon-button {
		@apply grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 disabled:pointer-events-none disabled:opacity-40;
	}
	.section-title {
		@apply mb-2 text-xs font-medium text-zinc-900;
	}
	.hint {
		@apply text-xs text-zinc-500;
	}
	.badge {
		@apply shrink-0 rounded bg-zinc-100 px-1.5 py-px text-[10px] font-normal text-zinc-600;
	}
	th {
		@apply h-7 px-2.5 font-medium;
	}
	td {
		@apply px-2.5 py-1.5;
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
