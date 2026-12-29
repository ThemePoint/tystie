<script setup lang="ts">
	import type { Component } from 'vue';
	import { ChevronRight } from 'lucide-vue-next';

	/** One row of the explorer tree below a connection; children go into the default slot. */
	withDefaults(
		defineProps<{
			label: string;
			icon?: Component;
			count?: number;
			detail?: string;
			/** Shows a chevron; children are rendered while `expanded`. */
			expandable?: boolean;
			expanded?: boolean;
			/** Known from the last connect, not live. */
			muted?: boolean;
			selected?: boolean;
			/** Leaves the chevron's space empty, so the row lines up with expandable siblings. */
			inset?: boolean;
			/** The row opens something itself: only its chevron expands it (`toggle`). */
			split?: boolean;
		}>(),
		{ icon: undefined, count: undefined, detail: undefined },
	);
	defineEmits<{ select: []; toggle: []; contextmenu: [event: MouseEvent] }>();
</script>

<template>
	<div
		data-tree-row="item"
		:data-expanded="expandable ? String(!!expanded) : undefined"
		:data-selected="selected || undefined"
		tabindex="-1"
		class="flex h-7 items-center gap-1.5 rounded-md pr-2 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-zinc-300 focus-visible:ring-inset"
		:class="[expandable || inset ? 'pl-1' : 'pl-2', selected ? 'bg-zinc-200/70 font-medium text-zinc-900' : muted ? 'text-zinc-400 hover:bg-zinc-200/50' : 'text-zinc-700 hover:bg-zinc-200/50']"
		@click="$emit('select')"
		@contextmenu.prevent.stop="$emit('contextmenu', $event)"
	>
		<button v-if="expandable && split" type="button" data-tree-toggle tabindex="-1" class="-my-1 -ml-1 grid size-5 shrink-0 place-items-center rounded text-zinc-400 hover:bg-zinc-300/50 hover:text-zinc-700" @click.stop="$emit('toggle')">
			<ChevronRight class="size-3 transition-transform duration-150" :class="{ 'rotate-90': expanded }" />
		</button>
		<ChevronRight v-else-if="expandable" class="size-3 shrink-0 text-zinc-400 transition-transform duration-150" :class="{ 'rotate-90': expanded }" />
		<span v-if="inset && !expandable" class="size-3 shrink-0" />
		<component :is="icon" v-if="icon" class="size-3.5 shrink-0 opacity-60" />
		<span class="truncate">{{ label }}</span>
		<span v-if="detail" class="min-w-0 truncate text-[11px] text-zinc-400">{{ detail }}</span>
		<span v-if="count !== undefined" class="ml-auto pl-2 text-[11px] text-zinc-400 tabular-nums">{{ count }}</span>
	</div>
	<div v-if="expandable && expanded" data-tree-children class="ml-2.5 border-l border-zinc-200 pl-1.5">
		<slot />
	</div>
</template>
