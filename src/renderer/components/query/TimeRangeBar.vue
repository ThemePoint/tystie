<script setup lang="ts">
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Clock } from 'lucide-vue-next';
	import { dialectOf, type PlatformId } from '../../../shared/platforms';
	import { RANGE_PRESETS, STEP_PRESETS, type TimeRange, type TimeSeriesInfo, type TsLanguage } from '../../../shared/timeseries';
	import type { TsSettings } from './timeSeriesConsole';
	import UiSelect from '../ui/UiSelect.vue';
	import UiDateTimeInput from '../ui/UiDateTimeInput.vue';

	/**
	 * The time-series console's settings in one quiet row: language and bucket (InfluxDB), range query
	 * or instant (Prometheus), the time range (presets or from … to) and the step. `reads`: no line
	 * protocol (Views, read-only connections).
	 */
	const props = defineProps<{ engine: PlatformId; info: TimeSeriesInfo | null; modelValue: TsSettings; reads?: boolean }>();
	const emit = defineEmits<{ 'update:modelValue': [value: TsSettings] }>();
	const { t } = useI18n();

	const prom = computed(() => dialectOf(props.engine) === 'prometheus' || dialectOf(props.engine) === 'loki');
	const hint = computed(() => (dialectOf(props.engine) === 'loki' ? 'timeseries.lokiRangeHint' : prom.value ? 'timeseries.promRangeHint' : 'timeseries.rangeHint'));
	const update = (patch: Partial<TsSettings>): void => emit('update:modelValue', { ...props.modelValue, range: { ...props.modelValue.range }, ...patch });
	const setRange = (patch: Partial<TimeRange>, drop: (keyof TimeRange)[] = []): void => {
		const range: TimeRange = { ...props.modelValue.range, ...patch };
		for (const key of drop) delete range[key];
		update({ range });
	};

	// ---- language and bucket (InfluxDB) ----
	const languageOptions = computed(() => [{ value: '', label: t('timeseries.languageAuto') }, ...(props.info?.languages ?? []).filter(l => !(props.reads && l === 'lineProtocol')).map(l => ({ value: l, label: t(`timeseries.languages.${l}`) }))]);
	const language = computed<string>({
		get: () => props.modelValue.language ?? '',
		set: value => update({ language: (value || undefined) as TsLanguage | undefined }),
	});
	const databaseOptions = computed(() => {
		const names = [...(props.info?.databases ?? [])];
		const own = props.modelValue.database;
		if (own && !names.includes(own)) names.unshift(own);
		return [{ value: '', label: props.info?.defaultDatabase ? `${t('timeseries.databaseDefault')} (${props.info.defaultDatabase})` : t('timeseries.databaseDefault') }, ...names.map(n => ({ value: n, label: n }))];
	});
	const database = computed<string>({
		get: () => props.modelValue.database ?? '',
		set: value => update({ database: value || undefined }),
	});

	// ---- range ----
	const CUSTOM = 'custom';
	const rangeOptions = computed(() => [...RANGE_PRESETS.map(d => ({ value: d as string, label: t('timeseries.last', { d }) })), { value: CUSTOM, label: t('timeseries.custom') }]);
	const preset = computed<string>({
		get: () => props.modelValue.range.last ?? (props.modelValue.range.from ? CUSTOM : '1h'),
		set: value => {
			if (value !== CUSTOM) return setRange({ last: value }, ['from', 'to']);
			const now = Date.now();
			setRange({ from: new Date(now - 3_600_000).toISOString(), to: new Date(now).toISOString() }, ['last']);
		},
	});
	/** ISO in the range, local `YYYY-MM-DD HH:MM:SS` in the fields. */
	const local = (iso: string | undefined): string => {
		const d = iso ? new Date(iso) : null;
		if (!d || Number.isNaN(d.getTime())) return '';
		const p = (n: number): string => String(n).padStart(2, '0');
		return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
	};
	const from = ref<string>(local(props.modelValue.range.from));
	const to = ref<string>(local(props.modelValue.range.to));
	watch(
		() => [props.modelValue.range.from, props.modelValue.range.to],
		([f, e]) => {
			from.value = local(f);
			to.value = local(e);
		},
	);
	const iso = (text: string): string | null => {
		const d = new Date(text.trim().replace(' ', 'T'));
		return Number.isNaN(d.getTime()) ? null : d.toISOString();
	};
	const badFrom = computed(() => !!from.value.trim() && !iso(from.value));
	const badTo = computed(() => !!to.value.trim() && !iso(to.value));
	function commitRange(): void {
		const f = iso(from.value);
		const e = iso(to.value);
		if (f && e && (f !== props.modelValue.range.from || e !== props.modelValue.range.to)) setRange({ from: f, to: e }, ['last']);
	}

	// ---- step and instant ----
	const stepOptions = computed(() => STEP_PRESETS.map(d => ({ value: d as string, label: d ? t('timeseries.stepN', { d }) : t('timeseries.stepAuto') })));
	const step = computed<string>({
		get: () => props.modelValue.range.step ?? '',
		set: value => (value ? setRange({ step: value }) : setRange({}, ['step'])),
	});
	const instant = computed(() => !!props.modelValue.range.instant);
	const setInstant = (on: boolean): void => (on ? setRange({ instant: true }) : setRange({}, ['instant']));
</script>

<template>
	<div class="flex h-9 shrink-0 items-center gap-1.5 border-b border-zinc-200 bg-zinc-50/60 px-3 text-xs" data-testid="time-range-bar">
		<template v-if="!prom">
			<UiSelect v-model="language" variant="quiet" :options="languageOptions" :label="t('timeseries.language')" />
			<span class="text-zinc-300">·</span>
			<UiSelect v-model="database" variant="quiet" searchable :options="databaseOptions" :label="t('timeseries.database')" />
			<span class="text-zinc-300">·</span>
		</template>
		<div v-else class="segmented" role="radiogroup" :aria-label="t('timeseries.mode')">
			<button type="button" role="radio" :aria-checked="!instant" @click="setInstant(false)">{{ t('timeseries.rangeQuery') }}</button>
			<button type="button" role="radio" :aria-checked="instant" @click="setInstant(true)">{{ t('timeseries.instantQuery') }}</button>
		</div>
		<Clock class="ml-1 size-3.5 shrink-0 text-zinc-400" />
		<UiSelect v-model="preset" variant="quiet" :options="rangeOptions" :label="t('timeseries.range')" />
		<template v-if="preset === CUSTOM">
			<div class="w-44"><UiDateTimeInput v-model="from" mode="datetime" :invalid="badFrom" :placeholder="t('timeseries.from')" @commit="commitRange" /></div>
			<span class="text-zinc-400">–</span>
			<div class="w-44"><UiDateTimeInput v-model="to" mode="datetime" :invalid="badTo" :placeholder="t('timeseries.to')" @commit="commitRange" /></div>
		</template>
		<template v-if="!(prom && instant)">
			<span class="text-zinc-300">·</span>
			<UiSelect v-model="step" variant="quiet" :options="stepOptions" :label="t('timeseries.step')" />
		</template>
		<span class="ml-auto truncate pl-2 text-[11px] text-zinc-400" :title="t(hint)">{{ t(hint) }}</span>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.segmented {
		@apply inline-flex h-6 shrink-0 gap-0.5 rounded-md bg-zinc-100 p-0.5;
	}
	.segmented > button {
		@apply rounded px-2 text-[11px] font-medium text-zinc-500 transition-colors hover:text-zinc-900;
	}
	.segmented > button[aria-checked='true'] {
		@apply bg-white text-zinc-900 shadow-xs;
	}
</style>
