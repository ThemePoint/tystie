<script setup lang="ts">
	import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type CSSProperties } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { CalendarDays, ChevronLeft, ChevronRight, Clock } from 'lucide-vue-next';
	import { joinDate, splitDate, type DateParts } from '../data/cellEditors';

	/**
	 * Date / time / timestamp field: free text (so any spelling, fractions and time zones survive) plus
	 * our own calendar and time popover. `cell` fills a grid cell while it is edited.
	 */
	const model = defineModel<string>({ required: true });
	const props = defineProps<{ mode: 'date' | 'time' | 'datetime'; variant?: 'field' | 'cell'; autoOpen?: boolean; placeholder?: string; invalid?: boolean }>();
	/** `commit`: done (Enter, apply, click outside); `cancel`: Escape; `keydown` for keys the field leaves to its owner (Tab). */
	const emit = defineEmits<{ commit: []; cancel: []; keydown: [event: KeyboardEvent] }>();
	const { t, locale } = useI18n();

	const input = ref<HTMLInputElement | null>(null);
	const root = ref<HTMLElement | null>(null);
	const pop = ref<HTMLElement | null>(null);
	const open = ref<boolean>(false);
	const popStyle = ref<CSSProperties>({});

	const parts = computed<DateParts | null>(() => splitDate(props.mode, model.value));
	const today = (): string => {
		const d = new Date();
		return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
	};
	// Month shown in the calendar.
	const view = ref<{ year: number; month: number }>({ year: 0, month: 0 });
	function syncView(): void {
		const date = parts.value?.date || today();
		view.value = { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) - 1 };
	}

	const monthLabel = computed(() => new Date(view.value.year, view.value.month, 1).toLocaleDateString(locale.value, { month: 'long', year: 'numeric' }));
	const weekdays = computed(() => Array.from({ length: 7 }, (_v, i) => new Date(2024, 0, 1 + i).toLocaleDateString(locale.value, { weekday: 'short' }).slice(0, 2)));
	/** Days of the shown month in weeks starting on Monday, padded with the neighbouring months. */
	const days = computed(() => {
		const first = new Date(view.value.year, view.value.month, 1);
		const offset = (first.getDay() + 6) % 7;
		return Array.from({ length: 42 }, (_v, i) => {
			const d = new Date(view.value.year, view.value.month, 1 - offset + i);
			const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
			return { iso, day: d.getDate(), inMonth: d.getMonth() === view.value.month };
		});
	});
	const shiftMonth = (step: number): void => {
		const d = new Date(view.value.year, view.value.month + step, 1);
		view.value = { year: d.getFullYear(), month: d.getMonth() };
	};

	function update(change: Partial<DateParts>): void {
		const base = parts.value ?? { date: '', time: '', rest: '' };
		const next = { ...base, ...change };
		if (props.mode === 'datetime' && !next.date) next.date = today();
		model.value = joinDate(props.mode, next);
	}
	function pickDay(iso: string): void {
		update({ date: iso });
		if (props.mode === 'date') finish();
	}
	// Time fields: hours, minutes, seconds as numbers.
	const timeParts = computed(() => (parts.value?.time || '00:00:00').split(':').map(Number));
	function setTime(index: number, raw: string): void {
		const max = index === 0 ? 23 : 59;
		const n = Math.max(0, Math.min(max, Math.floor(Number(raw) || 0)));
		const next = [...timeParts.value];
		next[index] = n;
		update({ time: next.map(v => String(v).padStart(2, '0')).join(':') });
	}
	function stepTime(index: number, step: number, event: Event): void {
		event.preventDefault();
		const max = index === 0 ? 24 : 60;
		setTime(index, String((timeParts.value[index] + step + max) % max));
	}
	// Fractions of a second (timestamp(3) → .855) get their own field; a time zone stays as it is.
	const fraction = computed(() => /^\.(\d+)/.exec(parts.value?.rest ?? '')?.[1] ?? '');
	const zone = computed(() => (parts.value?.rest ?? '').replace(/^\.\d+/, ''));
	function setFraction(raw: string): void {
		const digits = raw.replace(/\D/g, '').slice(0, 6);
		update({ rest: (digits ? `.${digits}` : '') + zone.value });
	}
	function now(): void {
		const d = new Date();
		const time = [d.getHours(), d.getMinutes(), d.getSeconds()].map(v => String(v).padStart(2, '0')).join(':');
		const ms = fraction.value ? `.${String(d.getMilliseconds()).padStart(3, '0').padEnd(fraction.value.length, '0').slice(0, fraction.value.length)}` : '';
		const rest = ms + zone.value;
		update(props.mode === 'date' ? { date: today() } : props.mode === 'time' ? { time, rest } : { date: today(), time, rest });
		syncView();
	}

	// ---- popover ----
	function place(): void {
		const box = (root.value ?? input.value)?.getBoundingClientRect();
		if (!box) return;
		const height = props.mode === 'time' ? 120 : props.mode === 'date' ? 330 : 400;
		const below = window.innerHeight - box.bottom - 8;
		popStyle.value = {
			// 288px wide (w-[288px]): under the field's left edge, else right-aligned to it, always 8px inside the window.
			left: `${box.left + 288 <= window.innerWidth - 8 ? box.left : Math.max(8, Math.min(box.right - 288, window.innerWidth - 296))}px`,
			...(below >= height || below >= box.top ? { top: `${box.bottom + 4}px` } : { bottom: `${window.innerHeight - box.top + 4}px` }),
		};
	}
	function show(): void {
		syncView();
		place();
		open.value = true;
	}
	function finish(): void {
		open.value = false;
		emit('commit');
	}
	function onKeydown(event: KeyboardEvent): void {
		if (event.key === 'Enter') {
			event.preventDefault();
			open.value = false;
			emit('keydown', event);
			emit('commit');
		} else if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			if (open.value) open.value = false;
			else emit('cancel');
		} else if (event.key === 'ArrowDown' && event.altKey) {
			event.preventDefault();
			show();
		} else emit('keydown', event);
	}
	// Clicking anywhere else ends the edit, like leaving a text field.
	function onPointerDown(event: PointerEvent): void {
		const target = event.target as Node;
		if (root.value?.contains(target) || pop.value?.contains(target)) return;
		if (open.value || props.variant === 'cell') {
			open.value = false;
			emit('commit');
		}
	}
	watch(model, () => {
		if (open.value && parts.value?.date) {
			const [y, m] = [Number(parts.value.date.slice(0, 4)), Number(parts.value.date.slice(5, 7)) - 1];
			if (y !== view.value.year || m !== view.value.month) view.value = { year: y, month: m };
		}
	});
	onMounted(async () => {
		window.addEventListener('pointerdown', onPointerDown, true);
		if (props.variant === 'cell') {
			await nextTick();
			input.value?.focus();
			if (props.autoOpen) show();
		}
	});
	onBeforeUnmount(() => window.removeEventListener('pointerdown', onPointerDown, true));
	defineExpose({ focus: (): void => input.value?.focus(), show });
</script>

<template>
	<div ref="root" :class="variant === 'cell' ? 'absolute inset-0 z-10' : 'relative w-full'">
		<input
			ref="input"
			v-model="model"
			spellcheck="false"
			:placeholder="placeholder ?? (mode === 'date' ? 'YYYY-MM-DD' : mode === 'time' ? 'HH:MM:SS' : 'YYYY-MM-DD HH:MM:SS')"
			class="w-full bg-white pr-8 font-mono text-xs text-zinc-900 placeholder:text-zinc-300"
			:class="[
				variant === 'cell'
					? 'h-full rounded-[5px] px-3 outline-[1.5px] -outline-offset-[1.5px] ' + (invalid ? 'outline-rose-500' : 'outline-zinc-800')
					: 'h-8 rounded-md border border-zinc-200 px-2.5 outline-none focus:border-zinc-500 focus:ring-2 focus:ring-zinc-900/[0.06]',
				invalid && variant !== 'cell' ? 'border-rose-400' : '',
			]"
			@keydown="onKeydown"
			@click="!open && show()"
			@blur="!open && variant !== 'cell' && emit('commit')"
		/>
		<button
			type="button"
			tabindex="-1"
			class="absolute top-1/2 right-1 grid size-6 -translate-y-1/2 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
			:title="t('picker.open')"
			@click="open ? (open = false) : show()"
		>
			<Clock v-if="mode === 'time'" class="size-3.5" />
			<CalendarDays v-else class="size-3.5" />
		</button>

		<Teleport to="body">
			<Transition enter-active-class="transition duration-100 ease-out" enter-from-class="opacity-0 -translate-y-1" leave-active-class="transition duration-75 ease-in" leave-to-class="opacity-0">
				<div v-if="open" ref="pop" data-popover-layer class="fixed z-[125] w-[288px] rounded-xl border border-zinc-200 bg-white p-3 text-[13px] text-zinc-800 shadow-lg" :style="popStyle" @keydown.esc.stop="open = false">
					<template v-if="mode !== 'time'">
						<div class="mb-2 flex items-center">
							<button type="button" class="nav" :title="t('picker.previous')" @click="shiftMonth(-1)"><ChevronLeft class="size-4" /></button>
							<span class="flex-1 text-center text-xs font-medium">{{ monthLabel }}</span>
							<button type="button" class="nav" :title="t('picker.next')" @click="shiftMonth(1)"><ChevronRight class="size-4" /></button>
						</div>
						<div class="grid grid-cols-7 text-center text-[11px] text-zinc-400">
							<span v-for="day in weekdays" :key="day" class="py-1">{{ day }}</span>
						</div>
						<div class="grid grid-cols-7 gap-px">
							<button
								v-for="d in days"
								:key="d.iso"
								type="button"
								class="h-8 rounded-md text-xs tabular-nums transition-colors"
								:class="[
									d.iso === parts?.date ? 'bg-zinc-900 font-medium text-white' : d.inMonth ? 'text-zinc-800 hover:bg-zinc-100' : 'text-zinc-300 hover:bg-zinc-50',
									d.iso === today() && d.iso !== parts?.date ? 'ring-1 ring-zinc-300 ring-inset' : '',
								]"
								@click="pickDay(d.iso)"
							>
								{{ d.day }}
							</button>
						</div>
					</template>
					<div v-if="mode !== 'date'" class="flex items-center gap-1.5" :class="mode === 'datetime' ? 'mt-3 border-t border-zinc-100 pt-3' : ''">
						<Clock class="mr-1 size-3.5 text-zinc-400" />
						<template v-for="(v, i) in timeParts" :key="i">
							<span v-if="i > 0" class="text-zinc-300">:</span>
							<input
								:value="String(v).padStart(2, '0')"
								class="h-8 w-9 rounded-md border border-zinc-200 text-center font-mono text-xs tabular-nums outline-none focus:border-zinc-500"
								inputmode="numeric"
								maxlength="2"
								@change="setTime(i, ($event.target as HTMLInputElement).value)"
								@keydown.up="stepTime(i, 1, $event)"
								@keydown.down="stepTime(i, -1, $event)"
								@keydown.enter.prevent="finish"
								@wheel.prevent="stepTime(i, $event.deltaY < 0 ? 1 : -1, $event)"
							/>
						</template>
						<template v-if="fraction">
							<span class="text-zinc-300">.</span>
							<input
								:value="fraction"
								class="h-8 w-11 rounded-md border border-zinc-200 text-center font-mono text-xs tabular-nums outline-none focus:border-zinc-500"
								inputmode="numeric"
								maxlength="6"
								:title="t('picker.fraction')"
								@change="setFraction(($event.target as HTMLInputElement).value)"
								@keydown.enter.prevent="finish"
							/>
						</template>
						<span v-if="zone" class="ml-1 shrink-0 font-mono text-[11px] text-zinc-400" :title="t('picker.kept')">{{ zone }}</span>
					</div>
					<div class="mt-3 flex items-center gap-2">
						<button type="button" class="text-xs text-zinc-500 hover:text-zinc-900" @click="now">{{ mode === 'date' ? t('picker.today') : t('picker.now') }}</button>
						<span class="ml-auto" />
						<button type="button" class="h-7 rounded-md bg-zinc-900 px-2.5 text-xs font-medium text-white hover:bg-zinc-800" @click="finish">{{ t('picker.apply') }}</button>
					</div>
				</div>
			</Transition>
		</Teleport>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.nav {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900;
	}
</style>
