/** Neo4j and Memgraph: the Cypher console's graph and JSON views, label pages and placeholders. */
const graphEn = {
	consolePlaceholder: 'Cypher, e.g. MATCH (p:Person)-[r:KNOWS]->(f) RETURN p, r, f LIMIT 25. Parameters are written $name. ⌘↩ runs the statement at the cursor or the selection, ⇧⌘↩ all of them.',
	wherePlaceholder: "e.g. n.name STARTS WITH 'A' and n.born > 1980",
	whereRelationshipPlaceholder: 'e.g. r.since > 2015',
	orderPlaceholder: 'e.g. n.name or born desc',
	views: {
		table: 'Table',
		graph: 'Graph',
		json: 'JSON',
	},
	view: {
		label: 'Graph',
		empty: 'The result has no nodes. Return nodes, relationships or paths to see them as a graph.',
		truncated: 'Showing the first {n} nodes',
		counts: '{nodes} nodes · {relationships} relationships',
		fit: 'Fit to view',
		zoomIn: 'Zoom in',
		zoomOut: 'Zoom out',
		hint: 'Click a node for its properties. Double-click to expand its neighbours.',
		expanding: 'Loading neighbours …',
		expandFailed: 'Could not load the neighbours: {message}',
		expanded: 'No further neighbours | 1 neighbour added | {n} neighbours added',
		expandLimit: 'At most {n} neighbours are loaded at a time.',
		notConnected: 'Connect to expand nodes.',
	},
	panel: {
		node: 'Node',
		relationship: 'Relationship',
		close: 'Close',
		id: 'ID',
		labels: 'Labels',
		type: 'Type',
		from: 'From',
		to: 'To',
		properties: 'Properties',
		noProperties: 'No properties',
		expand: 'Expand neighbours',
		copyId: 'Copy ID',
		copyJson: 'Copy as JSON',
	},
	json: {
		label: 'Result as JSON',
	},
};

export default graphEn;
