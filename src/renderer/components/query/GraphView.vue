<script setup lang="ts">
	import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Maximize, Minus, Plus } from 'lucide-vue-next';
	import type { Simulation } from 'd3-force';
	import type { Connection } from '../../../shared/ipc';
	import { GRAPH_NODES_MAX, captionOf, type GraphNode, type GraphRelationship, type GraphResult } from '../../../shared/graph';
	import { formatCount } from '../../format';
	import { cleanError } from './useStatementRunner';
	import { LabelColors, NODE_RADIUS, assignBends, boundsOf, createSimulation, edgeShape, shortCaption, type SimLink, type SimNode } from './graphLayout';
	import GraphPanel, { type GraphSelection } from './GraphPanel.vue';

	/**
	 * A Cypher result as a graph: nodes and relationships in a force layout, panned by dragging the
	 * background and zoomed with the wheel. A click shows a node's or relationship's properties in the side
	 * panel, a double-click loads the node's neighbours (at most EXPAND_MAX, one bounded read).
	 */
	const props = defineProps<{ connection: Connection; graph: GraphResult; schema?: string; connected: boolean }>();
	const { t } = useI18n();

	/** Neighbours loaded at most per expansion. */
	const EXPAND_MAX = 100;
	const uid = `g${Math.random().toString(36).slice(2, 8)}`;

	const area = ref<HTMLElement | null>(null);
	const svg = ref<SVGSVGElement | null>(null);
	const size = reactive({ width: 0, height: 0 });
	const view = reactive({ x: 0, y: 0, k: 1 });
	/** Bumped on every tick: the template reads positions from the simulation's own objects. */
	const frame = ref<number>(0);

	const nodes = shallowRef<SimNode[]>([]);
	const links = shallowRef<SimLink[]>([]);
	const colors = new LabelColors();
	let simulation: Simulation<SimNode, SimLink> | null = null;
	const truncated = ref<boolean>(false);

	const selected = shallowRef<GraphSelection | null>(null);
	const status = ref<string>('');
	const failed = ref<boolean>(false);
	const expanding = ref<boolean>(false);

	function rebuild(fresh: boolean): void {
		simulation?.stop();
		assignBends(links.value);
		simulation = createSimulation(nodes.value, links.value, size.height ? size.width / size.height : 0);
		simulation.on('tick', () => frame.value++);
		if (fresh) {
			// Settle before the first paint, so the graph doesn't fly in.
			const ticks = Math.min(300, Math.ceil(Math.log(simulation.alphaMin()) / Math.log(1 - simulation.alphaDecay())));
			simulation.tick(ticks);
			frame.value++;
			fit();
		} else simulation.alpha(0.5).restart();
	}

	function load(graph: GraphResult): void {
		nodes.value = graph.nodes.map(node => ({ id: node.id, node }));
		const ids = new Set(nodes.value.map(n => n.id));
		links.value = graph.relationships.filter(r => ids.has(r.start) && ids.has(r.end)).map(rel => ({ id: rel.id, rel, source: rel.start, target: rel.end, bend: 0, loop: 0 }));
		truncated.value = !!graph.truncated;
		selected.value = null;
		status.value = '';
		rebuild(true);
	}
	watch(
		() => props.graph,
		g => load(g),
	);

	// ---- view: pan, zoom, fit ----
	function fit(): void {
		const box = boundsOf(nodes.value);
		if (!box || !size.width || !size.height) return;
		const k = Math.min(1.4, Math.max(0.1, Math.min(size.width / box.width, size.height / box.height)));
		view.k = k;
		view.x = size.width / 2 - (box.x + box.width / 2) * k;
		view.y = size.height / 2 - (box.y + box.height / 2) * k;
	}
	function zoomAt(factor: number, px: number = size.width / 2, py: number = size.height / 2): void {
		const k = Math.min(4, Math.max(0.1, view.k * factor));
		view.x = px - ((px - view.x) * k) / view.k;
		view.y = py - ((py - view.y) * k) / view.k;
		view.k = k;
	}
	function onWheel(event: WheelEvent): void {
		const box = svg.value?.getBoundingClientRect();
		if (!box) return;
		zoomAt(Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002)), event.clientX - box.left, event.clientY - box.top);
	}

	let observer: ResizeObserver | null = null;
	onMounted(() => {
		observer = new ResizeObserver(([entry]) => {
			const first = !size.width;
			size.width = entry.contentRect.width;
			size.height = entry.contentRect.height;
			if (first) fit();
		});
		if (area.value) {
			const box = area.value.getBoundingClientRect();
			size.width = box.width;
			size.height = box.height;
			observer.observe(area.value);
		}
		load(props.graph);
	});
	onBeforeUnmount(() => {
		observer?.disconnect();
		simulation?.stop();
	});

	// ---- pointer: drag nodes, pan the background ----
	type Drag = { kind: 'node'; node: SimNode; startX: number; startY: number; moved: boolean } | { kind: 'pan'; startX: number; startY: number; x: number; y: number; moved: boolean };
	let drag: Drag | null = null;
	/** The background is being dragged (for the cursor). */
	const panning = ref<boolean>(false);
	const toGraph = (event: PointerEvent): [number, number] => {
		const box = svg.value!.getBoundingClientRect();
		return [(event.clientX - box.left - view.x) / view.k, (event.clientY - box.top - view.y) / view.k];
	};
	function nodeDown(event: PointerEvent, node: SimNode): void {
		if (event.button !== 0) return;
		(event.currentTarget as Element).setPointerCapture(event.pointerId);
		drag = { kind: 'node', node, startX: event.clientX, startY: event.clientY, moved: false };
	}
	function backgroundDown(event: PointerEvent): void {
		if (event.button !== 0) return;
		(event.currentTarget as Element).setPointerCapture(event.pointerId);
		drag = { kind: 'pan', startX: event.clientX, startY: event.clientY, x: view.x, y: view.y, moved: false };
		panning.value = true;
	}
	function pointerMove(event: PointerEvent): void {
		if (!drag) return;
		const far = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 3;
		if (!drag.moved && !far) return;
		drag.moved = true;
		if (drag.kind === 'pan') {
			view.x = drag.x + event.clientX - drag.startX;
			view.y = drag.y + event.clientY - drag.startY;
			return;
		}
		const [x, y] = toGraph(event);
		drag.node.fx = x;
		drag.node.fy = y;
		simulation?.alphaTarget(0.25).restart();
	}
	function pointerUp(): void {
		if (drag?.kind === 'node' && drag.moved) {
			// The node stays where it was dropped, the others settle around it.
			simulation?.alphaTarget(0);
		} else if (drag?.kind === 'node') select({ kind: 'node', node: drag.node.node });
		drag = null;
		panning.value = false;
	}

	// ---- selection and expanding ----
	function select(next: GraphSelection): void {
		selected.value = next;
	}
	const selectedId = computed(() => (selected.value?.kind === 'node' ? selected.value.node.id : selected.value?.kind === 'relationship' ? selected.value.rel.id : null));
	const nodeById = (id: string): GraphNode | undefined => nodes.value.find(n => n.id === id)?.node;

	/** Ids of Neo4j 5 are elementIds; Memgraph and Neo4j 4 have numeric ids. */
	const expandCypher = (id: string): string => `MATCH (n)-[r]-(m) WHERE ${props.connection.engine === 'memgraph' || /^\d+$/.test(id) ? 'id(n) = toInteger($id)' : 'elementId(n) = $id'} RETURN n, r, m LIMIT ${EXPAND_MAX}`;

	async function expand(node: GraphNode): Promise<void> {
		if (expanding.value) return;
		failed.value = false;
		if (!props.connected) {
			status.value = t('graph.view.notConnected');
			return;
		}
		if (nodes.value.length >= GRAPH_NODES_MAX) {
			status.value = t('graph.view.truncated', { n: formatCount(GRAPH_NODES_MAX) });
			return;
		}
		expanding.value = true;
		status.value = t('graph.view.expanding');
		try {
			const result = await window.api.connections.query(props.connection.id, expandCypher(node.id), EXPAND_MAX, props.schema, { $id: { type: 'text', value: node.id } });
			const found = result.graph;
			const origin = nodes.value.find(n => n.id === node.id);
			const known = new Set(nodes.value.map(n => n.id));
			const added: SimNode[] = [];
			for (const n of found?.nodes ?? []) {
				if (known.has(n.id) || known.size >= GRAPH_NODES_MAX) continue;
				known.add(n.id);
				// New neighbours start around the node they belong to.
				const angle = Math.random() * Math.PI * 2;
				added.push({ id: n.id, node: n, x: (origin?.x ?? 0) + Math.cos(angle) * 60, y: (origin?.y ?? 0) + Math.sin(angle) * 60 });
			}
			const linked = new Set(links.value.map(l => l.id));
			const newLinks: SimLink[] = (found?.relationships ?? [])
				.filter((r: GraphRelationship) => !linked.has(r.id) && known.has(r.start) && known.has(r.end))
				.map(rel => ({ id: rel.id, rel, source: rel.start, target: rel.end, bend: 0, loop: 0 }));
			nodes.value = [...nodes.value, ...added];
			links.value = [...links.value, ...newLinks];
			rebuild(false);
			const limited = (found?.nodes.length ?? 0) >= EXPAND_MAX || result.truncated;
			status.value = `${t('graph.view.expanded', { n: added.length }, added.length)}${limited ? `. ${t('graph.view.expandLimit', { n: EXPAND_MAX })}` : ''}`;
		} catch (err) {
			failed.value = true;
			status.value = t('graph.view.expandFailed', { message: cleanError(err) });
		} finally {
			expanding.value = false;
		}
	}

	// ---- drawing ----
	const edges = computed(() => {
		void frame.value;
		return links.value.map(l => ({ link: l, shape: edgeShape(l) }));
	});
	const drawn = computed(() => {
		void frame.value;
		return nodes.value.map(n => ({ sim: n, x: n.x ?? 0, y: n.y ?? 0, color: colors.color(n.node.labels), caption: shortCaption(captionOf(n.node)) }));
	});
	/** Labels in the result with their colours and counts, for the legend. */
	const legend = computed(() => {
		const counts = new Map<string, number>();
		for (const n of nodes.value) {
			const label = n.node.labels[0] ?? '';
			counts.set(label, (counts.get(label) ?? 0) + 1);
		}
		return [...counts].map(([label, count]) => ({ label, count, color: colors.color(label ? [label] : []) }));
	});
	const counts = computed(() => t('graph.view.counts', { nodes: formatCount(nodes.value.length), relationships: formatCount(links.value.length) }));
</script>

<template>
	<div class="flex h-full min-h-0 bg-white" data-testid="graph-view">
		<div ref="area" class="graph-area relative min-w-0 flex-1 overflow-hidden">
			<p v-if="!nodes.length" class="absolute inset-0 grid place-items-center px-6 text-center text-xs text-zinc-400">{{ t('graph.view.empty') }}</p>
			<svg
				v-else
				ref="svg"
				class="absolute inset-0 size-full touch-none select-none"
				:class="panning ? 'cursor-grabbing' : 'cursor-grab'"
				role="img"
				:aria-label="t('graph.view.label')"
				@pointerdown.self="backgroundDown"
				@pointermove="pointerMove"
				@pointerup="pointerUp"
				@pointercancel="pointerUp"
				@wheel.prevent="onWheel"
			>
				<defs>
					<marker :id="`${uid}-arrow`" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
						<path d="M0,1 L9,5 L0,9 z" class="arrow" />
					</marker>
					<marker :id="`${uid}-arrow-on`" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
						<path d="M0,1 L9,5 L0,9 z" class="arrow on" />
					</marker>
				</defs>
				<g :transform="`translate(${view.x},${view.y}) scale(${view.k})`">
					<g v-for="e in edges" :key="e.link.id" class="edge" :class="{ on: selectedId === e.link.id }" @click.stop="select({ kind: 'relationship', rel: e.link.rel })">
						<template v-if="e.shape">
							<path :d="e.shape.path" class="hit" />
							<path :d="e.shape.path" class="line" :marker-end="`url(#${uid}-arrow${selectedId === e.link.id ? '-on' : ''})`" />
							<text :x="e.shape.labelX" :y="e.shape.labelY" :transform="`rotate(${e.shape.angle} ${e.shape.labelX} ${e.shape.labelY})`" dy="-3" class="type">{{ e.link.rel.type }}</text>
						</template>
					</g>
					<g
						v-for="n in drawn"
						:key="n.sim.id"
						class="node"
						:class="{ on: selectedId === n.sim.id }"
						:transform="`translate(${n.x},${n.y})`"
						:style="{ '--node': n.color }"
						data-testid="graph-node"
						@pointerdown.stop="nodeDown($event, n.sim)"
						@dblclick.stop="expand(n.sim.node)"
					>
						<circle :r="NODE_RADIUS + 4" class="ring" />
						<circle :r="NODE_RADIUS" class="body" />
						<text class="caption" dy="0.35em">{{ n.caption }}</text>
					</g>
				</g>
			</svg>

			<!-- Legend top left, tools top right, counts and status bottom left -->
			<div v-if="nodes.length" class="pointer-events-none absolute top-2 left-2 flex max-w-[70%] flex-wrap gap-1">
				<span v-for="l in legend" :key="l.label" class="legend" :style="{ '--node': l.color }">
					<span class="size-2 shrink-0 rounded-full bg-(--node)" />
					<span class="truncate">{{ l.label || '—' }}</span>
					<span class="text-zinc-400 tabular-nums">{{ formatCount(l.count) }}</span>
				</span>
			</div>
			<div v-if="nodes.length" class="absolute top-2 right-2 flex flex-col gap-0.5 rounded-md border border-zinc-200 bg-white p-0.5 shadow-xs">
				<button type="button" class="tool" :title="t('graph.view.zoomIn')" @click="zoomAt(1.25)"><Plus class="size-3.5" /></button>
				<button type="button" class="tool" :title="t('graph.view.zoomOut')" @click="zoomAt(0.8)"><Minus class="size-3.5" /></button>
				<button type="button" class="tool" :title="t('graph.view.fit')" @click="fit"><Maximize class="size-3.5" /></button>
			</div>
			<div v-if="nodes.length" class="pointer-events-none absolute right-2 bottom-2 left-2 flex items-end gap-3 text-[11px] text-zinc-400">
				<span class="shrink-0 tabular-nums">{{ counts }}</span>
				<span v-if="truncated" class="shrink-0 text-amber-600">{{ t('graph.view.truncated', { n: formatCount(GRAPH_NODES_MAX) }) }}</span>
				<span v-if="status" class="min-w-0 truncate" :class="failed ? 'text-danger' : 'text-zinc-500'" data-selectable>{{ status }}</span>
				<span v-else class="min-w-0 truncate">{{ t('graph.view.hint') }}</span>
			</div>
		</div>
		<GraphPanel v-if="selected" :selection="selected" :area="area" :colors="colors" :node-by-id="nodeById" :can-expand="connected && !expanding" @select="select" @expand="expand" @close="selected = null" />
	</div>
</template>

<style scoped>
	@reference '../../style.css';

	.tool {
		@apply grid size-6 place-items-center rounded text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900;
	}
	.legend {
		@apply flex h-5 max-w-48 items-center gap-1.5 rounded border border-zinc-200 bg-white/90 px-1.5 text-[11px] text-zinc-600;
	}
	.edge {
		cursor: pointer;
	}
	.edge .hit {
		fill: none;
		stroke: transparent;
		stroke-width: 10;
	}
	.edge .line {
		fill: none;
		stroke: var(--color-zinc-300);
		stroke-width: 1.25;
	}
	.edge:hover .line {
		stroke: var(--color-zinc-400);
	}
	.edge.on .line {
		stroke: var(--color-zinc-700);
		stroke-width: 1.75;
	}
	.arrow {
		fill: var(--color-zinc-300);
	}
	.arrow.on {
		fill: var(--color-zinc-700);
	}
	.edge .type {
		font-size: 9px;
		font-family: var(--font-mono);
		text-anchor: middle;
		fill: var(--color-zinc-500);
		paint-order: stroke;
		stroke: var(--color-white);
		stroke-width: 3px;
		stroke-linejoin: round;
	}
	.edge.on .type {
		fill: var(--color-zinc-800);
	}
	.node {
		cursor: pointer;
	}
	.node .body {
		fill: color-mix(in oklab, var(--node) 22%, var(--color-white));
		stroke: var(--node);
		stroke-width: 1.5;
	}
	.node:hover .body {
		fill: color-mix(in oklab, var(--node) 32%, var(--color-white));
	}
	.node .ring {
		fill: none;
		stroke: transparent;
		stroke-width: 2;
	}
	.node.on .ring {
		stroke: var(--color-zinc-800);
	}
	.node .caption {
		font-size: 10px;
		text-anchor: middle;
		fill: color-mix(in oklab, var(--node) 35%, var(--color-zinc-900));
		pointer-events: none;
	}
</style>
