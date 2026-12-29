<script setup lang="ts">
	import { isProtected } from '../../composables/useEnvironments';
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Hourglass, TriangleAlert } from 'lucide-vue-next';
	import type { Connection } from '../../../shared/ipc';
	import { LIMIT_MAX, type LimitsRequest, type QueueLimits } from '../../../shared/bullmq';
	import { showToast } from '../../composables/useToast';
	import { cleanError } from '../query/useStatementRunner';
	import UiDialog from '../ui/UiDialog.vue';
	import UiSelect from '../ui/UiSelect.vue';
	import { useQueueFormat } from './queueFormat';

	/**
	 * A queue's global limits, for all its workers together: how many jobs at once, and how many per
	 * time span. Empty means no limit. A rate limit that holds the queue back right now can be ended.
	 */
	const props = defineProps<{ connection: Connection; schema: string; table: string; limits: QueueLimits }>();
	const emit = defineEmits<{ changed: []; close: [] }>();
	const { t } = useI18n();
	const { duration } = useQueueFormat();
	const dialog = ref<InstanceType<typeof UiDialog> | null>(null);

	const UNITS = { ms: 1, s: 1000, min: 60_000 } as const;
	type Unit = keyof typeof UNITS;
	/** The rate limit's span in the largest unit it divides into. */
	function split(ms: number): { value: number; unit: Unit } {
		if (ms % 60_000 === 0) return { value: ms / 60_000, unit: 'min' };
		if (ms % 1000 === 0) return { value: ms / 1000, unit: 's' };
		return { value: ms, unit: 'ms' };
	}
	const span = split(props.limits.rateLimit?.duration ?? 1000);
	const concurrency = ref<string>(props.limits.concurrency?.toString() ?? '');
	const rateMax = ref<string>(props.limits.rateLimit?.max.toString() ?? '');
	const rateSpan = ref<string>(props.limits.rateLimit ? String(span.value) : '1');
	const rateUnit = ref<Unit>(span.unit);
	const unitOptions = computed(() => (Object.keys(UNITS) as Unit[]).map(u => ({ value: u, label: t(`queue.limits.units.${u}`) })));

	/** A whole number from 1 to `max`, or null when empty; undefined when it is not one. */
	function whole(text: string, max: number): number | null | undefined {
		if (!text.trim()) return null;
		const n = Number(text);
		return Number.isInteger(n) && n >= 1 && n <= max ? n : undefined;
	}
	const parsed = computed(() => {
		const c = whole(concurrency.value, LIMIT_MAX.concurrency);
		const max = whole(rateMax.value, LIMIT_MAX.jobs);
		const spanValue = whole(rateSpan.value, LIMIT_MAX.duration);
		const ms = spanValue ? spanValue * UNITS[rateUnit.value] : null;
		return {
			concurrency: c,
			concurrencyError: c === undefined ? t('queue.limits.invalidNumber', { max: LIMIT_MAX.concurrency.toLocaleString() }) : '',
			rateLimit: max && ms && ms <= LIMIT_MAX.duration ? { max, duration: ms } : null,
			rateError: max === undefined ? t('queue.limits.invalidNumber', { max: LIMIT_MAX.jobs.toLocaleString() }) : max && (!ms || ms > LIMIT_MAX.duration) ? t('queue.limits.invalidSpan') : '',
		};
	});
	const valid = computed(() => !parsed.value.concurrencyError && !parsed.value.rateError);
	const production = computed(() => isProtected(props.connection));

	const busy = ref<boolean>(false);
	async function send(request: LimitsRequest, done: string): Promise<boolean> {
		busy.value = true;
		try {
			await window.api.connections.queueLimits(props.connection.id, props.schema, props.table, request);
			showToast(done);
			emit('changed');
			return true;
		} catch (err) {
			showToast(cleanError(err), 'error', 5000);
			return false;
		} finally {
			busy.value = false;
		}
	}
	async function save(): Promise<void> {
		if (!valid.value || busy.value) return;
		const p = parsed.value;
		if (await send({ op: 'set', concurrency: p.concurrency ?? null, rateLimit: p.rateLimit }, t('queue.limits.saved'))) dialog.value?.close();
	}
	const unthrottle = (): Promise<boolean> => send({ op: 'unthrottle' }, t('queue.limits.unthrottled'));
</script>

<template>
	<UiDialog ref="dialog" :title="t('queue.limits.title')" :close-label="t('queue.cancel')" width="max-w-md" @close="emit('close')">
		<form class="flex flex-col gap-5" @submit.prevent="save">
			<p class="text-xs leading-relaxed text-zinc-500">{{ t('queue.limits.intro') }}</p>
			<p v-if="production" class="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700"><TriangleAlert class="mt-px size-3.5 shrink-0" />{{ t('queue.limits.production') }}</p>

			<label class="block">
				<span class="field-label">{{ t('queue.limits.concurrency') }}</span>
				<input v-model="concurrency" type="number" min="1" :max="LIMIT_MAX.concurrency" step="1" class="field-input tabular-nums" :placeholder="t('queue.limits.none')" />
				<span class="mt-1 block text-[11px] text-zinc-400">{{ t('queue.limits.concurrencyHint') }}</span>
				<span v-if="parsed.concurrencyError" class="field-error">{{ parsed.concurrencyError }}</span>
			</label>

			<div>
				<span class="field-label">{{ t('queue.limits.rate') }}</span>
				<div class="flex items-center gap-2 text-xs text-zinc-500">
					<input v-model="rateMax" type="number" min="1" :max="LIMIT_MAX.jobs" step="1" class="field-input w-28 text-zinc-900 tabular-nums" :placeholder="t('queue.limits.none')" :aria-label="t('queue.limits.rateMax')" />
					<span class="shrink-0">{{ t('queue.limits.jobsPer') }}</span>
					<input v-model="rateSpan" type="number" min="1" step="1" class="field-input w-20 text-zinc-900 tabular-nums" :aria-label="t('queue.limits.rateSpan')" />
					<UiSelect v-model="rateUnit" :options="unitOptions" :label="t('queue.limits.rateUnit')" />
				</div>
				<span class="mt-1 block text-[11px] text-zinc-400">{{ t('queue.limits.rateHint') }}</span>
				<span v-if="parsed.rateError" class="field-error">{{ parsed.rateError }}</span>
			</div>

			<div v-if="limits.throttledMs > 0" class="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
				<Hourglass class="size-3.5 shrink-0" />
				<span class="mr-auto">{{ t('queue.limits.throttled', { time: duration(limits.throttledMs) }) }}</span>
				<button type="button" class="shrink-0 font-medium whitespace-nowrap underline underline-offset-2 hover:text-amber-950" :disabled="busy" @click="unthrottle">{{ t('queue.limits.unthrottle') }}</button>
			</div>
			<button type="submit" class="hidden" />
		</form>
		<template #footer>
			<button type="button" class="btn-secondary" @click="dialog?.close()">{{ t('queue.cancel') }}</button>
			<button type="button" :class="production ? 'btn-danger' : 'btn-primary'" :disabled="!valid || busy" @click="save">{{ t('queue.limits.save') }}</button>
		</template>
	</UiDialog>
</template>
