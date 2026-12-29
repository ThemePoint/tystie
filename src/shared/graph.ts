/**
 * Graph results (Neo4j, Memgraph): the nodes and relationships a Cypher result holds, besides its rows,
 * for the console's graph and JSON views. Values are plain JSON: integers beyond 2^53, temporal values
 * and points as text or small objects (see main/drivers/neo4j).
 */

export interface GraphNode {
	/** elementId (Neo4j 5) or the numeric id as text. */
	id: string;
	labels: string[];
	properties: Record<string, unknown>;
}

export interface GraphRelationship {
	id: string;
	type: string;
	/** Ids of the start and end node. */
	start: string;
	end: string;
	properties: Record<string, unknown>;
}

export interface GraphResult {
	nodes: GraphNode[];
	relationships: GraphRelationship[];
	/** The rows as JSON objects (column → value), for the JSON view. */
	records: Record<string, unknown>[];
	/** More nodes were in the result than are kept for the graph (GRAPH_NODES_MAX). */
	truncated?: boolean;
}

/** Nodes kept for the graph view at most; a force layout gets slow and unreadable beyond. */
export const GRAPH_NODES_MAX = 500;

/** A value of the graph as JSON, for the JSON view and properties panel. */
export function graphJson(value: unknown): string {
	return JSON.stringify(value, null, 2) ?? 'null';
}

/** The property that names a node best: `name`, `title`, … else the first text property, else the label. */
export function captionOf(node: GraphNode): string {
	const props = node.properties;
	for (const key of ['name', 'title', 'caption', 'label', 'username', 'email', 'code', 'id', 'key', 'uid']) {
		const v = props[key];
		if (typeof v === 'string' || typeof v === 'number') return String(v);
	}
	const text = Object.values(props).find(v => typeof v === 'string' && v.length <= 40);
	return typeof text === 'string' ? text : (node.labels[0] ?? '');
}
