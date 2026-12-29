<script setup lang="ts">
	import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
	import { Check, ChevronRight } from 'lucide-vue-next';
	import { useContextMenu, type ContextMenuItem } from '../../composables/useContextMenu';

	const { menu, closeContextMenu } = useContextMenu();

	const el = ref<HTMLElement | null>(null);
	const active = ref<number>(-1);
	const position = ref<{ left: number; top: number }>({ left: 0, top: 0 });
	let previouslyFocused: HTMLElement | null = null;

	const items = computed(() => menu.value?.items ?? []);
	// ---- submenu: one level, opened by hovering or → on an item with children ----
	const sub = ref<HTMLElement | null>(null);
	const openSub = ref<number>(-1);
	const subActive = ref<number>(-1);
	const subPosition = ref<{ left: number; top: number }>({ left: 0, top: 0 });
	const subItems = computed(() => {
		const item = items.value[openSub.value];
		return isAction(item) ? (item.children ?? []) : [];
	});
	const subEnabled = computed(() => subItems.value.flatMap((item, i) => (isAction(item) && item.enabled !== false ? [i] : [])));
	async function showSub(index: number, target: HTMLElement, focusFirst: boolean = false): Promise<void> {
		openSub.value = index;
		subActive.value = focusFirst ? (subEnabled.value[0] ?? -1) : -1;
		const row = target.getBoundingClientRect();
		subPosition.value = { left: row.right + 2, top: row.top - 4 };
		await nextTick();
		const box = sub.value;
		if (!box) return;
		const EDGE = 8;
		subPosition.value = {
			left: row.right + 2 + box.offsetWidth > window.innerWidth - EDGE ? Math.max(EDGE, row.left - box.offsetWidth - 2) : row.right + 2,
			top: Math.max(EDGE, Math.min(row.top - 4, window.innerHeight - box.offsetHeight - EDGE)),
		};
	}
	const hasChildren = (item: ContextMenuItem | undefined): boolean => isAction(item) && !!item.children?.length;
	function chooseSub(index: number): void {
		const item = subItems.value[index];
		if (isAction(item) && item.enabled !== false) closeContextMenu(item.id);
	}
	const isAction = (item: ContextMenuItem | undefined): item is Extract<ContextMenuItem, { id: string }> => !!item && !('type' in item);
	const enabledIndexes = computed(() => items.value.flatMap((item, i) => (isAction(item) && item.enabled !== false ? [i] : [])));

	const origin = ref<string>('top left');

	// Open at the pointer (or below/above the button it came from); shift when it would leave the window.
	watch(menu, async open => {
		active.value = -1;
		openSub.value = -1;
		if (!open) {
			previouslyFocused?.focus();
			return;
		}
		previouslyFocused = document.activeElement as HTMLElement | null;
		position.value = open.anchor ? { left: open.anchor.left, top: open.anchor.bottom + 4 } : { left: open.x, top: open.y };
		origin.value = 'top left';
		await nextTick();
		// offsetWidth/Height: the layout size, unaffected by the scale of the opening animation.
		const box = el.value;
		if (box) {
			const EDGE = 8;
			const width = box.offsetWidth;
			const height = box.offsetHeight;
			const anchor = open.anchor;
			if (anchor) {
				const GAP = 4;
				const below = anchor.bottom + GAP + height <= window.innerHeight - EDGE;
				// Left edges aligned; right edges aligned when it would run out of the window.
				const right = anchor.left + width > window.innerWidth - EDGE;
				position.value = {
					left: Math.max(EDGE, right ? anchor.right - width : anchor.left),
					top: below ? anchor.bottom + GAP : Math.max(EDGE, anchor.top - GAP - height),
				};
				origin.value = `${below ? 'top' : 'bottom'} ${right ? 'right' : 'left'}`;
			} else {
				position.value = {
					left: Math.max(EDGE, Math.min(open.x, window.innerWidth - width - EDGE)),
					top: open.y + height > window.innerHeight - EDGE ? Math.max(EDGE, open.y - height) : open.y,
				};
			}
		}
		el.value?.focus();
	});

	function choose(index: number): void {
		const item = items.value[index];
		if (!isAction(item) || item.enabled === false) return;
		if (item.children?.length) {
			const target = el.value?.querySelector<HTMLElement>(`[data-index="${index}"]`);
			if (target) void showSub(index, target, true);
			return;
		}
		closeContextMenu(item.id);
	}

	function move(step: 1 | -1): void {
		const list = enabledIndexes.value;
		if (list.length === 0) return;
		const at = list.indexOf(active.value);
		active.value = at === -1 ? (step === 1 ? list[0] : list[list.length - 1]) : list[(at + step + list.length) % list.length];
	}

	/** Hovering an item opens its submenu, or closes the open one. */
	function onEnter(index: number, event: PointerEvent): void {
		const item = items.value[index];
		active.value = isAction(item) && item.enabled !== false ? index : -1;
		if (hasChildren(item) && isAction(item) && item.enabled !== false) void showSub(index, event.currentTarget as HTMLElement);
		else openSub.value = -1;
	}

	function moveSub(step: 1 | -1): void {
		const list = subEnabled.value;
		if (list.length === 0) return;
		const at = list.indexOf(subActive.value);
		subActive.value = at === -1 ? (step === 1 ? list[0] : list[list.length - 1]) : list[(at + step + list.length) % list.length];
	}

	function onKeydown(event: KeyboardEvent): void {
		const inSub = openSub.value !== -1 && subActive.value !== -1;
		const keys: Record<string, () => void> = inSub
			? {
					ArrowDown: () => moveSub(1),
					ArrowUp: () => moveSub(-1),
					ArrowLeft: () => {
						subActive.value = -1;
						openSub.value = -1;
					},
					Enter: () => chooseSub(subActive.value),
					' ': () => chooseSub(subActive.value),
					Escape: () => closeContextMenu(),
					Tab: () => closeContextMenu(),
				}
			: {
					ArrowRight: () => hasChildren(items.value[active.value]) && choose(active.value),
					ArrowDown: () => move(1),
					ArrowUp: () => move(-1),
					Enter: () => choose(active.value),
					' ': () => choose(active.value),
					Escape: () => closeContextMenu(),
					Tab: () => closeContextMenu(),
				};
		const action = keys[event.key];
		if (!action) return;
		event.preventDefault();
		event.stopPropagation();
		action();
	}

	// Anything outside the menu closes it: clicks, another right click, scrolling, resizing, leaving the window.
	function onPointerDown(event: PointerEvent): void {
		if (menu.value && !el.value?.contains(event.target as Node) && !sub.value?.contains(event.target as Node)) closeContextMenu();
	}
	const close = (): void => {
		if (menu.value) closeContextMenu();
	};
	onMounted(() => {
		window.addEventListener('pointerdown', onPointerDown, true);
		window.addEventListener('resize', close);
		window.addEventListener('blur', close);
		window.addEventListener('scroll', close, true);
	});
	onBeforeUnmount(() => {
		window.removeEventListener('pointerdown', onPointerDown, true);
		window.removeEventListener('resize', close);
		window.removeEventListener('blur', close);
		window.removeEventListener('scroll', close, true);
	});
</script>

<template>
	<Teleport to="body">
		<Transition enter-active-class="transition duration-100 ease-out" enter-from-class="opacity-0 scale-95" leave-active-class="transition duration-75 ease-in" leave-to-class="opacity-0">
			<div
				v-if="menu"
				ref="el"
				role="menu"
				tabindex="-1"
				data-popover-layer
				class="fixed z-[140] min-w-48 rounded-xl border border-zinc-200 bg-white p-1 text-[13px] text-zinc-800 shadow-lg outline-none"
				:style="{ left: `${position.left}px`, top: `${position.top}px`, transformOrigin: origin }"
				@keydown="onKeydown"
				@contextmenu.prevent
			>
				<template v-for="(item, index) in items" :key="index">
					<div v-if="!isAction(item)" role="separator" class="mx-2 my-1 h-px bg-zinc-100" />
					<button
						v-else
						type="button"
						role="menuitem"
						tabindex="-1"
						:disabled="item.enabled === false"
						class="flex h-8 w-full cursor-default items-center gap-2.5 rounded-lg pr-2 pl-2.5 text-left whitespace-nowrap disabled:opacity-40"
						:class="[index === active || index === openSub ? (item.danger ? 'bg-danger-soft text-danger' : 'bg-zinc-100 text-zinc-900') : item.danger ? 'text-danger' : '']"
						:data-index="index"
						:aria-haspopup="item.children?.length ? 'menu' : undefined"
						:aria-expanded="item.children?.length ? index === openSub : undefined"
						@pointerenter="onEnter(index, $event)"
						@pointerleave="active = -1"
						@click="choose(index)"
					>
						<component :is="item.icon" v-if="item.icon" class="size-3.5 shrink-0" :class="item.danger ? '' : 'text-zinc-400'" />
						<span class="flex-1">{{ item.label }}</span>
						<span v-if="item.detail" class="shrink-0 pl-3 text-xs text-zinc-400 tabular-nums">{{ item.detail }}</span>
						<Check v-if="item.checked" class="size-3.5 shrink-0 text-zinc-500" />
						<ChevronRight v-if="item.children?.length" class="size-3.5 shrink-0 text-zinc-400" />
					</button>
				</template>
			</div>
		</Transition>
		<Transition enter-active-class="transition duration-75 ease-out" enter-from-class="opacity-0" leave-active-class="transition duration-75 ease-in" leave-to-class="opacity-0">
			<div
				v-if="menu && openSub !== -1 && subItems.length"
				ref="sub"
				role="menu"
				data-popover-layer
				class="fixed z-[141] max-h-[60vh] min-w-40 overflow-y-auto rounded-xl border border-zinc-200 bg-white p-1 text-[13px] text-zinc-800 shadow-lg"
				:style="{ left: `${subPosition.left}px`, top: `${subPosition.top}px` }"
				@contextmenu.prevent
			>
				<template v-for="(item, index) in subItems" :key="index">
					<div v-if="!isAction(item)" role="separator" class="mx-2 my-1 h-px bg-zinc-100" />
					<button
						v-else
						type="button"
						role="menuitem"
						tabindex="-1"
						:disabled="item.enabled === false"
						class="flex h-8 w-full cursor-default items-center gap-2.5 rounded-lg pr-3 pl-2.5 text-left whitespace-nowrap disabled:opacity-40"
						:class="index === subActive ? 'bg-zinc-100 text-zinc-900' : ''"
						@pointerenter="subActive = item.enabled === false ? -1 : index"
						@click="chooseSub(index)"
					>
						<component :is="item.icon" v-if="item.icon" class="size-3.5 shrink-0 text-zinc-400" />
						{{ item.label }}
					</button>
				</template>
			</div>
		</Transition>
	</Teleport>
</template>
