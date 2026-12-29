import dagre from '@dagrejs/dagre';
import type { DiagramLayout, DiagramTable, SchemaDiagram } from '../../../shared/ipc';

export const CARD_WIDTH = 264;
export const HEADER_HEIGHT = 36;
export const ROW_HEIGHT = 26;
const PADDING_BOTTOM = 6;
const GAP = 48;

export const cardHeight = (table: DiagramTable): number => HEADER_HEIGHT + table.columns.length * ROW_HEIGHT + PADDING_BOTTOM;

/** Relations whose both ends are drawn (same schema, both tables present). */
export function drawableRelations(diagram: SchemaDiagram, schema: string): SchemaDiagram['relations'] {
	const names = new Set(diagram.tables.map(t => t.name));
	return diagram.relations.filter(r => r.toSchema === schema && names.has(r.from) && names.has(r.to));
}

/**
 * Positions for every table: related tables flow left to right (dagre, referencing → referenced),
 * tables without relations are packed in a grid below them. Saved positions win.
 */
export function layoutDiagram(diagram: SchemaDiagram, schema: string, saved: DiagramLayout = {}): DiagramLayout {
	const relations = drawableRelations(diagram, schema).filter(r => r.from !== r.to);
	const related = new Set(relations.flatMap(r => [r.from, r.to]));
	const positions: DiagramLayout = {};

	let bottom = 0;
	if (related.size > 0) {
		const g = new dagre.graphlib.Graph({ multigraph: true });
		g.setGraph({ rankdir: 'RL', nodesep: 32, ranksep: 120, marginx: 0, marginy: 0 });
		g.setDefaultEdgeLabel(() => ({}));
		for (const table of diagram.tables) if (related.has(table.name)) g.setNode(table.name, { width: CARD_WIDTH, height: cardHeight(table) });
		relations.forEach((r, i) => g.setEdge(r.from, r.to, {}, `e${i}`));
		dagre.layout(g);
		for (const name of g.nodes()) {
			const node = g.node(name);
			positions[name] = { x: Math.round(node.x - node.width / 2), y: Math.round(node.y - node.height / 2) };
			bottom = Math.max(bottom, node.y + node.height / 2);
		}
	}

	// The rest in rows as wide as the related part (at least four cards), shortest cards first.
	const rest = diagram.tables.filter(t => !related.has(t.name));
	const width = Math.max(4 * (CARD_WIDTH + GAP), ...Object.values(positions).map(p => p.x + CARD_WIDTH + GAP));
	const perRow = Math.max(1, Math.floor(width / (CARD_WIDTH + GAP)));
	let y = related.size > 0 ? bottom + GAP * 2 : 0;
	for (let i = 0; i < rest.length; i += perRow) {
		const row = rest.slice(i, i + perRow);
		row.forEach((table, j) => (positions[table.name] = { x: j * (CARD_WIDTH + GAP), y }));
		y += Math.max(...row.map(cardHeight)) + GAP;
	}

	for (const [name, position] of Object.entries(saved)) if (positions[name]) positions[name] = position;
	return positions;
}
