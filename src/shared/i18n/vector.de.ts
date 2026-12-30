import type vectorEn from './vector.en';

/** Vektordatenbanken (Qdrant, Weaviate, Milvus, Chroma) und Vektorwerte (auch pgvector). */
const vectorDe: typeof vectorEn = {
	placeholder: {
		qdrant: 'POST collections/products/points/search\n{ "vector": [0.1, 0.2, …], "limit": 10, "with_payload": true }',
		weaviate: '{ Get { Product(nearVector: { vector: [0.1, 0.2, …] }, limit: 10) { name _additional { distance } } } }\n\nGET schema',
		milvus: 'POST entities/search\n{ "collectionName": "products", "data": [[0.1, 0.2, …]], "limit": 10, "outputFields": ["*"] }',
		chroma: 'POST collections/products/query\n{ "query_embeddings": [[0.1, 0.2, …]], "n_results": 10 }',
	},
	where: {
		qdrant: "category = 'books' and price < 20, oder ein Qdrant-Filter als JSON",
		weaviate: "category = 'books' and price < 20, oder ein where-Filter als JSON",
		milvus: 'category == "books" and price < 20 (ein Milvus-Ausdruck)',
		chroma: "category = 'books' and document like '%lamp%', oder ein where-Filter als JSON",
	},
	orderPlaceholder: 'price desc',
	similar: 'Ähnliche finden',
	similarHint: 'Öffnet eine Konsole mit einer Ähnlichkeitssuche für diesen Vektor',
	overview: {
		title: 'Collections',
		refresh: 'Neu laden',
		unavailable: 'Die Collections konnten nicht gelesen werden.',
		none: 'Noch keine Collections.',
		collection: 'Collection',
		status: 'Status',
		points: 'Einträge',
		indexed: 'Indiziert',
		vectors: 'Vektoren',
		total: '{collections} Collections, {points} Einträge',
		attention: {
			status: '{collection} ist {status}',
			problem: '{collection}: {problem}',
			notLoaded: '{collection} ist nicht geladen und kann nicht durchsucht werden',
			indexing: '{collection}: {n} Einträge sind noch nicht indiziert',
		},
	},
	value: {
		dims: '{n} Dimensionen',
		sparse: '{set} von {n} belegt',
		norm: 'Länge',
		min: 'Min',
		max: 'Max',
		copyJson: 'Als JSON-Array kopieren',
		showAll: 'Alle {n} Werte zeigen',
		showLess: 'Weniger zeigen',
	},
	safety: {
		drop: 'Löscht die Collection {target} mit allen Einträgen.',
		dropCount: 'Löscht die Collection {target}, sie ist leer. | Löscht die Collection {target} mit ihrem einzigen Eintrag. | Löscht die Collection {target} mit ihren {n} Einträgen.',
		deleteAll: 'Löscht jeden Eintrag von {target}.',
		deleteAllCount: 'Löscht keine Einträge von {target}. | Löscht den einzigen Eintrag von {target}. | Löscht alle {n} Einträge von {target}.',
		deleteCount: 'Löscht keine Einträge von {target}. | Löscht {n} Eintrag von {target}. | Löscht {n} Einträge von {target}.',
		updateAll: '{op} ändert jeden Eintrag von {target}.',
		updateCount: '{op} ändert keine Einträge von {target}. | {op} ändert {n} Eintrag von {target}. | {op} ändert {n} Einträge von {target}.',
		dropOther: 'Löscht {target}. Das lässt sich nicht rückgängig machen.',
	},
	ddlCount: 'Sie enthält keine Einträge. | Sie enthält einen Eintrag. | Sie enthält {n} Einträge.',
};

export default vectorDe;
