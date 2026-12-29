<script setup lang="ts">
	import { Eye, KeyRound, Link2, Table2 } from 'lucide-vue-next';
	import type { DiagramTable } from '../../../shared/ipc';
	import { CARD_WIDTH, HEADER_HEIGHT, ROW_HEIGHT } from './layout';

	/** `externals`: column → target in another schema (`billing.invoice.id`). */
	defineProps<{ table: DiagramTable; x: number; y: number; foreignKeys: Set<string>; externals?: Map<string, string>; selected: boolean; dimmed: boolean }>();
	defineEmits<{ dragStart: [event: PointerEvent]; select: []; open: []; menu: [event: MouseEvent]; hover: [hovering: boolean] }>();
</script>

<template>
	<div
		class="absolute rounded-xl border bg-white shadow-[0_1px_2px_rgb(0_0_0/0.04),0_4px_12px_rgb(0_0_0/0.04)] transition-[opacity,border-color] duration-150"
		:class="[selected ? 'border-zinc-500 ring-2 ring-zinc-900/10' : 'border-zinc-200', dimmed ? 'opacity-45' : '', table.kind === 'view' ? 'border-dashed' : '']"
		:style="{ left: `${x}px`, top: `${y}px`, width: `${CARD_WIDTH}px` }"
		@pointerenter="$emit('hover', true)"
		@pointerleave="$emit('hover', false)"
		@contextmenu.prevent.stop="$emit('menu', $event)"
		@dblclick.stop="$emit('open')"
	>
		<div
			class="flex cursor-grab items-center gap-2 rounded-t-xl border-b border-zinc-100 bg-zinc-50/80 px-3 active:cursor-grabbing"
			:style="{ height: `${HEADER_HEIGHT}px` }"
			@pointerdown.stop="$emit('dragStart', $event)"
			@click.stop="$emit('select')"
		>
			<component :is="table.kind === 'view' ? Eye : Table2" class="size-3.5 shrink-0 text-zinc-400" />
			<span class="truncate font-medium text-zinc-900">{{ table.name }}</span>
			<span class="ml-auto pl-2 text-[11px] text-zinc-400 tabular-nums">{{ table.columns.length }}</span>
		</div>
		<div class="pb-1.5">
			<div v-for="column in table.columns" :key="column.name" class="flex items-center gap-2 px-3 text-xs" :style="{ height: `${ROW_HEIGHT}px` }" :title="`${column.name} ${column.type}${column.nullable ? '' : ' not null'}`">
				<KeyRound v-if="column.pk" class="size-3 shrink-0 text-amber-500" />
				<Link2 v-else-if="foreignKeys.has(column.name)" class="size-3 shrink-0 text-zinc-500" />
				<span v-else class="size-3 shrink-0" />
				<span class="truncate" :class="column.pk ? 'font-medium text-zinc-900' : 'text-zinc-700'">{{ column.name }}</span>
				<span v-if="externals?.has(column.name)" class="ml-auto max-w-36 shrink-0 truncate font-mono text-[11px] text-sky-700" :title="`→ ${externals.get(column.name)} (${column.type})`">→ {{ externals.get(column.name) }}</span>
				<span v-else class="ml-auto max-w-28 shrink-0 truncate font-mono text-[11px] text-zinc-400">{{ column.type }}</span>
				<span class="w-6 shrink-0 text-right font-mono text-[10px] text-zinc-300">{{ column.nullable ? 'null' : '' }}</span>
			</div>
		</div>
	</div>
</template>
