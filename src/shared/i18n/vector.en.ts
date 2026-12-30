/** Vector databases (Qdrant, Weaviate, Milvus, Chroma) and vector values (also pgvector): see shared/vectorRequests and shared/vectors. */
const vectorEn = {
	placeholder: {
		qdrant: 'POST collections/products/points/search\n{ "vector": [0.1, 0.2, …], "limit": 10, "with_payload": true }',
		weaviate: '{ Get { Product(nearVector: { vector: [0.1, 0.2, …] }, limit: 10) { name _additional { distance } } } }\n\nGET schema',
		milvus: 'POST entities/search\n{ "collectionName": "products", "data": [[0.1, 0.2, …]], "limit": 10, "outputFields": ["*"] }',
		chroma: 'POST collections/products/query\n{ "query_embeddings": [[0.1, 0.2, …]], "n_results": 10 }',
	},
	where: {
		qdrant: "category = 'books' and price < 20, or a Qdrant filter as JSON",
		weaviate: "category = 'books' and price < 20, or a where filter as JSON",
		milvus: 'category == "books" and price < 20 (a Milvus expression)',
		chroma: "category = 'books' and document like '%lamp%', or a where filter as JSON",
	},
	orderPlaceholder: 'price desc',
	similar: 'Find similar',
	similarHint: 'Opens a console with a similarity search for this vector',
	overview: {
		title: 'Collections',
		refresh: 'Reload',
		unavailable: 'The collections could not be read.',
		none: 'No collections yet.',
		collection: 'Collection',
		status: 'Status',
		points: 'Entries',
		indexed: 'Indexed',
		vectors: 'Vectors',
		total: '{collections} collections, {points} entries',
		attention: {
			status: '{collection} is {status}',
			problem: '{collection}: {problem}',
			notLoaded: '{collection} is not loaded and can not be searched',
			indexing: '{collection}: {n} entries are not indexed yet',
		},
	},
	value: {
		dims: '{n} dimensions',
		sparse: '{set} of {n} set',
		norm: 'Length',
		min: 'Min',
		max: 'Max',
		copyJson: 'Copy as JSON array',
		showAll: 'Show all {n} values',
		showLess: 'Show fewer',
	},
	safety: {
		drop: 'Deletes the collection {target} with all its entries.',
		dropCount: 'Deletes the collection {target}, which is empty. | Deletes the collection {target} with its only entry. | Deletes the collection {target} with its {n} entries.',
		deleteAll: 'Deletes every entry of {target}.',
		deleteAllCount: 'Deletes no entries of {target}. | Deletes the only entry of {target}. | Deletes all {n} entries of {target}.',
		deleteCount: 'Deletes no entries of {target}. | Deletes {n} entry of {target}. | Deletes {n} entries of {target}.',
		updateAll: '{op} changes every entry of {target}.',
		updateCount: '{op} changes no entries of {target}. | {op} changes {n} entry of {target}. | {op} changes {n} entries of {target}.',
		dropOther: 'Deletes {target}. This can not be undone.',
	},
	ddlCount: 'It holds no entries. | It holds one entry. | It holds {n} entries.',
};

export default vectorEn;
