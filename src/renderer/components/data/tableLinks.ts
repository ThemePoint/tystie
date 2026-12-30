import { reactive } from 'vue';
import type { CellValue } from '../../../shared/ipc';
import { dialectOf, type PlatformId } from '../../../shared/platforms';
import { literal, quoteIdent } from '../../../shared/sqlNames';
import { useExplorer } from '../../composables/useExplorer';

/** CQL is strict about literal types: numbers, booleans and UUIDs are written bare there. */
const CQL_BARE = /^(int|bigint|smallint|tinyint|varint|float|double|decimal|counter|boolean|uuid|timeuuid)$/i;
/** Document databases: numbers and booleans are JSON values there, compared without quotes. */
const DOC_BARE = /^(number|boolean)$/;
/** Vector databases' number and boolean fields (Qdrant, Weaviate, Milvus, Chroma), compared without quotes. */
const VECTOR_BARE = /^(number|int|integer|int8|int16|int32|int64|float|double|boolean|bool)$/i;
const typedLiteral = (engine: PlatformId, value: string, type: string | undefined): string =>
	(dialectOf(engine) === 'cassandra' && type && CQL_BARE.test(type)) ||
	(['dynamodb', 'couchbase', 'cosmos', 'firestore'].includes(dialectOf(engine)) && type && DOC_BARE.test(type)) ||
	(dialectOf(engine) === 'vector' && type && VECTOR_BARE.test(type))
		? value
		: literal(engine, value);

/** WHERE filters waiting for a table page to pick them up (it may not be mounted yet). */
export const pendingFilters = reactive(new Map<string, string>());
/** BullMQ: a job scheduler to show when its queue's page opens (from the explorer). */
export const pendingSchedulers = reactive(new Map<string, string>());
/** Opens a queue on its schedulers tab, with `id` chosen. */
export function openScheduler(connectionId: string, schema: string, table: string, id: string): void {
	pendingSchedulers.set(tableKey(connectionId, schema, table), id);
	useExplorer().selectTable({ connectionId, schema, table });
}
/** BullMQ: a job to show when its queue's page opens (a flow's parent or child in another queue). */
export const pendingJobs = reactive(new Map<string, string>());
/** Opens a queue with the job `id` chosen. */
export function openJob(connectionId: string, schema: string, table: string, id: string): void {
	pendingJobs.set(tableKey(connectionId, schema, table), id);
	useExplorer().selectTable({ connectionId, schema, table });
}
/** Tables whose data changed elsewhere (a queue action): an open data view reloads when its count goes up. */
export const tableReloads = reactive(new Map<string, number>());
export const reloadTable = (key: string): void => void tableReloads.set(key, (tableReloads.get(key) ?? 0) + 1);
export const tableKey = (connectionId: string, schema: string, table: string): string => `${connectionId}|${schema}|${table}`;

/** `"a" = '1' and "b" is null`: matches rows by column values. */
export function whereFor(engine: PlatformId, columns: string[], values: (CellValue | undefined)[], negate: boolean = false, types: (string | undefined)[] = []): string {
	return columns
		.map((column, i) => {
			const value = values[i];
			const name = quoteIdent(engine, column);
			if (value === null || value === undefined) return `${name} is ${negate ? 'not ' : ''}null`;
			return `${name} ${negate ? '<>' : '='} ${typedLiteral(engine, value, types[i])}`;
		})
		.join(' and ');
}

/** Opens a table (as a tab) showing only the rows matching `where`. */
export function openTableFiltered(connectionId: string, schema: string, table: string, where: string): void {
	pendingFilters.set(tableKey(connectionId, schema, table), where);
	useExplorer().selectTable({ connectionId, schema, table });
}
