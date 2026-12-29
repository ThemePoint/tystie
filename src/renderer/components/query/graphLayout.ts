import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type Simulation, type SimulationLinkDatum, type SimulationNodeDatum } from 'd3-force';
import type { GraphNode, GraphRelationship } from '../../../shared/graph';
import '../boards/boardPalette.css';

/**
 * Geometry of the console's graph view: a d3 force layout of the result's nodes and relationships,
 * curved edges where two nodes are linked more than once, and one colour per label from the Views'
 * series palette (boardPalette.css), in the order the labels first appear.
 */

export const NODE_RADIUS = 22;
/** Space between parallel edges of the same two nodes. */
const PARALLEL_GAP = 26;
const COLORS = 8;

export interface SimNode extends SimulationNodeDatum {
	id: string;
	node: GraphNode;
}
export interface SimLink extends SimulationLinkDatum<SimNode> {
	id: string;
	rel: GraphRelationship;
	/** Bend of the edge in px, perpendicular to it (0: straight). */
	bend: number;
	/** Index among the loops of one node. */
	loop: number;
}

/** Colour slots per label, kept for the view's lifetime so a label keeps its colour after expanding. */
export class LabelColors {
	private slots: Map<string, number> = new Map();
	slot(labels: string[]): number {
		const label = labels[0] ?? '';
		let slot = this.slots.get(label);
		if (slot === undefined) {
			slot = this.slots.size % COLORS;
			this.slots.set(label, slot);
		}
		return slot;
	}
	color(labels: string[]): string {
		return labels.length ? `var(--series-${this.slot(labels) + 1})` : 'var(--series-other)';
	}
}

/** Bends for relationships between the same two nodes, so none lies on another. */
export function assignBends(links: SimLink[]): void {
	const groups = new Map<string, SimLink[]>();
	for (const l of links) {
		const a = l.rel.start;
		const b = l.rel.end;
		const key = a < b ? `${a}|${b}` : `${b}|${a}`;
		(groups.get(key) ?? groups.set(key, []).get(key)!).push(l);
	}
	for (const group of groups.values()) {
		group.forEach((l, i) => {
			if (l.rel.start === l.rel.end) {
				l.bend = 0;
				l.loop = i;
				return;
			}
			const offset = (i - (group.length - 1) / 2) * PARALLEL_GAP;
			// The bend is measured against one direction, so A→B and B→A curve to opposite sides.
			l.bend = l.rel.start < l.rel.end ? offset : -offset;
			l.loop = 0;
		});
	}
}

/** `aspect`: width / height of the view, so the layout spreads the way the view is shaped (wide under a console). */
export function createSimulation(nodes: SimNode[], links: SimLink[], aspect: number): Simulation<SimNode, SimLink> {
	const wide = Math.min(4, Math.max(0.5, aspect || 1.6));
	return forceSimulation<SimNode, SimLink>(nodes)
		.force(
			'link',
			forceLink<SimNode, SimLink>(links)
				.id(n => n.id)
				.distance(120)
				.strength(0.6),
		)
		.force('charge', forceManyBody<SimNode>().strength(-600).distanceMax(700))
		.force('collide', forceCollide<SimNode>(NODE_RADIUS + 10))
		.force('x', forceX<SimNode>(0).strength(0.02 / Math.sqrt(wide)))
		.force('y', forceY<SimNode>(0).strength(0.05 * Math.sqrt(wide)))
		.stop();
}

export interface EdgeShape {
	path: string;
	/** Where the type label sits, and its angle (kept upright). */
	labelX: number;
	labelY: number;
	angle: number;
}

/** The path of an edge from border to border (the arrow head ends at the target's border). */
export function edgeShape(link: SimLink): EdgeShape | null {
	const s = link.source as SimNode;
	const t = link.target as SimNode;
	if (s.x === undefined || s.y === undefined || t.x === undefined || t.y === undefined) return null;
	const r = NODE_RADIUS;
	if (s === t) {
		// A loop above the node, larger for each further one.
		const size = 34 + link.loop * 14;
		const x1 = s.x - r * 0.5;
		const y1 = s.y - r * 0.87;
		const x2 = s.x + r * 0.5;
		const y2 = s.y - r * 0.87;
		return { path: `M${x1},${y1} C${s.x - size},${s.y - r - size * 1.4} ${s.x + size},${s.y - r - size * 1.4} ${x2},${y2}`, labelX: s.x, labelY: s.y - r - size * 1.05 - 4, angle: 0 };
	}
	const dx = t.x - s.x;
	const dy = t.y - s.y;
	const dist = Math.hypot(dx, dy) || 1;
	const nx = -dy / dist;
	const ny = dx / dist;
	// Control point of a quadratic curve; its midpoint is half the bend away from the straight line.
	const cx = (s.x + t.x) / 2 + nx * link.bend * 2;
	const cy = (s.y + t.y) / 2 + ny * link.bend * 2;
	const toward = (fx: number, fy: number, tx: number, ty: number, by: number): [number, number] => {
		const d = Math.hypot(tx - fx, ty - fy) || 1;
		return [fx + ((tx - fx) / d) * by, fy + ((ty - fy) / d) * by];
	};
	const [sx, sy] = toward(s.x, s.y, cx, cy, r);
	const [ex, ey] = toward(t.x, t.y, cx, cy, r + 1);
	const labelX = 0.25 * sx + 0.5 * cx + 0.25 * ex;
	const labelY = 0.25 * sy + 0.5 * cy + 0.25 * ey;
	let angle = (Math.atan2(ey - sy, ex - sx) * 180) / Math.PI;
	if (angle > 90) angle -= 180;
	else if (angle < -90) angle += 180;
	const path = link.bend ? `M${sx},${sy} Q${cx},${cy} ${ex},${ey}` : `M${sx},${sy} L${ex},${ey}`;
	return { path, labelX, labelY, angle };
}

/** Text that fits into a node: the first characters of the caption. */
export const shortCaption = (text: string, max: number = 9): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The bounding box of the nodes, for fitting them into the view. */
export function boundsOf(nodes: SimNode[]): { x: number; y: number; width: number; height: number } | null {
	if (!nodes.length) return null;
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const n of nodes) {
		minX = Math.min(minX, n.x ?? 0);
		minY = Math.min(minY, n.y ?? 0);
		maxX = Math.max(maxX, n.x ?? 0);
		maxY = Math.max(maxY, n.y ?? 0);
	}
	const pad = NODE_RADIUS + 30;
	return { x: minX - pad, y: minY - pad, width: maxX - minX + pad * 2, height: maxY - minY + pad * 2 };
}

/** A property value as text for the panel: strings as they are, everything else as JSON. */
export const valueText = (value: unknown): string => (typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? 'null'));
