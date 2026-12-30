<script setup lang="ts" generic="T extends string">
	import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch, type CSSProperties } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Check, ChevronDown, Search } from 'lucide-vue-next';

	export interface SelectOption<V extends string> {
		value: V;
		label: string;
		/** Muted second part, shown in the list only (e.g. where something lives). */
		detail?: string;
		/**
		 * A heading above the first option of each group (options of a group must be next to each other). A value
		 * may appear in several groups (e.g. "Recently used" and its own); a search shows it once.
		 */
		group?: string;
	}

	const model = defineModel<T>({ required: true });
	/**
	 * `block`: full-width form field (h-9) instead of the compact toolbar button.
	 * `variant`: `field` a compact full-width field (h-8, mono), `cell` fills a grid cell while it is edited,
	 * `quiet` a small borderless button for headers and toolbars (h-6).
	 * `searchable`: a search field above the options filters them by label and detail.
	 */
	const props = defineProps<{ options: SelectOption<T>[]; label: string; align?: 'left' | 'right'; block?: boolean; variant?: 'field' | 'cell' | 'quiet'; placeholder?: string; searchable?: boolean }>();
	/** `close`: the list closed; `chosen` says whether an option was picked. */
	const emit = defineEmits<{ close: [chosen: boolean] }>();

	const { t } = useI18n();
	const open = ref<boolean>(false);
	const active = ref<number>(0);
	const root = ref<HTMLElement | null>(null);
	/** The popover: search field (if any) and list. */
	const list = ref<HTMLElement | null>(null);
	const listbox = ref<HTMLElement | null>(null);
	const search = ref<HTMLInputElement | null>(null);
	const listId = useId();

	const selected = computed(() => props.options.find(o => o.value === model.value));

	// ---- search ----
	const query = ref<string>('');
	/** The options shown in the list; indices (`active`) refer to this. */
	const shown = computed(() => {
		const needle = props.searchable ? query.value.trim().toLowerCase() : '';
		if (!needle) return props.options;
		const seen = new Set<string>();
		return props.options.filter(o => `${o.label} ${o.detail ?? ''}`.toLowerCase().includes(needle) && !seen.has(o.value) && !!seen.add(o.value));
	});
	// Typing keeps the first match active, so Enter picks it.
	watch(query, () => (active.value = 0));

	// ---- placement ----
	// The list is teleported to <body> and positioned fixed, so scroll containers (e.g. a dialog body)
	// cannot clip it. It opens below the button, or above when there is more room there, and scrolls
	// when neither side has enough.
	const GAP = 6;
	const EDGE = 8;
	const OPTION_HEIGHT = 32;
	const SEARCH_HEIGHT = 40;
	const GROUP_HEIGHT = 28;
	/** Whether option `index` of the shown list starts a new group (it gets a heading). */
	const startsGroup = (index: number): boolean => !!shown.value[index].group && shown.value[index].group !== shown.value[index - 1]?.group;
	const placement = ref<'below' | 'above'>('below');
	const listStyle = ref<CSSProperties>({});

	function place(): void {
		const button = root.value?.querySelector('button');
		if (!button) return;
		const rect = button.getBoundingClientRect();
		const groups = new Set(props.options.map(o => o.group).filter(Boolean)).size;
		const needed = props.options.length * (props.variant === 'cell' ? 28 : OPTION_HEIGHT) + groups * GROUP_HEIGHT + 10 + (props.searchable ? SEARCH_HEIGHT : 0);
		const below = window.innerHeight - rect.bottom - GAP - EDGE;
		const above = rect.top - GAP - EDGE;
		placement.value = below >= needed || below >= above ? 'below' : 'above';
		const style: CSSProperties = { minWidth: `${rect.width}px`, maxHeight: `${Math.max(OPTION_HEIGHT * 3, placement.value === 'below' ? below : above)}px` };
		const gap = props.variant === 'cell' ? 2 : GAP;
		if (placement.value === 'below') style.top = `${rect.bottom + gap}px`;
		else style.bottom = `${window.innerHeight - rect.top + gap}px`;
		// The list may be wider than the button, but never wider than the room up to the window edge.
		style.maxWidth = `${Math.max(rect.width, props.align === 'right' ? rect.right - EDGE : window.innerWidth - rect.left - EDGE)}px`;
		if (props.align === 'right') style.right = `${window.innerWidth - rect.right}px`;
		else style.left = `${rect.left}px`;
		listStyle.value = style;
	}

	// Follow the button while anything scrolls or the window resizes (scroll listener in capture phase
	// catches scroll containers too), but not when the list itself scrolls.
	function onViewportChange(event: Event): void {
		if (event.type === 'scroll' && list.value?.contains(event.target as Node)) return;
		place();
	}

	async function show(): Promise<void> {
		query.value = '';
		await nextTick();
		active.value = Math.max(
			0,
			props.options.findIndex(o => o.value === model.value),
		);
		place();
		open.value = true;
		window.addEventListener('resize', onViewportChange);
		window.addEventListener('scroll', onViewportChange, true);
		await nextTick();
		(props.searchable ? search.value : listbox.value)?.focus();
	}

	function hide(refocus: boolean = true, chosen: boolean = false): void {
		if (open.value) emit('close', chosen);
		open.value = false;
		window.removeEventListener('resize', onViewportChange);
		window.removeEventListener('scroll', onViewportChange, true);
		if (refocus) root.value?.querySelector('button')?.focus();
	}

	// Keep the active option visible when the list scrolls (keyboard navigation, type-ahead).
	watch(active, async index => {
		await nextTick();
		document.getElementById(`${listId}-${index}`)?.scrollIntoView({ block: 'nearest' });
	});

	// Type-ahead like a native select: typed letters jump to the first option starting with them.
	let typed = '';
	let typedTimer: ReturnType<typeof setTimeout> | undefined;
	function typeahead(key: string): number | null {
		clearTimeout(typedTimer);
		typed += key.toLowerCase();
		typedTimer = setTimeout(() => (typed = ''), 600);
		const index = props.options.findIndex(o => o.label.toLowerCase().startsWith(typed));
		return index >= 0 ? index : null;
	}
	const isTypeaheadKey = (event: KeyboardEvent): boolean => event.key.length === 1 && event.key !== ' ' && !event.metaKey && !event.ctrlKey && !event.altKey;

	function choose(index: number): void {
		const option = shown.value[index];
		if (option) model.value = option.value;
		hide(true, !!option);
	}

	// WAI-ARIA listbox keyboard pattern: arrows move, Home/End jump, Enter/Space pick, Escape/Tab close.
	// In the search field Space, Home and End belong to the text.
	function onListKeydown(event: KeyboardEvent): void {
		const last = shown.value.length - 1;
		const typing = props.searchable;
		const keys: Record<string, () => void> = {
			ArrowDown: () => (active.value = Math.min(last, active.value + 1)),
			ArrowUp: () => (active.value = Math.max(0, active.value - 1)),
			...(typing ? {} : { Home: () => (active.value = 0), End: () => (active.value = last), ' ': () => choose(active.value) }),
			Enter: () => choose(active.value),
			Escape: () => {
				// Only close this list, not a dialog or view around it.
				event.stopPropagation();
				hide();
			},
			// Back to the button first, so Tab moves on from there (the list itself lives outside the page flow).
			Tab: () => hide(),
		};
		const action = keys[event.key];
		if (!action) {
			if (typing || !isTypeaheadKey(event)) return;
			const index = typeahead(event.key);
			if (index !== null) active.value = index;
			return;
		}
		if (event.key !== 'Tab') event.preventDefault();
		action();
	}

	function onButtonKeydown(event: KeyboardEvent): void {
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			void show();
		} else if (isTypeaheadKey(event) && props.searchable) {
			// Typing on a searchable select opens it and starts the search with that letter.
			event.preventDefault();
			void show().then(() => (query.value = event.key));
		} else if (isTypeaheadKey(event)) {
			// Closed: pick directly, like a native select.
			const index = typeahead(event.key);
			if (index !== null) model.value = props.options[index].value;
		}
	}

	function onPointerDown(event: PointerEvent): void {
		const target = event.target as Node;
		if (open.value && !root.value?.contains(target) && !list.value?.contains(target)) hide(false);
	}
	onMounted(() => window.addEventListener('pointerdown', onPointerDown));
	defineExpose({ show });
	onBeforeUnmount(() => {
		window.removeEventListener('pointerdown', onPointerDown);
		hide(false);
	});
</script>

<template>
	<div ref="root" :class="variant === 'cell' ? 'absolute inset-0 z-10' : ['relative', block || variant === 'field' ? 'block w-full' : 'inline-block']">
		<button
			type="button"
			:aria-label="label"
			aria-haspopup="listbox"
			:aria-expanded="open"
			:aria-controls="listId"
			class="flex items-center gap-2 outline-none"
			:class="
				variant === 'cell'
					? // In a grid cell: looks like the active cell (same frame, same text), not like a form field.
						'h-full w-full rounded-[5px] bg-white px-3 text-xs text-zinc-900 outline-[1.5px] -outline-offset-[1.5px] outline-zinc-800'
					: variant === 'quiet'
						? ['h-6 gap-1 rounded-md bg-transparent pr-1 pl-1.5 text-[11px] font-medium text-zinc-600 hover:bg-zinc-200/60 hover:text-zinc-900', open ? 'bg-zinc-200/60 text-zinc-900' : '']
						: [
								'rounded-lg border bg-white pr-2 pl-2.5 text-zinc-700 hover:border-zinc-300 focus-visible:border-zinc-500',
								open ? 'border-zinc-300' : 'border-zinc-200',
								variant === 'field' ? 'h-8 w-full rounded-md font-mono text-xs' : block ? 'h-9 w-full' : 'h-8 font-medium',
							]
			"
			@click="open ? hide() : show()"
			@keydown="onButtonKeydown"
		>
			<slot name="icon" />
			<span class="flex min-w-0 items-center gap-2" :class="{ 'flex-1': block || (variant && variant !== 'quiet') }">
				<slot v-if="selected" name="option" :option="selected"
					><span class="truncate">{{ selected.label }}</span></slot
				>
				<span v-else-if="placeholder" class="truncate text-zinc-400">{{ placeholder }}</span>
			</span>
			<ChevronDown class="size-3.5 shrink-0 text-zinc-400 transition-transform duration-150" :class="{ 'rotate-180': open }" />
		</button>

		<Teleport to="body">
			<Transition
				enter-active-class="transition duration-100 ease-out"
				:enter-from-class="placement === 'below' ? 'opacity-0 -translate-y-1' : 'opacity-0 translate-y-1'"
				leave-active-class="transition duration-75 ease-in"
				leave-to-class="opacity-0"
			>
				<div
					v-if="open"
					ref="list"
					data-popover-layer
					:class="['fixed z-[130] flex flex-col overflow-hidden border border-zinc-200 bg-white text-zinc-900 shadow-lg', variant === 'cell' ? 'rounded-lg text-xs' : 'rounded-xl text-[13px]']"
					:style="listStyle"
					@keydown="onListKeydown"
				>
					<label v-if="searchable" class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-100 px-3 text-zinc-400">
						<Search class="size-3.5 shrink-0" />
						<input
							ref="search"
							v-model="query"
							type="text"
							role="combobox"
							aria-autocomplete="list"
							:aria-expanded="true"
							:aria-controls="listId"
							:aria-activedescendant="shown.length ? `${listId}-${active}` : undefined"
							:aria-label="label"
							:placeholder="t('select.search')"
							spellcheck="false"
							autocomplete="off"
							class="h-full min-w-0 flex-1 bg-transparent text-zinc-900 outline-none placeholder:text-zinc-400"
						/>
					</label>
					<ul
						:id="listId"
						ref="listbox"
						role="listbox"
						:tabindex="searchable ? undefined : -1"
						:aria-label="label"
						:aria-activedescendant="searchable || !shown.length ? undefined : `${listId}-${active}`"
						class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1 outline-none"
					>
						<template v-for="(option, index) in shown" :key="`${option.group ?? ''}\u0000${option.value}`">
							<li v-if="startsGroup(index)" role="presentation" class="flex h-7 items-end px-2.5 pb-1 text-[11px] font-medium text-zinc-400" :class="{ 'mt-1 border-t border-zinc-100': index > 0 }">{{ option.group }}</li>
							<li
								:id="`${listId}-${index}`"
								role="option"
								:aria-selected="option.value === model"
								class="flex shrink-0 cursor-default items-center gap-3 pr-2 whitespace-nowrap"
								:class="[variant === 'cell' ? 'h-7 rounded-md pl-2' : 'h-8 rounded-lg pl-2.5', index === active ? 'bg-zinc-100 text-zinc-900' : 'text-zinc-700']"
								@pointerenter="active = index"
								@click="choose(index)"
							>
								<span class="flex min-w-0 flex-1 items-center gap-2">
									<slot name="option" :option="option"
										><span class="truncate">{{ option.label }}</span
										><span v-if="option.detail" class="min-w-0 truncate text-zinc-400">{{ option.detail }}</span></slot
									>
								</span>
								<Check class="size-3.5" :class="option.value === model ? 'text-zinc-900' : 'invisible'" />
							</li>
						</template>
						<li v-if="!shown.length" class="flex h-8 items-center px-2.5 text-zinc-400">{{ t('select.noMatches') }}</li>
					</ul>
				</div>
			</Transition>
		</Teleport>
	</div>
</template>
