import type docStoresEn from './docStores.en';

/** Azure Cosmos DB und Google Cloud Firestore: Platzhalter der Konsole, Filter und der Firestore-Explorer. */
const docStoresDe: typeof docStoresEn = {
	cosmosPlaceholder: 'Cosmos DB SQL, z. B. SELECT * FROM orders o WHERE o.status = @status. Der Container steht nach FROM. Parameter werden @name geschrieben. ⌘↩ führt die Anweisung am Cursor aus, ⇧⌘↩ alle.',
	firestorePlaceholder: "Firestore-Abfragen, z. B. db.collection('orders').where('total', '>', 100).orderBy('total', 'desc').limit(20) oder db.collectionGroup('items'). ⌘↩ führt die Anweisung am Cursor aus, ⇧⌘↩ alle.",
	cosmosWherePlaceholder: "z. B. c.status = 'open' and c.total > 100",
	cosmosOrderPlaceholder: 'z. B. c.total desc',
	firestoreWherePlaceholder: "z. B. status = 'open' and total > 100",
	firestoreOrderPlaceholder: 'z. B. total desc',
	codeKind: 'Quelltext',
	tree: {
		documents: 'Dokumente',
		subcollections: 'Subcollections',
		loadMore: 'Mehr laden',
		loading: 'Lädt …',
		empty: 'Keine Dokumente',
		noSubcollections: 'Keine Subcollections',
		openDocument: 'Dokument öffnen',
		openCollection: 'Collection öffnen',
	},
};

export default docStoresDe;
