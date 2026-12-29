<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Loader2, TriangleAlert } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import type { ResetPlanRow, ResetTarget } from '../../../shared/kafka';
	import { formatCount } from '../../format';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { fromLocalInput, toLocalInput } from './kafkaFormat';

	/**
	 * Moves a consumer group's committed offsets: to the start of the log (read everything again), to
	 * the end (skip what is waiting) or to a point in time. Shows per partition what changes before it
	 * does. Kafka accepts it only while the group has no running members.
	 */
	const props = defineProps<{ connection: Connection; group: string; topics: string[] }>();
	const emit = defineEmits<{ close: []; reset: [] }>();
	const { t } = useI18n();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const ALL = '*';
	const topic = ref<string>(props.topics.length === 1 ? props.topics[0] : ALL);
	const topicOptions = computed(() => [...(props.topics.length > 1 ? [{ value: ALL, label: t('kafka.reset.allTopics', { n: props.topics.length }) }] : []), ...props.topics.map(x => ({ value: x, label: x }))]);
	const to = ref<ResetTarget['to']>('earliest');
	const time = ref<string>(toLocalInput(Date.now() - 3_600_000));
	const target = computed<ResetTarget | null>(() => {
		if (to.value !== 'timestamp') return { to: to.value };
		const ms = fromLocalInput(time.value);
		return ms === null ? null : { to: 'timestamp', timestamp: ms };
	});

	const rows = ref<ResetPlanRow[] | null>(null);
	const state = ref<string>('');
	const error = ref<string>('');
	let asked = 0;
	async function plan(): Promise<void> {
		const tg = target.value;
		if (!tg) return;
		const run = ++asked;
		rows.value = null;
		error.value = '';
		try {
			const result = await window.api.connections.kafka(props.connection.id, { op: 'resetPlan', group: props.group, topic: topic.value === ALL ? null : topic.value, target: tg });
			if (run === asked && result.op === 'resetPlan') {
				rows.value = result.rows;
				state.value = result.state;
			}
		} catch (err) {
			if (run === asked) error.value = cleanError(err);
		}
	}
	watch([topic, target], plan, { immediate: true, deep: true });

	/** How many messages the group would read again (negative) or skip (positive). */
	const delta = (r: ResetPlanRow): number | null => (r.current === null ? null : Number(r.target) - Number(r.current));
	const changes = computed(() => (rows.value ?? []).filter(r => r.current !== r.target));
	const skipped = computed(() => changes.value.reduce((n, r) => n + Math.max(0, delta(r) ?? 0), 0));
	const reread = computed(() => changes.value.reduce((n, r) => n + Math.max(0, -(delta(r) ?? 0)), 0));
	const blocked = computed(() => !!state.value && !['Empty', 'Dead'].includes(state.value));

	const busy = ref<boolean>(false);
	async function apply(): Promise<void> {
		const tg = target.value;
		if (!tg || busy.value || blocked.value || !changes.value.length) return;
		busy.value = true;
		error.value = '';
		try {
			const result = await window.api.connections.kafka(props.connection.id, { op: 'resetOffsets', group: props.group, topic: topic.value === ALL ? null : topic.value, target: tg });
			if (result.op === 'resetOffsets') showToast(t('kafka.reset.done', { n: result.partitions }, result.partitions), 'success', 3000);
			emit('reset');
			dialog.value?.close();
		} catch (err) {
			error.value = cleanError(err);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<UiDialog ref="dialog" :title="t('kafka.reset.title', { group })" :close-label="t('kafka.cancel')" width="max-w-xl" @close="emit('close')">
		<div class="flex flex-col gap-4">
			<div class="grid grid-cols-2 gap-3">
				<div>
					<span class="field-label">{{ t('kafka.reset.topic') }}</span>
					<UiSelect v-model="topic" variant="field" block :options="topicOptions" :label="t('kafka.reset.topic')" />
				</div>
				<div>
					<span class="field-label">{{ t('kafka.reset.to') }}</span>
					<UiSelect v-model="to" variant="field" block :options="(['earliest', 'latest', 'timestamp'] as const).map(value => ({ value, label: t(`kafka.reset.targets.${value}`) }))" :label="t('kafka.reset.to')" />
				</div>
			</div>
			<label v-if="to === 'timestamp'" class="block">
				<span class="field-label">{{ t('kafka.reset.time') }}</span>
				<input v-model="time" type="datetime-local" step="1" class="field-input text-xs tabular-nums" :aria-invalid="!target" />
			</label>
			<p class="text-xs text-zinc-500">{{ t(`kafka.reset.explain.${to}`) }}</p>

			<p v-if="blocked" class="flex gap-2 rounded-md bg-danger-soft px-3 py-2 text-xs text-danger"><TriangleAlert class="mt-px size-3.5 shrink-0" />{{ t('kafka.reset.notEmpty', { state }) }}</p>

			<div class="max-h-64 overflow-auto rounded-lg border border-zinc-200">
				<div v-if="!rows && !error" class="grid h-20 place-items-center text-zinc-400"><Loader2 class="size-4 animate-spin" /></div>
				<table v-else-if="rows" class="w-full text-xs tabular-nums">
					<thead class="sticky top-0 bg-white text-[11px] text-zinc-500">
						<tr>
							<th class="text-left">{{ t('kafka.columns.topic') }}</th>
							<th class="text-left">#</th>
							<th class="text-right">{{ t('kafka.reset.now') }}</th>
							<th class="text-right">{{ t('kafka.reset.after') }}</th>
							<th class="text-right">{{ t('kafka.reset.change') }}</th>
						</tr>
					</thead>
					<tbody>
						<tr v-for="r in rows" :key="`${r.topic}:${r.partition}`" class="border-t border-zinc-100">
							<td class="max-w-40 truncate text-zinc-700">{{ r.topic }}</td>
							<td class="text-zinc-700">{{ r.partition }}</td>
							<td class="text-right text-zinc-500">{{ r.current === null ? '—' : formatCount(Number(r.current)) }}</td>
							<td class="text-right font-medium text-zinc-900">{{ formatCount(Number(r.target)) }}</td>
							<td class="text-right" :class="!delta(r) ? 'text-zinc-300' : (delta(r) ?? 0) > 0 ? 'text-amber-700' : 'text-sky-700'">
								{{ delta(r) === null ? t('kafka.reset.new') : delta(r)! > 0 ? `+${formatCount(delta(r)!)}` : formatCount(delta(r)!) }}
							</td>
						</tr>
					</tbody>
				</table>
			</div>
			<p v-if="rows && changes.length" class="text-[13px] text-zinc-700">
				{{ [skipped ? t('kafka.reset.skips', { n: formatCount(skipped) }, skipped) : '', reread ? t('kafka.reset.rereads', { n: formatCount(reread) }, reread) : ''].filter(Boolean).join(' ') }}
				{{ t('kafka.reset.warning') }}
			</p>
			<p v-else-if="rows" class="text-xs text-zinc-500">{{ t('kafka.reset.nothing') }}</p>
			<p v-if="error" class="field-error">{{ error }}</p>
		</div>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('kafka.cancel') }}</button>
			<button type="button" class="btn-danger" :disabled="busy || blocked || !rows || !changes.length" @click="apply">{{ busy ? t('kafka.reset.running') : t('kafka.reset.confirm', { n: changes.length }, changes.length) }}</button>
		</template>
	</UiDialog>
</template>

<style scoped>
	@reference '../../style.css';

	th {
		@apply h-7 px-2.5 font-medium;
	}
	td {
		@apply h-7 px-2.5;
	}
</style>
