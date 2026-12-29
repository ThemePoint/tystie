import type graphEn from './graph.en';

/** Neo4j und Memgraph: Graph- und JSON-Ansicht der Cypher-Konsole, Label-Seiten und Platzhalter. */
const graphDe: typeof graphEn = {
	consolePlaceholder: 'Cypher, z. B. MATCH (p:Person)-[r:KNOWS]->(f) RETURN p, r, f LIMIT 25. Parameter werden $name geschrieben. ⌘↩ führt die Anweisung am Cursor oder die Auswahl aus, ⇧⌘↩ alle.',
	wherePlaceholder: "z. B. n.name STARTS WITH 'A' and n.born > 1980",
	whereRelationshipPlaceholder: 'z. B. r.since > 2015',
	orderPlaceholder: 'z. B. n.name oder born desc',
	views: {
		table: 'Tabelle',
		graph: 'Graph',
		json: 'JSON',
	},
	view: {
		label: 'Graph',
		empty: 'Das Ergebnis enthält keine Knoten. Knoten, Beziehungen oder Pfade zurückgeben, um sie als Graph zu sehen.',
		truncated: 'Die ersten {n} Knoten werden gezeigt',
		counts: '{nodes} Knoten · {relationships} Beziehungen',
		fit: 'Einpassen',
		zoomIn: 'Vergrößern',
		zoomOut: 'Verkleinern',
		hint: 'Klick auf einen Knoten zeigt seine Eigenschaften. Doppelklick lädt seine Nachbarn.',
		expanding: 'Nachbarn werden geladen …',
		expandFailed: 'Nachbarn konnten nicht geladen werden: {message}',
		expanded: 'Keine weiteren Nachbarn | 1 Nachbar hinzugefügt | {n} Nachbarn hinzugefügt',
		expandLimit: 'Es werden höchstens {n} Nachbarn auf einmal geladen.',
		notConnected: 'Zum Erweitern verbinden.',
	},
	panel: {
		node: 'Knoten',
		relationship: 'Beziehung',
		close: 'Schließen',
		id: 'ID',
		labels: 'Labels',
		type: 'Typ',
		from: 'Von',
		to: 'Nach',
		properties: 'Eigenschaften',
		noProperties: 'Keine Eigenschaften',
		expand: 'Nachbarn laden',
		copyId: 'ID kopieren',
		copyJson: 'Als JSON kopieren',
	},
	json: {
		label: 'Ergebnis als JSON',
	},
};

export default graphDe;
