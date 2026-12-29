import { ref } from 'vue';

/**
 * The open MongoDB structure dialog (one per window): a new collection in `schema`, the indexes of
 * `table`, or its validator.
 */
export type MongoDialog = { connectionId: string; schema: string; mode: 'collection' } | { connectionId: string; schema: string; table: string; mode: 'indexes' | 'validator' };
const mongoDialog = ref<MongoDialog | null>(null);

export function useMongoAdmin() {
	return {
		mongoDialog,
		openNewCollection: (connectionId: string, schema: string): void => void (mongoDialog.value = { connectionId, schema, mode: 'collection' }),
		openIndexes: (connectionId: string, schema: string, table: string): void => void (mongoDialog.value = { connectionId, schema, table, mode: 'indexes' }),
		openValidator: (connectionId: string, schema: string, table: string): void => void (mongoDialog.value = { connectionId, schema, table, mode: 'validator' }),
	};
}
