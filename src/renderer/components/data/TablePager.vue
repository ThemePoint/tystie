<script setup lang="ts">
	import { computed, onBeforeUnmount, ref, watch, type CSSProperties } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, CornerDownLeft } from 'lucide-vue-next';
	import { formatCount } from '../../format';

	/** Pages of a table: range shown, previous / next, a page number to jump to, page size and an on-demand total. */
	const props = defineProps<{ offset: number; pageSize: number; rows: number; hasMore: boolean; total: number | null; counting?: boolean; locked?: boolean; loading?: boolean }>();
	const emit = defineEmits<{ go: [page: number]; size: [size: number]; count: [] }>();
	const { t } = useI18n();

	const SIZES = [50, 100, 500, 1000, 5000];
	/** Main returns at most this many rows per request (MAX_RESULT_ROWS). */
	const MAX_SIZE = 100_000;
	const page = (): number => Math.floor(props.offset / props.pageSize);
	const lastPage = (): number | null => (props.total === null ? null : Math.max(0, Math.ceil(props.total / props.pageSize) - 1));
	const canNext = (): boolean => props.hasMore || (lastPage() !== null && page() < lastPage()!);

	// The page field: what is typed, applied with Enter or on leaving it.
	const typed = ref<string>('');
	watch(
		() => [props.offset, props.pageSize],
		() => (typed.value = String(page() + 1)),
		{ immediate: true },
	);
	function jump(): void {
		const n = Math.floor(Number(typed.value));
		const last = lastPage();
		if (!Number.isFinite(n) || n < 1) return void (typed.value = String(page() + 1));
		const target = last === null ? n - 1 : Math.min(n - 1, last);
		if (target !== page()) emit('go', target);
		else typed.value = String(page() + 1);
	}
	// ---- page size: a small popover with the usual sizes and a field for any other number ----
	const sizeOpen = ref<boolean>(false);
	const sizeButton = ref<HTMLElement | null>(null);
	const sizePanel = ref<HTMLElement | null>(null);
	const sizeStyle = ref<CSSProperties>({});
	const sizeText = ref<string>('');
	const custom = computed(() => !SIZES.includes(props.pageSize));

	function openSizes(): void {
		const box = sizeButton.value?.getBoundingClientRect();
		if (!box) return;
		// The pager sits at the bottom of the window: the panel opens above the button, right edges aligned.
		sizeStyle.value = { bottom: `${window.innerHeight - box.top + 4}px`, right: `${Math.max(8, window.innerWidth - box.right)}px` };
		sizeText.value = custom.value ? String(props.pageSize) : '';
		sizeOpen.value = true;
		window.addEventListener('pointerdown', onOutside, true);
	}
	function closeSizes(): void {
		sizeOpen.value = false;
		window.removeEventListener('pointerdown', onOutside, true);
	}
	function onOutside(event: PointerEvent): void {
		const target = event.target as Node;
		if (!sizePanel.value?.contains(target) && !sizeButton.value?.contains(target)) closeSizes();
	}
	function pickSize(size: number): void {
		closeSizes();
		if (size !== props.pageSize) emit('size', size);
	}
	/** The typed number, within 1 and the most main returns per request. */
	function applyCustom(): void {
		const n = Math.floor(Number(sizeText.value.replace(/[^\d]/g, '')));
		if (Number.isFinite(n) && n >= 1) pickSize(Math.min(n, MAX_SIZE));
	}
	onBeforeUnmount(() => window.removeEventListener('pointerdown', onOutside, true));
</script>

<template>
	<div class="flex items-center gap-1" :title="locked ? t('data.pager.locked') : undefined">
		<span>
			{{ rows ? `${formatCount(offset + 1)}–${formatCount(offset + rows)}` : formatCount(0) }}
			<template v-if="total !== null">
				<span class="mx-0.5 text-zinc-400">{{ t('data.pager.of') }}</span>{{ formatCount(total) }}
			</template>
		</span>
		<!-- The total is counted on demand (count(*) can take a while on big tables); a plain text button like the page size. -->
		<button v-if="total === null" type="button" class="mr-1 rounded px-1.5 py-0.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 disabled:hover:bg-transparent" :disabled="counting" :title="t('data.pager.countTitle')" @click="emit('count')">
			{{ counting ? t('data.pager.counting') : t('data.pager.count') }}
		</button>
		<button type="button" class="pager" :disabled="locked || loading || page() === 0" :title="t('data.pager.first')" @click="emit('go', 0)"><ChevronsLeft class="size-3.5" /></button>
		<button type="button" class="pager" :disabled="locked || loading || page() === 0" :title="t('data.pager.previous')" @click="emit('go', page() - 1)"><ChevronLeft class="size-3.5" /></button>
		<input
			v-model="typed"
			class="h-5 w-10 rounded border border-zinc-200 bg-white text-center text-xs text-zinc-800 tabular-nums outline-none focus:border-zinc-500 disabled:opacity-50"
			inputmode="numeric"
			:disabled="locked || loading"
			:aria-label="t('data.pager.page')"
			@keydown.enter.prevent="jump"
			@blur="jump"
		/>
		<span v-if="lastPage() !== null" class="text-zinc-400">/ {{ formatCount(lastPage()! + 1) }}</span>
		<button type="button" class="pager" :disabled="locked || loading || !canNext()" :title="t('data.pager.next')" @click="emit('go', page() + 1)"><ChevronRight class="size-3.5" /></button>
		<button type="button" class="pager" :disabled="locked || loading || lastPage() === null || page() >= lastPage()!" :title="t('data.pager.last')" @click="emit('go', lastPage()!)"><ChevronsRight class="size-3.5" /></button>
		<button ref="sizeButton" type="button" class="ml-1 rounded px-1.5 py-0.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800" :class="{ 'bg-zinc-100 text-zinc-800': sizeOpen }" @click="sizeOpen ? closeSizes() : openSizes()">
			{{ t('data.pager.perPage', { n: formatCount(pageSize) }) }}
		</button>
		<Teleport to="body">
			<Transition enter-active-class="transition duration-100 ease-out" enter-from-class="opacity-0 translate-y-1" leave-active-class="transition duration-75 ease-in" leave-to-class="opacity-0">
				<div v-if="sizeOpen" ref="sizePanel" class="fixed z-[140] w-52 rounded-xl border border-zinc-200 bg-white p-1 text-[13px] text-zinc-800 shadow-lg" :style="sizeStyle" @keydown.escape.stop="closeSizes">
					<button v-for="n in SIZES" :key="n" type="button" class="flex h-8 w-full items-center gap-3 rounded-lg pr-2 pl-2.5 text-left hover:bg-zinc-100" @click="pickSize(n)">
						<span class="flex-1">{{ t('data.pager.perPage', { n: formatCount(n) }) }}</span>
						<Check class="size-3.5" :class="n === pageSize ? 'text-zinc-900' : 'invisible'" />
					</button>
					<div class="my-1 h-px bg-zinc-100" />
					<!-- Any other size: type it and press Enter. -->
					<form class="flex h-9 items-center gap-2 rounded-lg pr-1 pl-2.5" @submit.prevent="applyCustom">
						<span class="text-zinc-500">{{ t('data.pager.customShort') }}</span>
						<input
							v-model="sizeText"
							class="h-7 min-w-0 flex-1 rounded-md border border-zinc-200 bg-white px-2 text-right text-xs tabular-nums outline-none placeholder:text-zinc-300 focus:border-zinc-500"
							:class="{ 'border-zinc-400': custom }"
							inputmode="numeric"
							:placeholder="formatCount(250)"
							:aria-label="t('data.pager.customLabel', { max: formatCount(MAX_SIZE) })"
							:title="t('data.pager.customLabel', { max: formatCount(MAX_SIZE) })"
						/>
						<button type="submit" class="grid size-7 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40" :disabled="!sizeText.trim()" :title="t('data.pager.apply')">
							<CornerDownLeft class="size-3.5" />
						</button>
					</form>
				</div>
			</Transition>
		</Teleport>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.pager {
		@apply grid size-6 shrink-0 place-items-center rounded text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:pointer-events-none disabled:opacity-35;
	}
</style>
