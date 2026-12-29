<script setup lang="ts">
	import { computed, onBeforeUnmount, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Hand, Maximize, Minus, Plus } from 'lucide-vue-next';
	import type { DiagramLayout, DiagramTable, SchemaDiagram } from '../../../shared/ipc';
	import DiagramTableCard from './DiagramTableCard.vue';
	import { CARD_WIDTH, HEADER_HEIGHT, ROW_HEIGHT, cardHeight, drawableRelations } from './layout';

	const props = defineProps<{ diagram: SchemaDiagram; schema: string; positions: DiagramLayout; selected: string | null }>();
	const emit = defineEmits<{
		move: [table: string, x: number, y: number];
		moved: [table: string];
		select: [table: string | null];
		open: [table: string];
		tableMenu: [event: MouseEvent, table: string];
		backgroundMenu: [event: MouseEvent];
	}>();
	const { t } = useI18n();

	// ---- view: pan (x, y) and zoom (k); content coordinates × k + offset = screen ----
	const view = ref<{ x: number; y: number; k: number }>({ x: 24, y: 24, k: 1 });
	const viewport = ref<HTMLElement | null>(null);
	const hand = ref<boolean>(false);
	const MIN_ZOOM = 0.1;
	const MAX_ZOOM = 2;

	function zoomAt(factor: number, cx: number, cy: number): void {
		const { x, y, k } = view.value;
		const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k * factor));
		view.value = { k: next, x: cx - ((cx - x) * next) / k, y: cy - ((cy - y) * next) / k };
	}
	function zoomCenter(factor: number): void {
		const box = viewport.value?.getBoundingClientRect();
		if (box) zoomAt(factor, box.width / 2, box.height / 2);
	}
	function resetZoom(): void {
		zoomCenter(1 / view.value.k);
	}

	function onWheel(event: WheelEvent): void {
		const box = viewport.value!.getBoundingClientRect();
		// Pinch on a trackpad arrives as ctrl+wheel; ⌘+wheel zooms with a mouse.
		if (event.ctrlKey || event.metaKey) zoomAt(Math.exp(-event.deltaY * 0.01), event.clientX - box.left, event.clientY - box.top);
		else view.value = { ...view.value, x: view.value.x - event.deltaX, y: view.value.y - event.deltaY };
	}

	/** Bounding box of all cards, in content coordinates. */
	const bounds = computed(() => {
		const boxes = props.diagram.tables.map(table => ({ table, p: props.positions[table.name] })).filter(b => b.p);
		if (boxes.length === 0) return null;
		return {
			minX: Math.min(...boxes.map(b => b.p!.x)),
			minY: Math.min(...boxes.map(b => b.p!.y)),
			maxX: Math.max(...boxes.map(b => b.p!.x + CARD_WIDTH)),
			maxY: Math.max(...boxes.map(b => b.p!.y + cardHeight(b.table))),
		};
	});

	/** Shows every table (never zooming in beyond 100%). */
	function fit(): void {
		const box = viewport.value?.getBoundingClientRect();
		const b = bounds.value;
		if (!box || !b) return;
		const margin = 48;
		const k = Math.min(1, Math.max(MIN_ZOOM, Math.min((box.width - margin * 2) / (b.maxX - b.minX), (box.height - margin * 2) / (b.maxY - b.minY))));
		view.value = { k, x: (box.width - (b.maxX - b.minX) * k) / 2 - b.minX * k, y: Math.max(margin, (box.height - (b.maxY - b.minY) * k) / 2) - b.minY * k };
	}

	/** Centers one table at a readable zoom. */
	function focus(name: string): void {
		const box = viewport.value?.getBoundingClientRect();
		const p = props.positions[name];
		const table = props.diagram.tables.find(x => x.name === name);
		if (!box || !p || !table) return;
		const k = Math.max(view.value.k, 0.8);
		view.value = { k, x: box.width / 2 - (p.x + CARD_WIDTH / 2) * k, y: box.height / 2 - (p.y + Math.min(cardHeight(table), box.height / k / 2) / 2) * k };
	}
	defineExpose({ fit, focus });

	// ---- dragging: background pans, a card's header moves the card ----
	let stop: (() => void) | null = null;
	function track(event: PointerEvent, move: (dx: number, dy: number) => void, done?: () => void): void {
		const startX = event.clientX;
		const startY = event.clientY;
		const onMove = (e: PointerEvent): void => move(e.clientX - startX, e.clientY - startY);
		const onUp = (): void => {
			stop?.();
			done?.();
		};
		stop = () => {
			window.removeEventListener('pointermove', onMove);
			window.removeEventListener('pointerup', onUp);
			stop = null;
		};
		window.addEventListener('pointermove', onMove);
		window.addEventListener('pointerup', onUp);
	}
	onBeforeUnmount(() => stop?.());

	const panning = ref<boolean>(false);
	function startPan(event: PointerEvent): void {
		if (event.button !== 0) return;
		const start = { ...view.value };
		let moved = false;
		panning.value = true;
		track(
			event,
			(dx, dy) => {
				moved ||= Math.abs(dx) + Math.abs(dy) > 3;
				view.value = { ...start, x: start.x + dx, y: start.y + dy };
			},
			() => {
				panning.value = false;
				if (!moved) emit('select', null);
			},
		);
	}
	function startCardDrag(event: PointerEvent, name: string): void {
		if (event.button !== 0) return;
		if (hand.value) return startPan(event);
		const start = { ...props.positions[name] };
		const k = view.value.k;
		emit('select', name);
		track(
			event,
			(dx, dy) => emit('move', name, Math.round(start.x + dx / k), Math.round(start.y + dy / k)),
			() => emit('moved', name),
		);
	}

	// ---- relations ----
	const hovered = ref<string | null>(null);
	const active = computed(() => hovered.value ?? props.selected);
	/** The dotted background: fixed to the window, the same at every zoom level and position. */
	const dotGrid = { backgroundImage: 'radial-gradient(circle, color-mix(in oklab, var(--color-zinc-300) 55%, transparent) 1px, transparent 1.2px)', backgroundSize: '12px 12px' };
	const relations = computed(() => drawableRelations(props.diagram, props.schema));
	const tablesByName = computed(() => new Map(props.diagram.tables.map(table => [table.name, table])));
	const foreignKeys = computed(() => {
		const map = new Map<string, Set<string>>();
		for (const r of props.diagram.relations) map.set(r.from, new Set([...(map.get(r.from) ?? []), ...r.fromColumns]));
		return map;
	});
	/** Foreign keys into other schemas: not drawn as lines, named on the column instead. */
	const externals = computed(() => {
		const map = new Map<string, Map<string, string>>();
		for (const r of props.diagram.relations) {
			if (r.toSchema === props.schema) continue;
			const columns = map.get(r.from) ?? new Map<string, string>();
			r.fromColumns.forEach((c, i) => columns.set(c, `${r.toSchema}.${r.to}${r.toColumns[i] ? `.${r.toColumns[i]}` : ''}`));
			map.set(r.from, columns);
		}
		return map;
	});
	const neighbours = computed(() => {
		const name = active.value;
		if (!name) return null;
		return new Set([name, ...relations.value.filter(r => r.from === name || r.to === name).flatMap(r => [r.from, r.to])]);
	});

	function anchorY(table: DiagramTable, y: number, column: string | undefined): number {
		const index = table.columns.findIndex(c => c.name === column);
		return index < 0 ? y + HEADER_HEIGHT / 2 : y + HEADER_HEIGHT + index * ROW_HEIGHT + ROW_HEIGHT / 2;
	}

	/** One curve per foreign key, from the referencing column to the referenced one. */
	const edges = computed(() =>
		relations.value.flatMap((r, i) => {
			const from = tablesByName.value.get(r.from);
			const to = tablesByName.value.get(r.to);
			const s = props.positions[r.from];
			const e = props.positions[r.to];
			if (!from || !to || !s || !e) return [];
			const y1 = anchorY(from, s.y, r.fromColumns[0]);
			const y2 = anchorY(to, e.y, r.toColumns[0]);
			let x1: number;
			let x2: number;
			let path: string;
			if (r.from === r.to) {
				x1 = x2 = s.x + CARD_WIDTH;
				path = `M ${x1} ${y1} C ${x1 + 56} ${y1}, ${x2 + 56} ${y2}, ${x2} ${y2}`;
			} else if (s.x + CARD_WIDTH + 24 <= e.x || e.x + CARD_WIDTH + 24 <= s.x) {
				const rightward = s.x < e.x;
				x1 = rightward ? s.x + CARD_WIDTH : s.x;
				x2 = rightward ? e.x : e.x + CARD_WIDTH;
				const c = Math.max(40, Math.abs(x2 - x1) / 2) * (rightward ? 1 : -1);
				path = `M ${x1} ${y1} C ${x1 + c} ${y1}, ${x2 - c} ${y2}, ${x2} ${y2}`;
			} else {
				// Stacked cards: leave and enter on the right side.
				x1 = s.x + CARD_WIDTH;
				x2 = e.x + CARD_WIDTH;
				const c = Math.max(x1, x2) + 56;
				path = `M ${x1} ${y1} C ${c} ${y1}, ${c} ${y2}, ${x2} ${y2}`;
			}
			const highlighted = !!active.value && (r.from === active.value || r.to === active.value);
			return [{ key: `${r.from}.${r.name}.${i}`, path, x1, y1, x2, y2, highlighted, title: `${r.from}.${r.fromColumns.join(', ')} → ${r.to}.${r.toColumns.join(', ')}` }];
		}),
	);
</script>

<template>
	<div
		ref="viewport"
		class="relative h-full overflow-hidden bg-zinc-50/60 select-none"
		:class="hand || panning ? 'cursor-grab' : ''"
		:style="dotGrid"
		@wheel.prevent="onWheel"
		@pointerdown="startPan"
		@contextmenu.prevent="emit('backgroundMenu', $event)"
	>
		<div class="absolute top-0 left-0 origin-top-left" :style="{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }">
			<svg class="pointer-events-none absolute top-0 left-0 overflow-visible" width="1" height="1">
				<g v-for="edge in edges" :key="edge.key" :class="edge.highlighted ? 'text-zinc-800' : active ? 'text-zinc-300' : 'text-zinc-400'">
					<title>{{ edge.title }}</title>
					<path :d="edge.path" fill="none" stroke="currentColor" :stroke-width="edge.highlighted ? 1.6 : 1.2" />
					<circle :cx="edge.x1" :cy="edge.y1" r="3" fill="white" stroke="currentColor" stroke-width="1.2" />
					<circle :cx="edge.x2" :cy="edge.y2" r="3" fill="currentColor" />
				</g>
			</svg>
			<div :class="hand ? 'pointer-events-none' : ''">
				<DiagramTableCard
					v-for="table in diagram.tables"
					:key="table.name"
					:table="table"
					:x="positions[table.name]?.x ?? 0"
					:y="positions[table.name]?.y ?? 0"
					:foreign-keys="foreignKeys.get(table.name) ?? new Set()"
					:externals="externals.get(table.name)"
					:selected="selected === table.name"
					:dimmed="!!neighbours && !neighbours.has(table.name)"
					@pointerdown.stop
					@drag-start="startCardDrag($event, table.name)"
					@select="emit('select', table.name)"
					@open="emit('open', table.name)"
					@menu="emit('tableMenu', $event, table.name)"
					@hover="hovering => (hovered = hovering ? table.name : hovered === table.name ? null : hovered)"
				/>
			</div>
		</div>

		<div class="absolute bottom-4 left-4 flex h-9 items-center gap-0.5 rounded-lg border border-zinc-200 bg-white px-1 shadow-sm" @pointerdown.stop @wheel.stop>
			<button type="button" class="control" :title="t('diagram.zoomIn')" @click="zoomCenter(1.2)"><Plus class="size-4" /></button>
			<button type="button" class="h-7 w-12 rounded-md text-xs text-zinc-600 tabular-nums hover:bg-zinc-100" :title="t('diagram.zoomReset')" @click="resetZoom">{{ Math.round(view.k * 100) }}%</button>
			<button type="button" class="control" :title="t('diagram.zoomOut')" @click="zoomCenter(1 / 1.2)"><Minus class="size-4" /></button>
			<span class="mx-1 h-4 w-px bg-zinc-200" />
			<button type="button" class="control" :title="t('diagram.fit')" @click="fit"><Maximize class="size-4" /></button>
			<button type="button" class="control" :class="hand ? 'bg-zinc-100 text-zinc-900' : ''" :title="t('diagram.hand')" :aria-pressed="hand" @click="hand = !hand"><Hand class="size-4" /></button>
		</div>
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.control {
		@apply grid size-7 place-items-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900;
	}
</style>
