/** Azure Cosmos DB and Google Cloud Firestore: console placeholders, filters and the Firestore explorer. */
const docStoresEn = {
	cosmosPlaceholder: 'Cosmos DB SQL, e.g. SELECT * FROM orders o WHERE o.status = @status. The container is named after FROM. Parameters are written @name. ⌘↩ runs the statement at the cursor, ⇧⌘↩ all of them.',
	firestorePlaceholder: "Firestore queries, e.g. db.collection('orders').where('total', '>', 100).orderBy('total', 'desc').limit(20) or db.collectionGroup('items'). ⌘↩ runs the statement at the cursor, ⇧⌘↩ all of them.",
	cosmosWherePlaceholder: "e.g. c.status = 'open' and c.total > 100",
	cosmosOrderPlaceholder: 'e.g. c.total desc',
	firestoreWherePlaceholder: "e.g. status = 'open' and total > 100",
	firestoreOrderPlaceholder: 'e.g. total desc',
	codeKind: 'Source',
	tree: {
		documents: 'Documents',
		subcollections: 'Subcollections',
		loadMore: 'Load more',
		loading: 'Loading …',
		empty: 'No documents',
		noSubcollections: 'No subcollections',
		openDocument: 'Open document',
		openCollection: 'Open collection',
	},
};

export default docStoresEn;
