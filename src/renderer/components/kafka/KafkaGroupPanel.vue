<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Loader2, RotateCcw, TriangleAlert, X } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { KafkaGroupDetail, KafkaGroupOffset } from '../../../shared/kafka';
	import { formatCount } from '../../format';
	import { cleanError } from '../query/useStatementRunner';
	import KafkaResetDialog from './KafkaResetDialog.vue';
	import { lagTone } from './kafkaFormat';

	/**
	 * The consumer group picked in the dashboard: how far behind it is, per topic and partition, who is
	 * in it and what each member reads. Its offsets can be reset while no member is running.
	 */
	const props = defineProps<{ connection: Connection; id: string; tick: number }>();
	const emit = defineEmits<{ changed: []; close: []; topic: [name: string] }>();
	const { t } = useI18n();
	const writable = computed(() => !props.connection.readOnly);

	const group = ref<KafkaGroupDetail | null>(null);
	const error = ref<string>('');
	let loading = false;
	async function load(): Promise<void> {
		if (loading) return;
		loading = true;
		const id = props.id;
		try {
			const result = await window.api.connections.kafka(props.connection.id, { op: 'group', id });
			if (result.op === 'group' && id === props.id) group.value = result.group;
			error.value = '';
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			loading = false;
		}
	}
	watch(() => props.tick, load);
	watch(
		() => [props.connection.id, props.id],
		() => {
			group.value = null;
			void load();
		},
	);

	/** Offsets per topic, with the topic's lag; the most behind first. */
	const byTopic = computed(() => {
		const map = new Map<string, KafkaGroupOffset[]>();
		for (const o of group.value?.offsets ?? []) map.set(o.topic, [...(map.get(o.topic) ?? []), o]);
		return [...map].map(([topic, offsets]) => ({ topic, offsets, lag: offsets.some(o => o.lag !== null) ? offsets.reduce((n, o) => n + (o.lag ?? 0), 0) : null })).sort((a, b) => (b.lag ?? -1) - (a.lag ?? -1) || a.topic.localeCompare(b.topic));
	});
	const maxLag = computed(() => Math.max(1, ...(group.value?.offsets ?? []).map(o => o.lag ?? 0)));
	/** Who reads a partition right now (from the members' assignments). */
	const ownerOf = (topic: string, partition: number): string | undefined => group.value?.members.find(m => m.assignment.some(a => a.topic === topic && a.partitions.includes(partition)))?.clientId;
	const idle = computed(() => !!group.value && group.value.members.length === 0);

	const resetting = ref<boolean>(false);
	function reset(): void {
		resetting.value = false;
		void load();
		emit('changed');
	}

	void load();
</script>

<template>
	<div class="flex min-h-0 flex-1 flex-col">
		<header class="flex shrink-0 items-start gap-2 border-b border-zinc-200 px-4 py-3">
			<div class="min-w-0 flex-1">
				<h2 class="truncate text-[13px] font-semibold text-zinc-900" :title="id">{{ id }}</h2>
				<p v-if="group" class="mt-1 flex flex-wrap items-center gap-x-3 font-mono text-[11px] text-zinc-500 tabular-nums">
					<span class="flex items-center gap-1.5 text-zinc-700"><span class="size-1.5 rounded-full" :class="lagTone(group.lag)" />{{ group.state }}</span>
					<span>{{ t('kafka.group.membersN', { n: group.members.length }, group.members.length) }}</span>
					<span v-if="group.protocol">{{ group.protocol }}</span>
				</p>
			</div>
			<button
				v-if="writable && group"
				type="button"
				class="icon-button"
				:disabled="!idle || !group.offsets.length"
				:title="idle ? t('kafka.reset.button') : t('kafka.reset.busy', { n: group.members.length }, group.members.length)"
				@click="resetting = true"
			>
				<RotateCcw class="size-3.5" />
			</button>
			<button type="button" class="icon-button" :title="t('kafka.close')" @click="emit('close')"><X class="size-3.5" /></button>
		</header>

		<p v-if="error && !group" class="m-4 rounded-md bg-danger-soft px-3 py-2 font-mono text-xs text-danger" data-selectable>{{ error }}</p>
		<div v-else-if="!group" class="grid flex-1 place-items-center text-zinc-400"><Loader2 class="size-4 animate-spin" /></div>

		<div v-else class="min-h-0 flex-1 overflow-y-auto">
			<div class="flex flex-col gap-6 px-4 py-4">
				<!-- The number that matters most: how far behind -->
				<div class="flex items-end gap-3">
					<div>
						<p class="text-[11px] text-zinc-500">{{ t('kafka.group.totalLag') }}</p>
						<p class="text-2xl font-semibold tabular-nums" :class="group.lag ? 'text-amber-800' : 'text-zinc-900'">{{ group.lag === null ? '—' : formatCount(group.lag) }}</p>
					</div>
					<p class="mb-1 text-xs text-zinc-500">{{
						group.lag === null ? t('kafka.group.noOffsets') : group.lag === 0 ? t('kafka.group.upToDate') : t('kafka.group.behind', { n: byTopic.filter(x => x.lag).length }, byTopic.filter(x => x.lag).length)
					}}</p>
				</div>
				<p v-if="group.lag && idle" class="flex gap-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800"><TriangleAlert class="mt-px size-3.5 shrink-0" />{{ t('kafka.group.nobodyReads') }}</p>
				<p v-if="writable && !idle" class="hint">{{ t('kafka.reset.busy', { n: group.members.length }, group.members.length) }}</p>
				<p v-if="group.protocolType && group.protocolType !== 'consumer'" class="hint">{{ t('kafka.group.otherProtocol', { type: group.protocolType }) }}</p>

				<section v-for="x in byTopic" :key="x.topic">
					<div class="mb-1.5 flex items-center gap-2">
						<button type="button" class="link min-w-0 truncate text-xs font-medium" @click="emit('topic', x.topic)">{{ x.topic }}</button>
						<span class="ml-auto shrink-0 text-xs font-semibold tabular-nums" :class="x.lag ? 'text-amber-800' : 'text-zinc-400'">{{ x.lag === null ? '—' : t('kafka.lagN', { n: formatCount(x.lag) }) }}</span>
					</div>
					<div class="overflow-x-auto rounded-lg border border-zinc-200">
						<table class="w-full text-xs tabular-nums">
							<thead class="text-[11px] text-zinc-500">
								<tr>
									<th class="text-left">#</th>
									<th class="text-right">{{ t('kafka.columns.committed') }}</th>
									<th class="text-right">{{ t('kafka.columns.end') }}</th>
									<th class="text-right">{{ t('kafka.columns.lag') }}</th>
									<th class="w-1/3 text-left">{{ t('kafka.columns.reader') }}</th>
								</tr>
							</thead>
							<tbody>
								<tr v-for="o in x.offsets" :key="o.partition" class="border-t border-zinc-100">
									<td class="font-medium text-zinc-800">{{ o.partition }}</td>
									<td class="text-right text-zinc-600">{{ o.committed === null ? '—' : formatCount(Number(o.committed)) }}</td>
									<td class="text-right text-zinc-600">{{ formatCount(Number(o.high)) }}</td>
									<td class="text-right font-medium" :class="o.lag ? 'text-amber-800' : 'text-zinc-300'">{{ o.lag === null ? '—' : formatCount(o.lag) }}</td>
									<td>
										<span class="flex items-center gap-2">
											<span class="h-1.5 w-12 shrink-0 overflow-hidden rounded-full bg-zinc-100"><span class="block h-full rounded-full bg-amber-500" :style="{ width: `${Math.round(((o.lag ?? 0) / maxLag) * 100)}%` }" /></span>
											<span class="truncate text-zinc-500" :title="ownerOf(o.topic, o.partition)">{{ ownerOf(o.topic, o.partition) ?? '—' }}</span>
										</span>
									</td>
								</tr>
							</tbody>
						</table>
					</div>
				</section>

				<section>
					<h3 class="section-title">{{ t('kafka.group.members') }}</h3>
					<p v-if="!group.members.length" class="hint">{{ t('kafka.group.noMembers') }}</p>
					<ul v-else class="text-xs">
						<li v-for="m in group.members" :key="m.memberId" class="border-b border-zinc-100 py-1.5 last:border-b-0" :title="m.memberId">
							<p class="flex items-center gap-3">
								<span class="min-w-0 flex-1 truncate font-medium text-zinc-800">{{ m.clientId }}</span>
								<span class="shrink-0 font-mono text-zinc-500">{{ m.host }}</span>
							</p>
							<p v-for="a in m.assignment" :key="a.topic" class="mt-0.5 truncate font-mono text-[11px] text-zinc-500">{{ a.topic }}: {{ a.partitions.join(', ') }}</p>
						</li>
					</ul>
				</section>
			</div>
		</div>

		<KafkaResetDialog v-if="resetting && group" :connection="connection" :group="id" :topics="byTopic.map(x => x.topic)" @close="resetting = false" @reset="reset" />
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
	.link {
		@apply text-zinc-800 underline decoration-zinc-300 underline-offset-2 hover:decoration-zinc-600;
	}
	th {
		@apply h-7 px-2.5 font-medium;
	}
	td {
		@apply h-7 px-2.5;
	}
</style>
